import { DistributionEngine, DistributionIntersectionBranch } from "../distribution/distribution-engine";
import { ForbiddenError } from "../http/errors";
import { FeedDecision, FeedResponse, FeedsResponse } from "../http/messages";
import { Subscriber } from "../observer/subscriber";
import { describeDeclaration, describeSpecification } from "../specification/description";
import { buildFeeds } from "../specification/feed-builder";
import { FeedCache } from "../specification/feed-cache";
import { Specification, reduceSpecification } from "../specification/specification";
import { FactEnvelope, FactReference, ReferencesByName, Storage, factReferenceEquals, saveAndNotify, takeBookmark } from "../storage";
import { computeStringHash } from "../util/encoding";
import { FeedTimeoutError, ValidationError } from "../util/errors";
import { TIMED_OUT, withTimeout } from "../util/promise";
import { Trace } from "../util/trace";

/**
 * How often a feed stream refreshes when nothing else drives it, in seconds.
 * It is also the ceiling the stream's reconnect backoff climbs to, and the
 * ceiling the outgoing queue's backoff climbs to (issue #400), so it is stated
 * here once rather than at each of those sites.
 */
export const DEFAULT_FEED_REFRESH_INTERVAL_SECONDS = 90;

/**
 * A listener for a feed's "began delivering data" signal (issue #207 W9).
 *
 * It may return a promise, and `handleFeedData` awaits it, so work the listener
 * must have finished before the delivery completes -- an observer's cache-date
 * write (issue #402) -- is ordered against that delivery rather than racing it.
 */
export type FeedDataListener = () => void | Promise<void>;

export interface Network {
    /**
     * Request the feed hashes for a specification from the replicator's
     * `POST /feeds`. The response carries the feed hashes and, from
     * replicator 3.7.0 onward, the per-feed distribution `decisions`
     * (issue #207). Old replicators omit `decisions`, which degrades
     * gracefully to no diagnostics.
     */
    feeds(start: FactReference[], specification: Specification): Promise<FeedsResponse>;
    fetchFeed(feed: string, bookmark: string): Promise<FeedResponse>;
    streamFeed(feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>, onError: (err: Error) => void, feedRefreshIntervalSeconds: number): () => void;
    load(factReferences: FactReference[]): Promise<FactEnvelope[]>;

    /**
     * Phase 3 hook for j.subscribe authorization-as-spec. Returns one or more
     * `(start, specification)` branches so that subscribing to an
     * initially-forbidden feed succeeds and pushes results when an
     * authorizing fact later arrives. Multiple branches express OR
     * semantics across distribution rules. Implementations without
     * distribution rules should return the inputs unchanged in a single
     * branch.
     *
     * The branches are evaluated locally only. A subscriber that receives
     * intersected branches still asks `feeds` for its own specification and
     * givens, which this network decides as it decides any other request; a
     * `ForbiddenError` then leaves the subscription waiting, and it asks again
     * when a branch's `userQuery` gains or loses the reader
     * (jinaga-spec#93, #102).
     */
    intersectForSubscribe?(start: FactReference[], specification: Specification): Promise<DistributionIntersectionBranch[]>;
}

export class NetworkNoOp implements Network {
    feeds(start: FactReference[], specification: Specification): Promise<FeedsResponse> {
        return Promise.resolve({ feeds: [] });
    }

    fetchFeed(feed: string, bookmark: string): Promise<FeedResponse> {
        return Promise.resolve({ references: [], bookmark });
    }

    streamFeed(feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>, onError: (err: Error) => void, feedRefreshIntervalSeconds: number): () => void {
        // Do nothing.
        return () => { };
    }

    load(factReferences: FactReference[]): Promise<FactEnvelope[]> {
        return Promise.resolve([]);
    }

    async intersectForSubscribe(start: FactReference[], specification: Specification): Promise<DistributionIntersectionBranch[]> {
        return [{ start, specification }];
    }
}

/**
 * The in-process replicator `JinagaTest` and in-process replicas use. Every
 * feed it answers passes `canDistributeToAll` for this reader, on the store as
 * it is when the request arrives, as a replicator's feed endpoint decides each
 * page by `Rule.covers` (jinaga-spec#93). A refusal is a `ForbiddenError`, the
 * error a replicator's 403 raises over HTTP.
 *
 * Nothing is exempt. An intersected specification, which `intersectForSubscribe`
 * builds, has feeds no rule covers -- the lifted user query's own feeds among
 * them -- and those hold facts no rule shares with the reader
 * (`removals-beside-a-shared-feed`). Its branches are for the subscriber to
 * evaluate locally; what a subscriber asks this network for is its own
 * specification, which is refused until a rule's user query names the reader.
 */
export class NetworkDistribution implements Network {
    private feedCache = new FeedCache();

    constructor(
        private readonly distributionEngine: DistributionEngine,
        private readonly user: FactReference | null
    ) { }

    async feeds(start: FactReference[], specification: Specification): Promise<FeedsResponse> {
        const feeds = buildFeeds(specification);
        const namedStart = specification.given.reduce((map, given, index) => ({
            ...map,
            [given.label.name]: start[index]
        }), {} as ReferencesByName);
        await this.authorize(feeds, namedStart);
        // The in-process engine either authorizes (returns the feed hashes) or
        // throws above; it does not surface per-feed decisions. Diagnostics
        // originate from the real replicator's `POST /feeds` response.
        return { feeds: this.feedCache.addFeeds(feeds, namedStart) };
    }

    async fetchFeed(feed: string, bookmark: string): Promise<FeedResponse> {
        const feedObject = this.feedCache.getFeed(feed);
        if (!feedObject) {
            throw new Error(`Feed ${feed} not found`);
        }
        await this.authorize([feedObject.feed], feedObject.namedStart);

        // Pretend that we are at the end of the feed.
        return {
            references: [],
            bookmark
        };
    }

    streamFeed(feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>, onError: (err: Error) => void, feedRefreshIntervalSeconds: number): () => void {
        const feedObject = this.feedCache.getFeed(feed);
        if (!feedObject) {
            onError(new Error(`Feed ${feed} not found`));
            return () => { };
        }
        this.authorize([feedObject.feed], feedObject.namedStart)
            .then(() => {
                // Pretend that we are at the end of the feed.
                onResponse([], bookmark);
            })
            .catch(err => {
                onError(err);
            });
        return () => { };
    }

    load(factReferences: FactReference[]): Promise<FactEnvelope[]> {
        return Promise.resolve([]);
    }

    async intersectForSubscribe(start: FactReference[], specification: Specification): Promise<DistributionIntersectionBranch[]> {
        const result = await this.distributionEngine.intersectForSubscribe(start, specification, this.user);
        return result.branches;
    }

    private async authorize(feeds: Specification[], namedStart: ReferencesByName): Promise<void> {
        const canDistribute = await this.distributionEngine.canDistributeToAll(feeds, namedStart, this.user);
        if (canDistribute.type === 'failure') {
            const reason = `Not authorized: ${canDistribute.reason}`;
            throw new ForbiddenError(reason, reason);
        }
    }
}

/**
 * A bound that is not a bound at all is the caller's mistake rather than a
 * failed load, so it is refused before the load begins and reaches neither the
 * loading state nor the load-error channel.
 */
function validateFeedTimeout(feedTimeoutMs: number | undefined) {
    if (feedTimeoutMs !== undefined && !(Number.isFinite(feedTimeoutMs) && feedTimeoutMs > 0)) {
        throw new ValidationError(
            `A feed timeout must be a positive, finite number of milliseconds, but received ${feedTimeoutMs}.`);
    }
}

/**
 * The replicator refused the `POST /feeds` of a subscription waiting for a rule
 * to name its reader. Raised only on that request, so that a 403 from a feed's
 * page or from `/load`, after `/feeds` accepted, is still an error.
 */
class FeedsRefused extends Error {
    constructor(readonly refusal: ForbiddenError) {
        super(refusal.message);
        this.name = 'FeedsRefused';
        Object.setPrototypeOf(this, FeedsRefused.prototype);
    }
}

async function refusedAsNull<T>(operation: Promise<T>): Promise<T | null> {
    try {
        return await operation;
    }
    catch (e) {
        if (e instanceof FeedsRefused) {
            return null;
        }
        throw e;
    }
}

class LoadBatch {
    private readonly factReferences: FactReference[] = [];
    private started = false;
    public readonly completed: Promise<void>;
    private resolve: (() => void) | undefined;
    private reject: ((reason: any) => void) | undefined;
    private timeout: NodeJS.Timeout;

    constructor(
        private readonly network: Network,
        private readonly store: Storage,
        private readonly notifyFactsAdded: (factsAdded: FactEnvelope[]) => Promise<void>,
        private readonly onRun: () => void
    ) {
        this.completed = new Promise<void>((resolve, reject) => {
            this.resolve = resolve;
            this.reject = reject;
        });
        this.timeout = setTimeout(() => {
            this.run();
            this.onRun();
        }, 100);
    }

    add(factReferences: FactReference[]) {
        for (const fr of factReferences) {
            if (!this.factReferences.some(factReferenceEquals(fr))) {
                this.factReferences.push(fr);
            }
        }
    }

    trigger() {
        clearTimeout(this.timeout);
        this.run();
        this.onRun();
    }

    private run() {
        if (!this.started) {
            this.load()
                .then(this.resolve)
                .catch(this.reject);
            this.started = true;
        }
    }

    private async load() {
        const graph: FactEnvelope[] = await this.network.load(this.factReferences);

        await saveAndNotify(this.store, graph, factsAdded => this.notifyFactsAdded(factsAdded));
    }
}

/**
 * The feed hashes for a specification together with the replicator's per-feed
 * distribution decisions (issue #207 W4). `decisions` is empty when the
 * replicator does not report them (old replicators), which makes every
 * downstream diagnostic channel inert. This is the single choke point the
 * instance hook (W5), the observer (W6), and `queryWithDiagnostics` (W8b) all
 * draw from.
 *
 * Both fields are cached under the same specification key. Feed hashes are
 * deterministic in the specification, but decisions depend on the requester's
 * authorization state and can change over time — most notably a `reactive`
 * feed becoming `authorized` if an authorizing fact arrives. Caching the
 * decision keeps a non-self-healing denial (`denied`) reported on repeated
 * calls, which is correct; the only staleness is a `reactive` decision that
 * should stop being reported once data begins to flow. Clearing a diagnostic
 * on that transition is W9's responsibility (re-emit only on transition; fire
 * a clearing diagnostic when a `reactive`/`denied` feed starts delivering),
 * which is deferred to a later tranche. Within a single `queryWithDiagnostics`
 * call the decisions are correlated to that fetch's specification and start.
 */
export interface CachedFeeds {
    feeds: string[];
    decisions: FeedDecision[];
}

/**
 * One entry in the feed cache: the replicator's response, plus the arguments
 * that produced it. The arguments are kept so a feed the replicator has
 * forgotten can be registered again (issue #243) -- the response cannot
 * reproduce the `POST /feeds` that returned it, and the cache key is a hash.
 */
interface CachedFeedRegistration {
    cached: CachedFeeds;
    start: FactReference[];
    specification: Specification;
}

/**
 * One caller's bound on a subscription's start, carried as an absolute instant
 * so the two round trips it covers share a budget rather than each taking the
 * whole of it. `timeoutMs` rides along for the message and the error, which
 * report what the caller asked for rather than what was left at that moment.
 */
interface FeedDeadline {
    readonly at: number;
    readonly timeoutMs: number;
}

export class NetworkManager {
    // Each entry carries the response *and* what it was registered from, so a
    // feed the replicator has forgotten can be registered again (issue #243).
    // The response alone cannot reproduce the `POST /feeds` that produced it,
    // and the key is a hash. Keeping the two in one entry rather than in
    // parallel maps means they cannot fall out of step as entries are evicted.
    private readonly feedsCache = new Map<string, CachedFeedRegistration>();
    private readonly feedReregistrations = new Map<string, Promise<void>>();
    private readonly activeFeeds = new Map<string, Promise<void>>();
    private fetchCount = 0;
    private currentBatch: LoadBatch | null = null;
    private subscribers: Map<string, Subscriber> = new Map();
    private readonly feedRefreshIntervalSeconds: number;
    // Per-feed "began delivering data" signal (issue #207 W9). `feedsDelivered`
    // remembers feeds that have delivered at least one fact so a late listener
    // fires immediately; `feedDataListeners` holds observers waiting to clear a
    // reactive diagnostic when the feed's race resolves.
    private readonly feedsDelivered = new Set<string>();
    private readonly feedDataListeners = new Map<string, Set<FeedDataListener>>();
    // Loading is reported from the set of load operations in flight, never from
    // a flag kept beside them (issue #306): `true` on the transition from none
    // to one, `false` on the return to none, so overlapping fetches produce one
    // of each rather than one pair apiece.
    private inFlightLoads = 0;
    private readonly loadingListeners = new Set<(loading: boolean) => void>();
    private readonly loadErrorListeners = new Set<(error: any) => void>();

    constructor(
        private readonly network: Network,
        private readonly store: Storage,
        private readonly notifyFactsAdded: (factsAdded: FactEnvelope[]) => Promise<void>,
        feedRefreshIntervalSeconds?: number
    ) {
        this.feedRefreshIntervalSeconds = feedRefreshIntervalSeconds ||
            DEFAULT_FEED_REFRESH_INTERVAL_SECONDS;
    }

    /**
     * Register a listener for the loading state (issue #306). It fires with
     * `true` when the first load operation goes in flight and `false` when the
     * last one settles, whether it succeeded or failed. Returns an unregister
     * function.
     */
    onLoading(listener: (loading: boolean) => void): () => void {
        this.loadingListeners.add(listener);
        return () => {
            this.loadingListeners.delete(listener);
        };
    }

    /**
     * Register a listener for a failed load (issue #306). The failure still
     * propagates to the caller that asked for the load; this channel is what
     * lets an application report it without wrapping every call site. Returns
     * an unregister function.
     */
    onLoadError(listener: (error: any) => void): () => void {
        this.loadErrorListeners.add(listener);
        return () => {
            this.loadErrorListeners.delete(listener);
        };
    }

    /**
     * Run `operation` as one load, so the loading state and a load failure are
     * both reported from the operation itself rather than from bookkeeping a
     * caller has to remember to keep.
     */
    private async trackLoad<T>(operation: () => Promise<T>): Promise<T> {
        this.beginLoad();
        try {
            return await operation();
        }
        catch (e) {
            this.notifyLoadError(e);
            throw e;
        }
        finally {
            this.endLoad();
        }
    }

    private beginLoad() {
        this.inFlightLoads++;
        if (this.inFlightLoads === 1) {
            this.notifyLoading(true);
        }
    }

    private endLoad() {
        this.inFlightLoads--;
        if (this.inFlightLoads === 0) {
            this.notifyLoading(false);
        }
    }

    private notifyLoading(loading: boolean) {
        // A throwing listener must not abort delivery to the others, nor bubble
        // into the load it is reporting on.
        for (const listener of this.loadingListeners) {
            try { listener(loading); } catch (e) { Trace.error(e); }
        }
    }

    private notifyLoadError(error: any) {
        for (const listener of this.loadErrorListeners) {
            try { listener(error); } catch (e) { Trace.error(e); }
        }
    }

    /**
     * Register a listener fired the first time `feed` delivers data (issue #207
     * W9). If the feed has already delivered, the listener fires immediately.
     * Returns an unregister function. The observer uses this to clear a
     * `reactive` diagnostic once the subscription race resolves.
     */
    onFeedData(feed: string, listener: FeedDataListener): () => void {
        if (this.feedsDelivered.has(feed)) {
            // Already delivered — fire immediately (isolated) and don't retain.
            // There is no caller to await on this path: `onFeedData` returns an
            // unsubscribe function, not a promise. A listener that needs its
            // work ordered against a delivery is ordered by `handleFeedData`
            // below, which runs inside the save path that awaits it.
            try { Promise.resolve(listener()).catch(e => Trace.error(e)); } catch (e) { Trace.error(e); }
            return () => { };
        }
        let listeners = this.feedDataListeners.get(feed);
        if (!listeners) {
            listeners = new Set();
            this.feedDataListeners.set(feed, listeners);
        }
        listeners.add(listener);
        return () => {
            const set = this.feedDataListeners.get(feed);
            if (set) {
                set.delete(listener);
                if (set.size === 0) this.feedDataListeners.delete(feed);
            }
        };
    }

    // Called when a feed's subscriber saves new facts. Fires waiting listeners
    // once, on the first delivery for that feed.
    //
    // Awaits each listener, so a listener's own write lands before the delivery
    // that triggered it completes. An observer writes its cache date here
    // (issue #402), and a caller that starts another observer the moment this
    // feed delivers would otherwise read the date back before the store's
    // transaction had committed and see `cached()` false on a feed that has
    // cleared. Each listener is still isolated: one that throws or rejects is
    // logged and never fails the save path that delivered the facts.
    private async handleFeedData(feed: string) {
        if (this.feedsDelivered.has(feed)) {
            return;
        }
        this.feedsDelivered.add(feed);
        const listeners = this.feedDataListeners.get(feed);
        if (listeners) {
            this.feedDataListeners.delete(feed);
            for (const listener of listeners) {
                try { await listener(); } catch (e) { Trace.error(e); }
            }
        }
    }

    /**
     * Fetch all feeds for a specification and return the replicator's per-feed
     * distribution decisions correlated to this exact fetch (issue #207 W4).
     * Callers that don't need diagnostics (plain `query`/`watch`) ignore the
     * return value; `queryWithDiagnostics` (W8b) maps it to diagnostics.
     */
    async fetch(start: FactReference[], specification: Specification): Promise<FeedDecision[]> {
        return await this.trackLoad(() => this.fetchFeeds(start, specification));
    }

    /**
     * Fetch as `fetch` does, for a subscription that waits for a rule to name
     * its reader. A refusal of its `POST /feeds` (`ForbiddenError`) is the
     * answer it is waiting on, not a failed load: it resolves to `null` and reaches neither the
     * load-error channel nor the caller as an error. Every other error is
     * reported as `fetch` reports it.
     */
    async fetchUnlessRefused(start: FactReference[], specification: Specification): Promise<FeedDecision[] | null> {
        return await this.trackLoad(() => refusedAsNull(this.fetchFeeds(start, specification, true)));
    }

    /**
     * Ask the replicator again: drop the cached `POST /feeds` response for this
     * start and specification, then fetch as `fetch` does (issue #394).
     *
     * The decision is the part that goes stale. The replicator recomputes it on
     * every `POST /feeds`, so once the fact that authorizes a feed has reached
     * it, the same request it answered `reactive` a moment ago is answered
     * `authorized`, with the specification's own feeds. Fetching without
     * dropping the entry returns the old decision and the old feeds, and never
     * asks.
     *
     * Only a caller acting on a pending decision uses this. An ordinary fetch
     * keeps the cache, which is what makes a repeated `watch` of the same
     * specification cost one `POST /feeds` rather than one per start.
     */
    async refetch(start: FactReference[], specification: Specification): Promise<FeedDecision[]> {
        const reducedSpecification = reduceSpecification(specification);
        this.removeFeedsFromCache(start, reducedSpecification);
        return await this.trackLoad(() => this.fetchFeeds(start, specification));
    }

    private async fetchFeeds(start: FactReference[], specification: Specification, waiting = false): Promise<FeedDecision[]> {
        const reducedSpecification = reduceSpecification(specification);
        const { feeds, decisions } = await this.getFeedsFromCache(start, reducedSpecification, waiting);

        // Fork to fetch from each feed.
        const promises = feeds.map(feed => {
            if (this.activeFeeds.has(feed)) {
                return this.activeFeeds.get(feed);
            }
            else {
                const promise = this.processFeed(feed);
                this.activeFeeds.set(feed, promise);
                return promise;
            }
        });
        try {
            await Promise.all(promises);
        }
        catch (e) {
            // If any feed fails, then remove the specification from the cache.
            this.removeFeedsFromCache(start, reducedSpecification);
            throw e;
        }
        return decisions;
    }

    async intersectForSubscribe(start: FactReference[], specification: Specification): Promise<DistributionIntersectionBranch[]> {
        if (this.network.intersectForSubscribe) {
            return await this.network.intersectForSubscribe(start, specification);
        }
        return [{ start, specification }];
    }

    /**
     * Register the specification's feeds and hold them open, resolving when
     * each has answered once.
     *
     * `feedTimeoutMs` bounds that wait (issue #280). It is opt-in because a
     * cold start on a large candidate set can legitimately take minutes, and a
     * default would turn a slow success into a retry loop. One deadline spans
     * both round trips rather than one per phase, so a caller asking for five
     * seconds waits five seconds rather than ten.
     *
     * Expiry takes the same cleanup path a failure takes: the feeds leave the
     * cache and the subscribers are released. Without that, the subscriber
     * created a moment ago would keep its connection open with a reference
     * nobody holds, which is the leak an abandoned `await` hides.
     *
     * A bound that is not a positive, finite number is refused rather than
     * ignored. `NaN` and `Infinity` both arrive at `withTimeout`, which reads a
     * non-finite bound as no bound at all, so accepting them would silently
     * restore the unbounded wait this option exists to prevent -- in the one
     * case where the caller believes they set a bound.
     */
    async subscribe(start: FactReference[], specification: Specification, feedTimeoutMs?: number): Promise<CachedFeeds> {
        validateFeedTimeout(feedTimeoutMs);
        return await this.trackLoad(() => this.subscribeToFeeds(start, specification, feedTimeoutMs));
    }

    /**
     * Subscribe as `subscribe` does, for a subscription that waits for a rule
     * to name its reader. A refusal (`ForbiddenError`) resolves to `null` and
     * is not reported on the load-error channel, as `fetchUnlessRefused`
     * explains; every other error is.
     */
    async subscribeUnlessRefused(start: FactReference[], specification: Specification, feedTimeoutMs?: number): Promise<CachedFeeds | null> {
        validateFeedTimeout(feedTimeoutMs);
        return await this.trackLoad(() => refusedAsNull(this.subscribeToFeeds(start, specification, feedTimeoutMs, true)));
    }

    private async subscribeToFeeds(start: FactReference[], specification: Specification, feedTimeoutMs?: number, waiting = false): Promise<CachedFeeds> {
        const reducedSpecification = reduceSpecification(specification);
        const deadline: FeedDeadline | undefined = feedTimeoutMs === undefined
            ? undefined
            : { at: Date.now() + feedTimeoutMs, timeoutMs: feedTimeoutMs };
        const { feeds, decisions } = await this.withDeadline(
            this.getFeedsFromCache(start, reducedSpecification, waiting), deadline,
            "register the feeds for a subscription");

        const subscribers = feeds.map(feed => {
            let subscriber = this.subscribers.get(feed);
            if (!subscriber) {
                // Wrap notifyFactsAdded so this feed's "began delivering data"
                // signal fires after facts are saved (issue #207 W9), letting a
                // reactive diagnostic clear when the race resolves. The
                // subscriber notifies only what its store reported as added
                // (issue #337), so delivery now means new facts arrived rather
                // than a response arrived; the length check is what carried
                // that distinction before, and it holds the line here.
                const notify = async (envelopes: FactEnvelope[]) => {
                    await this.notifyFactsAdded(envelopes);
                    if (envelopes.length > 0) {
                        await this.handleFeedData(feed);
                    }
                };
                subscriber = new Subscriber(feed, this.network, this.store, notify, this.feedRefreshIntervalSeconds,
                    () => this.reregisterFeed(feed));
                this.subscribers.set(feed, subscriber);
            }
            return subscriber;
        });
        const promises = subscribers.map(async subscriber => {
            if (subscriber.addRef()) {
                await subscriber.start();
            }
        });

        try {
            await this.withDeadline(Promise.all(promises), deadline,
                "receive the first response from a subscribed feed");
        }
        catch (e) {
            // If any feed fails, then remove the specification from the cache.
            this.removeFeedsFromCache(start, reducedSpecification);
            this.unsubscribe(feeds);
            throw e;
        }
        // Return the feed hashes alongside the per-feed decisions so the observer
        // can surface diagnostics (issue #207 W5/W6) while still using `feeds`
        // for its keep-alive/unsubscribe bookkeeping.
        return { feeds, decisions };
    }

    /**
     * Await `promise` until the deadline, or without a bound when there is
     * none. `action` completes "waiting to ...", so the message names the
     * round trip that did not answer rather than the method that gave up.
     */
    private async withDeadline<T>(promise: Promise<T>, deadline: FeedDeadline | undefined, action: string): Promise<T> {
        if (deadline === undefined) {
            return await promise;
        }
        const remaining = deadline.at - Date.now();
        const expired = () => new FeedTimeoutError(
            `Timed out after ${deadline.timeoutMs} ms waiting to ${action}.`, deadline.timeoutMs);
        // A budget the earlier phase already spent has to be reported here:
        // withTimeout reads a non-positive bound as no bound at all, so racing
        // on it would wait forever, which is what the caller asked not to do.
        if (remaining <= 0) {
            throw expired();
        }
        const result = await withTimeout(promise, remaining);
        if (result === TIMED_OUT) {
            throw expired();
        }
        return result as T;
    }

    unsubscribe(feeds: string[]) {
        for (const feed of feeds) {
            const subscriber = this.subscribers.get(feed);
            if (!subscriber) {
                throw new Error(`Subscriber not found for feed ${feed}`);
            }
            if (subscriber.release()) {
                subscriber.stop();
                this.subscribers.delete(feed);
            }
        }
    }

    /**
     * `waiting` marks the request of a subscription that waits for a rule to
     * name its reader: a refusal of this request, and only of this one, is then
     * raised as `FeedsRefused` for `refusedAsNull` to recognize.
     */
    private async getFeedsFromCache(start: FactReference[], specification: Specification, waiting = false): Promise<CachedFeeds> {
        const hash = getSpecificationHash(start, specification);
        const entry = this.feedsCache.get(hash);
        if (entry) {
            return entry.cached;
        }
        let response: FeedsResponse;
        try {
            response = await this.network.feeds(start, specification);
        }
        catch (e) {
            if (waiting && e instanceof ForbiddenError) {
                throw new FeedsRefused(e);
            }
            throw e;
        }
        // Old replicators omit `decisions`; normalize to an empty array so every
        // downstream diagnostic channel is simply inert rather than undefined.
        const cachedFeeds: CachedFeeds = {
            feeds: response.feeds,
            decisions: response.decisions ?? []
        };
        this.feedsCache.set(hash, { cached: cachedFeeds, start, specification });
        return cachedFeeds;
    }

    private removeFeedsFromCache(start: FactReference[], specification: Specification) {
        const hash = getSpecificationHash(start, specification);
        this.feedsCache.delete(hash);
    }

    /**
     * Register a feed with the replicator again after it reported the feed
     * gone (issue #243).
     *
     * The feed hash is derived from the feed definition, so re-registering the
     * same specification restores the very hash the running subscriber is
     * already streaming, and the bookmark the store holds against that hash
     * still applies: the subscription resumes where it left off rather than
     * replaying its history.
     *
     * At most one re-registration per feed is in flight, because every attempt
     * in the stream's backoff loop reports the same failure.
     */
    private reregisterFeed(feed: string): Promise<void> {
        const inFlight = this.feedReregistrations.get(feed);
        if (inFlight) {
            return inFlight;
        }
        const promise = this.registerFeedAgain(feed)
            .finally(() => {
                this.feedReregistrations.delete(feed);
            });
        this.feedReregistrations.set(feed, promise);
        return promise;
    }

    private async registerFeedAgain(feed: string): Promise<void> {
        // One feed hash can belong to several cached specifications, so
        // re-register every one that produced it.
        const affected = Array.from(this.feedsCache.entries())
            .filter(([, entry]) => entry.cached.feeds.includes(feed));
        for (const [hash, entry] of affected) {
            // Drop the cached response first so getFeedsFromCache actually
            // reaches the replicator instead of returning the stale entry.
            this.feedsCache.delete(hash);
            await this.getFeedsFromCache(entry.start, entry.specification);
        }
    }

    private async processFeed(feed: string) {
        try {
            let bookmark = await this.store.loadBookmark(feed);

            while (true) {
                this.fetchCount++;
                let decremented = false;
                try {
                    const { references: factReferences, bookmark: nextBookmark } = await this.network.fetchFeed(feed, bookmark);

                    if (factReferences.length === 0) {
                        // The peer has looked as far as `nextBookmark` and found
                        // nothing more for this feed, so keep that position: the
                        // next fetch starts there rather than walking the feed
                        // from the last tuple again (issue #482). `takeBookmark`
                        // is the rule the stream path applies too.
                        bookmark = await takeBookmark(this.store, feed, bookmark, nextBookmark);
                        break;
                    }

                    const knownFactReferences: FactReference[] = await this.store.whichExist(factReferences);
                    const unknownFactReferences: FactReference[] = factReferences.filter(fr => !knownFactReferences.includes(fr));
                    if (unknownFactReferences.length > 0) {
                        let batch = this.currentBatch;
                        if (batch === null) {
                            // Begin a new batch.
                            batch = new LoadBatch(this.network, this.store, this.notifyFactsAdded, () => {
                                if (this.currentBatch === batch) {
                                    this.currentBatch = null;
                                }
                            });
                            this.currentBatch = batch;
                        }
                        batch.add(unknownFactReferences);
                        this.fetchCount--;
                        decremented = true;
                        if (this.fetchCount === 0) {
                            // This is the last fetch, so trigger the batch.
                            batch.trigger();
                        }
                        await batch.completed;
                    }

                    bookmark = nextBookmark;
                    await this.store.saveBookmark(feed, bookmark);
                }
                finally {
                    if (!decremented) {
                        this.fetchCount--;
                        if (this.fetchCount === 0 && this.currentBatch !== null) {
                            // This is the last fetch, so trigger the batch.
                            this.currentBatch.trigger();
                        }
                    }
                }
            }
        }
        finally {
            this.activeFeeds.delete(feed);
        }
    }
}

function getSpecificationHash(start: FactReference[], specification: Specification) {
    const declarationString = describeDeclaration(start, specification.given.map(g => g.label));
    const specificationString = describeSpecification(specification, 0);
    const request = `${declarationString}\n${specificationString}`;
    const hash = computeStringHash(request);
    return hash;
}