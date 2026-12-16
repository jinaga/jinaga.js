import { DistributionIntersectionBranch } from "../distribution/distribution-engine";
import { ForbiddenError } from "../http/errors";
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
 * is requested. A later wake-up asks nothing more.
 */
export class WakingSubscription {
    private feeds: string[] = [];
    private subscribed = false;
    private stopped = false;
    private listeners: InverseListener[] = [];
    private asking: Promise<FeedDecision[]> | null = null;
    private askAgain = false;

    constructor(
        private readonly factManager: FactManager,
        private readonly start: FactReference[],
        private readonly specification: Specification,
        branches: DistributionIntersectionBranch[]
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
     * refuses, wait to be woken. The decisions are the network's for the
     * request that was accepted, and none while it refuses. Any error other
     * than a refusal is the caller's, as it is for an unintersected
     * subscription.
     */
    async open(feedTimeoutMs?: number): Promise<FeedDecision[]> {
        return await this.ask(feedTimeoutMs);
    }

    /**
     * One pass over the subscription's feeds without holding them, as an
     * observer's `refresh()` makes. A refusal yields no decisions.
     */
    async fetch(): Promise<FeedDecision[]> {
        try {
            return await this.factManager.fetch(this.start, this.specification);
        }
        catch (e) {
            if (e instanceof ForbiddenError) {
                return [];
            }
            throw e;
        }
    }

    stop() {
        this.stopped = true;
        for (const listener of this.listeners) {
            this.factManager.removeInverseListener(listener);
        }
        this.listeners = [];
        if (this.feeds.length > 0) {
            this.factManager.unsubscribe(this.feeds);
            this.feeds = [];
        }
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
     * One request at a time. A wake-up during a request is not lost: the
     * request that is in flight may have been decided on the store before it,
     * so a refusal is followed by one more.
     */
    private async ask(feedTimeoutMs?: number): Promise<FeedDecision[]> {
        if (this.asking) {
            this.askAgain = true;
            return await this.asking;
        }
        this.asking = this.askUntilSettled(feedTimeoutMs);
        try {
            return await this.asking;
        }
        finally {
            this.asking = null;
        }
    }

    private async askUntilSettled(feedTimeoutMs?: number): Promise<FeedDecision[]> {
        do {
            this.askAgain = false;
            if (this.stopped || this.subscribed) {
                return [];
            }
            try {
                const { feeds, decisions } = await this.factManager.subscribe(this.start, this.specification, feedTimeoutMs);
                if (this.stopped) {
                    if (feeds.length > 0) {
                        this.factManager.unsubscribe(feeds);
                    }
                    return [];
                }
                this.feeds = feeds;
                this.subscribed = true;
                return decisions;
            }
            catch (e) {
                if (!(e instanceof ForbiddenError)) {
                    throw e;
                }
                Trace.info(`[WakingSubscription] Refused until a rule names the reader: ${e.message}`);
            }
        } while (this.askAgain);
        return [];
    }
}
