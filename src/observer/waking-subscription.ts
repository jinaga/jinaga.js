import { DistributionIntersectionBranch } from "../distribution/distribution-engine";
import { HttpError, isAuthenticationChallenge, isRefusal } from "../http/errors";
import { FeedDecision } from "../http/messages";
import { RetryWaits, resolveRetrySchedule } from "../http/retry";
import { DistributionDeniedError } from "../managers/distributionDiagnostic";
import { FactManager } from "../managers/factManager";
import { CachedFeeds, DEFAULT_FEED_REFRESH_INTERVAL_SECONDS } from "../managers/NetworkManager";
import { InverseListener } from "../observable/observable";
import { exactInverses } from "../specification/inverse-candidates";
import { Specification } from "../specification/specification";
import { FactReference, ProjectedResult } from "../storage";
import { Trace } from "../util/trace";
import { givenCandidateInverse } from "./recheck";

/**
 * The feeds an intersected subscription holds, and how it reads them once a
 * rule names its reader.
 *
 * Intersection rewrites a subscription's specification so that, evaluated
 * locally, it yields nothing until a rule's user query names the reader. Those
 * rewritten branches are not what the subscription asks the network for: an
 * intersected specification has feeds no rule covers, the lifted user query's
 * own among them, and they hold facts no rule shares with the reader. The
 * network is asked for the caller's own specification and givens, which it
 * decides like any other request.
 *
 * A reader no rule names yet is registered rather than refused (issue #503), so
 * the subscription normally holds its feeds from the start and the stream is
 * what waits. What the subscription still needs is a reason to read again once
 * a rule names the reader, and that is what the listeners are for: it listens
 * to the user query of each rule that selected a branch, read with the givens
 * the correspondence assigns it, and asks again whenever a result naming the
 * reader is gained or lost, or one of those givens arrives. Nothing else would
 * tell it to ask again, because the facts that authorize the reader are not in
 * the feeds it asked for.
 *
 * Once the network accepts, the feeds are held for the life of the
 * subscription, and every page of them is still decided by the network when it
 * is requested. The listeners are dropped then: a later wake-up would ask
 * nothing more.
 *
 * A refusal ends the subscription. It is an answer the replicator will repeat
 * for this reader, so it is reported on the load-error channel, it reaches the
 * caller that opened the subscription, and the subscription stops asking. It
 * used to be read as the answer the subscription was waiting on, which left a
 * reader no rule will ever name waiting forever.
 */
export class WakingSubscription {
    private feeds: string[] = [];
    private subscribed = false;
    private stopped = false;
    /**
     * The network refused this subscription's request with an answer it will
     * repeat, so it has stopped asking. Distinct from `stopped`, which the
     * caller sets by releasing the subscription.
     */
    private refused = false;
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
     * After a wake-up's request fails with anything but a refusal -- a slow
     * replicator, a dropped connection -- the wake-up that prompted it will not
     * fire again, so the subscription retries on its own. The waits back off
     * to the feed refresh interval, the ceiling the feed stream's reconnect
     * climbs to, and start over once a request is answered.
     */
    private retryWaits: RetryWaits | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;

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
     * observer's `refresh()` makes. A refusal is the caller's, as for an
     * unintersected subscription: no rule will admit this reader, whether the
     * network had accepted before or not.
     */
    async fetch(): Promise<FeedDecision[]> {
        return await this.factManager.fetch(this.start, this.specification);
    }

    stop() {
        this.stopped = true;
        if (this.retryTimer !== undefined) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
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
        if (this.stopped || this.subscribed || this.refused) {
            return;
        }
        try {
            await this.ask();
            this.retryWaits = null;
        }
        catch (e) {
            // The load-error channel has already reported it.
            if (this.refused) {
                Trace.warn(`[WakingSubscription] Refused; no rule will name the reader: ${e}`);
                return;
            }
            Trace.warn(`[WakingSubscription] Could not subscribe after a wake-up, will retry: ${e}`);
            this.scheduleRetry();
        }
    }

    private scheduleRetry() {
        if (this.stopped || this.subscribed || this.retryTimer !== undefined) {
            return;
        }
        if (this.retryWaits === null) {
            this.retryWaits = new RetryWaits(resolveRetrySchedule(undefined, {
                maxDelayMs: DEFAULT_FEED_REFRESH_INTERVAL_SECONDS * 1000,
                // Without a budget the waits never run out: a subscription
                // keeps trying for as long as it is open.
                timeoutMs: 0
            }));
        }
        const delayMs = this.retryWaits.next() ?? DEFAULT_FEED_REFRESH_INTERVAL_SECONDS * 1000;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.wake();
        }, delayMs);
    }

    /**
     * Ask now, or, if a request is in flight, once more after it. A wake-up
     * during a request is not lost, because that request may have been
     * decided on the store before the wake-up's facts arrived.
     */
    private ask(): Promise<void> {
        if (this.stopped || this.subscribed || this.refused) {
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
                let subscription: CachedFeeds;
                try {
                    subscription = await this.factManager.subscribe(
                        this.start, this.specification, this.feedTimeoutMs);
                }
                catch (e) {
                    if (isFinalRefusal(e)) {
                        // Nothing this subscription can wait for changes this
                        // answer, so drop the listeners that would ask again.
                        this.refused = true;
                        this.removeListeners();
                    }
                    throw e;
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

/**
 * True when the network's answer is one it will repeat for this reader, so
 * asking again can only receive it a second time (issue #503): a structural
 * denial, a refusal of the request, or an authentication challenge the
 * connection's own reauthentication did not cure. A slow replicator, a dropped
 * connection and a timed-out request are none of these, and the subscription
 * still retries for them.
 */
function isFinalRefusal(error: unknown): boolean {
    if (error instanceof DistributionDeniedError) {
        return true;
    }
    return error instanceof HttpError
        && (isRefusal(error) || isAuthenticationChallenge(error.statusCode));
}
