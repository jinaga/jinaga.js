import { DistributionIntersectionBranch } from "../distribution/distribution-engine";
import { FeedDecision } from "../http/messages";
import { FactManager } from "../managers/factManager";
import { InverseListener } from "../observable/observable";
import { exactInverses } from "../specification/inverse-candidates";
import { Specification } from "../specification/specification";
import { FactReference, ProjectedResult } from "../storage";
import { Trace } from "../util/trace";
import { givenCandidateInverse } from "./recheck";

/**
 * The feeds an intersected subscription holds, and how it gets them back once
 * a rule names its reader (jinaga-spec#93, #102).
 *
 * Intersection rewrites a subscription's specification so that, evaluated
 * locally, it yields nothing until a rule's user query names the reader. Those
 * rewritten branches are not what the subscription asks the network for: an
 * intersected specification has feeds no rule covers, the lifted user query's
 * own among them, and they hold facts no rule shares with the reader. The
 * network is asked for the caller's own specification and givens, which it
 * decides by `Rule.covers` like any other request, and it refuses them until
 * the reader is named.
 *
 * A refusal does not end the subscription. It listens to the user query of
 * each rule that selected a branch, read with the givens the correspondence
 * assigns it, and asks again whenever a result naming the reader is gained or
 * lost, or one of those givens arrives. That is the wake-up jinaga-spec#102
 * states for a feed's stream; the lifted user query used to supply it, by
 * having its own feeds served unchecked.
 *
 * Once the network accepts, the feeds are held for the life of the
 * subscription, and every page of them is still decided by the network when it
 * is requested. The listeners are dropped then: a later wake-up would ask
 * nothing more.
 *
 * A refusal while waiting is the answer the subscription is waiting on, not a
 * failed load, so it is never reported on the load-error channel.
 */
export class WakingSubscription {
    private feeds: string[] = [];
    private subscribed = false;
    private stopped = false;
    private listeners: InverseListener[] = [];
    /**
     * The request loop in flight. Cleared by the loop itself, in the same
     * synchronous step in which it decides to stop asking, so a wake-up that
     * comes after that decision starts a new loop rather than joining one
     * that has already finished.
     */
    private asking: Promise<void> | null = null;
    private askAgain = false;

    /**
     * @param feedTimeoutMs bounds every request, the first and each one a
     * wake-up makes (issue #280).
     * @param onSubscribed receives the feeds and decisions of the request the
     * network accepted, whether `open` or a wake-up made it.
     */
    constructor(
        private readonly factManager: FactManager,
        private readonly start: FactReference[],
        private readonly specification: Specification,
        branches: DistributionIntersectionBranch[],
        private readonly feedTimeoutMs: number | undefined,
        private readonly onSubscribed: (feeds: string[], decisions: FeedDecision[]) => void
    ) {
        for (const branch of branches) {
            if (!branch.userQuery) {
                continue;
            }
            // Every intersected branch binds its synthetic given, the last, to
            // the reader.
            const reader = branch.start[branch.start.length - 1];
            this.listen(branch.userQuery.start, branch.userQuery.specification, reader);
        }
    }

    /** The feeds held, none while the network refuses. */
    get heldFeeds(): string[] {
        return this.feeds;
    }

    /**
     * Ask the network for the subscription's feeds and hold them, or, if it
     * refuses, wait to be woken. Any error other than a refusal is the
     * caller's, as it is for an unintersected subscription.
     */
    async open(): Promise<void> {
        await this.ask();
    }

    /**
     * One pass over the subscription's feeds without holding them, as an
     * observer's `refresh()` makes. A refusal yields no decisions.
     */
    async fetch(): Promise<FeedDecision[]> {
        return await this.factManager.fetchUnlessRefused(this.start, this.specification) ?? [];
    }

    stop() {
        this.stopped = true;
        this.removeListeners();
        if (this.feeds.length > 0) {
            this.factManager.unsubscribe(this.feeds);
            this.feeds = [];
        }
    }

    private removeListeners() {
        for (const listener of this.listeners) {
            this.factManager.removeInverseListener(listener);
        }
        this.listeners = [];
    }

    private listen(start: FactReference[], userQuery: Specification, reader: FactReference) {
        const projection = userQuery.projection;
        if (projection.type !== "fact") {
            return;
        }
        const names = (result: ProjectedResult) => {
            const named = result.tuple[projection.label];
            return named !== undefined && named.type === reader.type && named.hash === reader.hash;
        };
        const onResults = async (results: ProjectedResult[]) => {
            if (results.some(names)) {
                await this.wake();
            }
        };
        const { adds, removes } = exactInverses(userQuery);
        this.listeners.push(
            ...[...adds, ...removes].map(inverse =>
                this.factManager.addInverseListener(inverse, start, onResults)),
            // A read finds nothing while a given is absent, so a given arriving
            // is a change no inverse of an unknown reports.
            ...userQuery.given.map((_, index) =>
                this.factManager.addInverseListener(givenCandidateInverse(userQuery, index), start, () => this.wake()))
        );
    }

    private async wake() {
        if (this.stopped || this.subscribed) {
            return;
        }
        try {
            await this.ask();
        }
        catch (e) {
            Trace.error(`[WakingSubscription] Could not subscribe after a wake-up: ${e}`);
        }
    }

    /**
     * Ask now, or, if a request is in flight, once more after it. A wake-up
     * during a request is not lost, because that request may have been
     * decided on the store before the wake-up's facts arrived.
     */
    private ask(): Promise<void> {
        if (this.stopped || this.subscribed) {
            return Promise.resolve();
        }
        this.askAgain = true;
        if (this.asking === null) {
            // The loop awaits a request before it can reach its `finally`, so
            // it never clears `asking` before this assignment.
            this.asking = this.askUntilSettled();
        }
        return this.asking;
    }

    private async askUntilSettled(): Promise<void> {
        try {
            while (this.askAgain && !this.stopped && !this.subscribed) {
                this.askAgain = false;
                const subscription = await this.factManager.subscribeUnlessRefused(
                    this.start, this.specification, this.feedTimeoutMs);
                if (subscription === null) {
                    Trace.info(`[WakingSubscription] Refused until a rule names the reader`);
                    continue;
                }
                if (this.stopped) {
                    if (subscription.feeds.length > 0) {
                        this.factManager.unsubscribe(subscription.feeds);
                    }
                    return;
                }
                this.feeds = subscription.feeds;
                this.subscribed = true;
                this.removeListeners();
                this.onSubscribed(subscription.feeds, subscription.decisions);
            }
        }
        finally {
            this.asking = null;
        }
    }
}
