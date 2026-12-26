import { Authentication } from "./authentication/authentication";
import { dehydrateReference, Dehydration, HashMap, hashSymbol, hydrate, hydrateFromTree, lookupHash } from './fact/hydrate';
import { HttpError, isAuthenticationChallenge, isUnanswered } from './http/errors';
import { SyncStatus, SyncStatusNotifier } from './http/web-client';
import { DistributionDeniedError, DistributionDiagnostic, isStructuralDenial, toDistributionDiagnostics } from './managers/distributionDiagnostic';
import { FactManager } from './managers/factManager';
import { User } from './model/user';
import { RowStream, RowStreamOptions, startRowStream } from './observer/row-stream';
import { ObservableCollection, Observer, ResultAddedFunc } from './observer/observer';
import { describeSpecification } from './specification/description';
import { extractResults } from './specification/results';
import { SpecificationRow, rowIdentityLabels, toRows } from './specification/row';
import { FactConstructor, SpecificationOf } from './specification/model';
import { Specification } from './specification/specification';
import { detectDisconnectedSpecification } from "./specification/UnionFind";
import { detectMisplacedGrants } from "./specification/grant-refusal";
import { FeedDecision } from './http/messages';
import { FactEnvelope, FactReference } from './storage';
import { toJSON } from './util/obj';
import { Trace } from './util/trace';

export { DistributionDeniedError, DistributionDiagnostic, isStructuralDenial } from './managers/distributionDiagnostic';

export interface Profile {
    displayName: string;
}

export type MakeObservable<T> =
    T extends Array<infer U> ? ObservableCollection<MakeObservable<U>> :
    T extends { [key: string]: unknown } ? { [K in keyof T]: MakeObservable<T[K]> } :
    T;

type WatchArgs<T extends unknown[], U> = [...T, ResultAddedFunc<MakeObservable<U>>];

/**
 * The given facts a row stream starts from, optionally followed by its
 * options. Written as a union rather than a trailing optional so that a
 * caller passing too few givens is a compile-time error rather than an
 * options object in a given's place.
 */
type RowStreamArgs<T extends unknown[]> = T | [...T, RowStreamOptions];

export type Fact = { type: string } & HashMap;

export class Jinaga {
    private errorHandlers: ((message: string) => void)[] = [];
    private distributionDiagnosticHandlers: ((diagnostic: DistributionDiagnostic) => void)[] = [];

    constructor(
        private authentication: Authentication,
        private factManager: FactManager,
        private syncStatusNotifier: SyncStatusNotifier | null
    ) {
        // A load that fails reaches the same channel a failed `fact()` reaches
        // (issue #306). The failure still propagates to whoever asked for the
        // load; this is how an application hears about it without wrapping every
        // query.
        this.factManager.onLoadError(error => this.error(error));
    }

    /**
     * Register an callback to receive error messages.
     * 
     * @param handler A function to receive error messages
     */
    onError(handler: (message: string) => void) {
        this.errorHandlers.push(handler);
    }

    /**
     * Register a callback to receive loading state notifications.
     *
     * The handler receives `true` when the first fetch of a feed goes in flight
     * and `false` when the last one settles, whether it succeeded or failed, so
     * overlapping fetches produce one `true` and one `false` rather than a pair
     * apiece. A failed load also reaches {@link onError}.
     *
     * @param handler A function to receive loading state
     */
    onLoading(handler: (loading: boolean) => void) {
        this.factManager.onLoading(handler);
    }

    /**
     * Register a callback to receive outgoing fact count.
     * A count greater than 0 is an indication to the user that the application is saving.
     *
     * The handler receives the length of the outgoing queue, read from the queue
     * each time it changes: after facts are queued, and after a batch has been
     * sent and removed. A client with no queue -- one saving straight through to
     * the replicator, or one with no replicator at all -- reports 0 once each
     * save completes.
     *
     * @param handler A function to receive the number of facts in the queue
     */
    onProgress(handler: (queueCount: number) => void) {
        this.factManager.onProgress(handler);
    }

    onSyncStatus(handler: (status: SyncStatus) => void) {
        this.syncStatusNotifier?.onSyncStatus(handler);
    }

    /**
     * Register a callback to receive distribution diagnostics (issue #207 W5).
     * Fires for `query`, `watch`, and `subscribe` alike — all three pass through
     * the same per-feed decision capture — whenever a feed is `denied` or
     * `reactive`. Authorized feeds and old replicators (which report no
     * decisions) produce nothing, so this channel is inert until there is
     * something to report.
     *
     * This is the always-on programmatic channel: route it to your own
     * devtools/telemetry. Branch on `diagnostic.reactive` — a `reactive`
     * diagnostic is the subscription race and must never be treated as fatal.
     *
     * A watch retires a `reactive` diagnostic of its own accord (issue #394).
     * It sends what this client has unsent and asks the replicator again, and
     * reports the answer here: `cleared` where the feed is now delivering, or
     * `settled` where the replicator still withheld it although it had received
     * every fact this client had sent. A `settled` diagnostic is the watch's own
     * verdict about that one fetch, not a decision the replicator reported, and
     * a later batch from this client can still clear it.
     *
     * @param handler A function to receive each distribution diagnostic
     */
    onDistributionDiagnostic(handler: (diagnostic: DistributionDiagnostic) => void) {
        this.distributionDiagnosticHandlers.push(handler);
    }

    /**
     * Deliver diagnostics to every registered handler. A throwing handler must
     * not abort delivery to the others or bubble into the operation that
     * produced the diagnostic (a diagnostic is never fatal), so each call is
     * isolated.
     */
    private emitDistributionDiagnostics(diagnostics: DistributionDiagnostic[]) {
        for (const diagnostic of diagnostics) {
            for (const handler of this.distributionDiagnosticHandlers) {
                try {
                    handler(diagnostic);
                }
                catch (e) {
                    Trace.error(e);
                }
            }
        }
    }

    /**
     * Register the specification's feeds for a read, and report what came back
     * as diagnostics (issue #503).
     *
     * A read has a local graph to answer from, so the two answers that are auth
     * states rather than authoring errors leave it able to answer:
     *
     * - A **refused registration** carries its diagnostic on the
     *   `DistributionDeniedError` rather than in a decision, so it is reported
     *   on the instance hook here and then propagates. Without this a
     *   structural denial raised by the registration itself would reach the
     *   caller without ever reaching the hook that exists to report it.
     * - A registration answered **401**, after the reauthentication `post`
     *   already made, becomes a `not-authenticated` diagnostic and the read
     *   goes on against the local graph. Nothing was registered, so the
     *   diagnostic names no feed: there is none to correlate it with. A
     *   subscription has no such answer, so the same challenge rejects its
     *   load.
     * - A fetch the replicator **did not answer** reports no decision and
     *   leaves the read to the local graph (issue #409). A client cannot tell
     *   whether it is offline; what it can tell is whether this request came
     *   back with a response the replicator produced, which is what
     *   {@link isUnanswered} classifies. Whatever feed data arrived before the
     *   failure is already in the store, so the local read includes it.
     *
     * A refusal, a structural denial and a malformed response all still
     * propagate. The replicator answered, or the client is at fault, and
     * neither is absence.
     */
    private async readDiagnostics(references: FactReference[], specification: Specification): Promise<DistributionDiagnostic[]> {
        const specificationText = describeSpecification(specification, 0);
        try {
            const decisions = await this.factManager.fetch(references, specification);
            return toDistributionDiagnostics('query', specificationText, decisions);
        }
        catch (e) {
            if (e instanceof DistributionDeniedError) {
                this.emitDistributionDiagnostics(e.diagnostics);
                throw e;
            }
            if (e instanceof HttpError && isAuthenticationChallenge(e.statusCode)) {
                return [{
                    operation: 'query',
                    specification: specificationText,
                    decision: 'denied',
                    code: 'not-authenticated',
                    reactive: false,
                    reason: e.message
                }];
            }
            if (isUnanswered(e)) {
                // No decision arrived, so there is nothing to report as a
                // diagnostic: the caller receives the local results with an
                // empty `diagnostics`, the same shape an authorized fetch
                // produces when the replicator reported nothing.
                Trace.warn(`The replicator did not answer the fetch for this read, so it is answered from the local graph: ${(e as Error).message}`);
                return [];
            }
            throw e;
        }
    }

    /**
     * Log the user in and return a fact that represents their identity.
     * This method is only valid in the browser.
     * 
     * @returns A promise that resolves to a fact that represents the user's identity, and the user's profile as reported by the configured Passport strategy
     */
    async login<U extends Fact>(): Promise<{ userFact: U, profile: Profile }> {
        const { userFact, profile } = await this.authentication.login();
        return {
            userFact: hydrate<U>(userFact),
            profile
        };
    }

    /**
     * Access the identity of the local machine.
     * This method is only valid for the server and clients with local storage.
     * The local machine's identity is not shared with remote machines.
     * 
     * @returns A promise that resolves to the local machine's identity
     */
    async local<D extends Fact>(): Promise<D> {
        const deviceFact = await this.authentication.local();
        return hydrate<D>(deviceFact);
    }
    
    /**
     * Creates a new fact.
     * This method is asynchronous.
     * It will be resolved when the fact has been persisted.
     * 
     * @param prototype The fact to save and share
     * @returns The fact that was just created
     */
    async fact<T extends Fact>(prototype: T) : Promise<T> {
        if (!prototype) {
            return prototype;
        }
        try {
            const fact = this.validateFact(prototype);
            const dehydration = new Dehydration();
            const reference = dehydration.dehydrate(fact);
            const factRecords = dehydration.factRecords();
            const hydrated = hydrateFromTree([reference], factRecords)[0];
            const envelopes = factRecords.map(fact => {
                return <FactEnvelope>{
                    fact: fact,
                    signatures: []
                };
            });
            const authorized = await this.authentication.authorize(envelopes);
            const saved = await this.factManager.save(authorized);
            return hydrated as T;
        } catch (error) {
            this.error(error);
            throw error;
        }
    }

    /**
     * Execute a query for facts matching a specification.
     *
     * This fetches from the replicator and then reads. A fetch the replicator
     * does not answer leaves the result to the local store (issue #409): the
     * failure is logged and the read goes on against this replica's own graph,
     * which is the only answer there is. A refusal, a structural distribution
     * denial and a malformed response all still reject, because the replicator
     * answered or the client is at fault.
     *
     * @param specification Use Model.given().match() to create a specification
     * @param given The fact or facts from which to begin the query
     * @returns A promise that resolves to an array of results
     */
    async query<T extends unknown[], U>(specification: SpecificationOf<T, U>, ...given: T): Promise<U[]> {
        const innerSpecification = specification.specification;
        
        detectDisconnectedSpecification(innerSpecification);
        detectMisplacedGrants(innerSpecification);

        if (!given || given.some(g => !g)) {
            return [];
        }
        if (given.length !== innerSpecification.given.length) {
            throw new Error(`Expected ${innerSpecification.given.length} given facts, but received ${given.length}.`);
        }

        const references = given.map(g => this.prepareFactReference(g));
        const diagnostics = await this.readDiagnostics(references, innerSpecification);
        this.emitDistributionDiagnostics(diagnostics);
        // Fail loudly, by default, for a structural denial (a missing rule or a
        // spec narrowed past its rule) that provably never self-heals. A
        // one-shot `query` has no "later" to wait for — unlike `subscribe`, whose
        // feed stays open and delivers if an authorizing fact arrives —
        // so a silent empty result is indistinguishable from "no data" and hides
        // the mis-authored spec or distribution rule. This matches the write
        // path's exception-on-authorization-failure contract (issue
        // jinaga-server#179). A `reactive` decision (the subscription race) is
        // NEVER thrown for — it can self-heal — and neither are non-structural
        // denials (`principal-excluded` / `not-authenticated`), which are auth
        // states rather than authoring errors. Callers that want to inspect any
        // decision without throwing use `queryWithDiagnostics`.
        const structural = diagnostics.filter(isStructuralDenial);
        if (structural.length > 0) {
            throw new DistributionDeniedError(structural);
        }
        const projectedResults = await this.factManager.read(references, innerSpecification);
        const extracted = extractResults(projectedResults, innerSpecification.projection);
        Trace.counter("facts_loaded", extracted.totalCount);
        return extracted.results;
    }

    /**
     * Read the rows that currently match a specification, identified the same
     * way a row stream identifies them.
     *
     * `query` answers "what does this specification select", which is what an
     * application renders. A durable consumer needs one thing more: a stable
     * identity for the row, so that the set it reads and the changes a stream
     * delivers can be deduplicated against each other. That identity is
     * `rowHash`, and it is the same value `watchRows` and `subscribeRows`
     * deliver for the same row, on the add and on the remove.
     *
     * That pairing is what makes a periodic sweep work. A stream's
     * notifications are a hint and can be dropped, so a durable consumer reads
     * the outstanding set on an interval and treats what it finds as the
     * source of truth; one row identity across both paths is what keeps the
     * two from doing the same work twice.
     *
     * Like `query`, this fetches from the replicator before reading, so it is
     * also how a consumer pulls work that has not reached this client yet, and
     * like `query` a fetch the replicator does not answer leaves the result to
     * the local store (issue #409). It materializes the whole matching set:
     * bound it by the specification or by the given, not by this call.
     *
     * @param specification Use Model.given().match() to create a specification
     * @param given The fact or facts from which to begin the query
     * @returns The current rows, each carrying the projection and its row hash
     */
    async queryRows<T extends unknown[], U>(specification: SpecificationOf<T, U>, ...given: T): Promise<SpecificationRow<U>[]> {
        const innerSpecification = specification.specification;

        detectDisconnectedSpecification(innerSpecification);
        detectMisplacedGrants(innerSpecification);

        if (!given || given.some(g => !g)) {
            return [];
        }
        if (given.length !== innerSpecification.given.length) {
            throw new Error(`Expected ${innerSpecification.given.length} given facts, but received ${given.length}.`);
        }

        const references = given.map(g => this.prepareFactReference(g));
        const diagnostics = await this.readDiagnostics(references, innerSpecification);
        this.emitDistributionDiagnostics(diagnostics);
        // Same contract as `query`: a structural denial provably never
        // self-heals, so a silent empty result would hide the mis-authored
        // specification or distribution rule.
        const structural = diagnostics.filter(isStructuralDenial);
        if (structural.length > 0) {
            throw new DistributionDeniedError(structural);
        }
        const projectedResults = await this.factManager.read(references, innerSpecification);
        const labels = rowIdentityLabels(innerSpecification);
        const { rows, totalCount } = toRows<U>(projectedResults, innerSpecification, labels);
        // Counts facts the way `query` does: nested collection rows included,
        // so one read reports the same number through either surface.
        Trace.counter("facts_loaded", totalCount);
        return rows;
    }

    /**
     * Execute a query and return, alongside the results, the distribution
     * diagnostics correlated to this exact fetch (issue #207 W8b). This is the
     * one-shot, correlated channel deliberate callers (e.g. the factual MCP)
     * use to distinguish "denied by distribution" from "authorized but empty"
     * in a single call — without a `POST /feeds/explain` endpoint.
     *
     * Unlike `query`, this never throws on a distribution decision. A `reactive`
     * decision (the current user is not authorized now, and the feed can
     * self-heal if an authorizing fact arrives) is reported
     * as a diagnostic, not an error; the results stay silently empty. Against an
     * old replicator that omits decisions, `diagnostics` is always empty.
     *
     * A fetch the replicator does not answer leaves the result to the local
     * store (issue #409), and `diagnostics` is empty in that case too: no
     * decision arrived, so there is nothing to correlate the results with.
     *
     * @param specification Use Model.given().match() to create a specification
     * @param given The fact or facts from which to begin the query
     * @returns A promise resolving to the projected results and the diagnostics
     */
    async queryWithDiagnostics<T extends unknown[], U>(specification: SpecificationOf<T, U>, ...given: T): Promise<{ results: U[]; diagnostics: DistributionDiagnostic[] }> {
        const innerSpecification = specification.specification;

        detectDisconnectedSpecification(innerSpecification);
        detectMisplacedGrants(innerSpecification);

        if (!given || given.some(g => !g)) {
            return { results: [], diagnostics: [] };
        }
        if (given.length !== innerSpecification.given.length) {
            throw new Error(`Expected ${innerSpecification.given.length} given facts, but received ${given.length}.`);
        }

        const references = given.map(g => this.prepareFactReference(g));
        const diagnostics = await this.readDiagnostics(references, innerSpecification);
        const projectedResults = await this.factManager.read(references, innerSpecification);
        const extracted = extractResults(projectedResults, innerSpecification.projection);
        Trace.counter("facts_loaded", extracted.totalCount);
        // Also drive the always-on instance hook so a caller that registered
        // `onDistributionDiagnostic` sees these alongside the correlated return
        // value, exactly as it would for a plain `query`.
        this.emitDistributionDiagnostics(diagnostics);
        return { results: extracted.results, diagnostics };
    }

    /**
     * Receive notification when a projection changes.
     * The notification function will initially receive all matching results.
     * It will then subsequently receive new results as they are created.
     * Return a function to be called when the result is removed.
     * 
     * @param specification Use Model.given().match() to create a specification
     * @param given The fact or facts from which to begin the query
     * @param resultAdded A function to receive the initial and new results
     * @returns An observer to control notifications
     */
    watch<T extends unknown[], U>(specification: SpecificationOf<T, U>, ...args: WatchArgs<T, U>): Observer<U> {
        const given: T = args.slice(0, args.length - 1) as T;
        const resultAdded = args[args.length - 1] as ResultAddedFunc<U>;
        const innerSpecification = specification.specification;

        // Refused before anything is observed or fetched, as `query` refuses
        // it, so the author hears of it with no replicator connected.
        detectMisplacedGrants(innerSpecification);

        if (!given) {
            throw new Error("No given facts provided.");
        }
        if (given.some(g => !g)) {
            throw new Error("One or more given facts are null.");
        }
        if (!resultAdded || typeof resultAdded !== "function") {
            throw new Error("No resultAdded function provided.");
        }
        if (given.length !== innerSpecification.given.length) {
            throw new Error(`Expected ${innerSpecification.given.length} given facts, but received ${given.length}.`);
        }

        const references = given.map(g => this.prepareFactReference(g));

        return this.factManager.startObserver<U>(references, innerSpecification, resultAdded, false,
            diagnostics => this.emitDistributionDiagnostics(diagnostics));
    }

    /**
     * Request server-sent events when a fact affects query results.
     * While the subscription is active, the server will push matching facts
     * to the client. Call Subscription.stop() to stop receiving events.
     * 
     * @param specification Use Model.given().match() to create a specification
     * @param given The fact or facts from which to begin the subscription
     * @returns A subscription, which remains running until you call stop
     */
    subscribe<T extends unknown[], U>(specification: SpecificationOf<T, U>, ...args: WatchArgs<T, U>): Observer<U> {
        const given: T = args.slice(0, args.length - 1) as T;
        const resultAdded = args[args.length - 1] as ResultAddedFunc<U>;
        const innerSpecification = specification.specification;

        // Refused before anything is observed or fetched, as `query` refuses
        // it, so the author hears of it with no replicator connected.
        detectMisplacedGrants(innerSpecification);

        if (!given) {
            throw new Error("No given facts provided.");
        }
        if (given.some(g => !g)) {
            throw new Error("One or more given facts are null.");
        }
        if (!resultAdded || typeof resultAdded !== "function") {
            throw new Error("No resultAdded function provided.");
        }
        if (given.length !== innerSpecification.given.length) {
            throw new Error(`Expected ${innerSpecification.given.length} given facts, but received ${given.length}.`);
        }

        const references = given.map(g => this.prepareFactReference(g));

        return this.factManager.startObserver<U>(references, innerSpecification, resultAdded, true,
            diagnostics => this.emitDistributionDiagnostics(diagnostics));
    }

    /**
     * Watch the rows of a specification: the ones that match now, and the ones
     * that enter or leave from here on.
     *
     * Like `watch`, this fetches and then observes locally. It does not hold
     * the specification's feed open, so facts saved elsewhere after the fetch
     * reach it only when something else pulls them. Use `subscribeRows` when
     * the stream should keep receiving.
     *
     * The one thing it does ask about again is a feed the replicator answered
     * pending authorization, which is the race against this client's own save
     * (issue #394): the stream flushes what this client has unsent, asks once
     * more, and then asks again after each later batch leaves, while any feed
     * of its own is still pending. Those rows arrive before the promise this
     * method returns resolves, and a feed that is still withheld once the
     * replicator has everything this client sent reports a `settled`
     * diagnostic through `onDistributionDiagnostic`.
     *
     * The rows that already match are read AFTER the listeners are installed
     * and delivered through the same stream as every later change, so a row
     * saved while the read is in flight is delivered rather than lost, and a
     * consumer has one code path for a row rather than two. That ordering is
     * not something a caller can assemble incorrectly, because there is no
     * assembly.
     *
     * @param specification Use Model.given().match() to create a specification
     * @param args The fact or facts from which to begin, optionally followed by options; `capacity` sizes the queue of undelivered changes
     * @returns A stream; iterate it, and call stop() when done
     */
    async watchRows<T extends unknown[], U>(
        specification: SpecificationOf<T, U>,
        ...args: RowStreamArgs<T>
    ): Promise<RowStream<U>> {
        return await this.startRows<U>("watchRows", specification.specification, args, { from: "current", feed: "none" });
    }

    /**
     * Watch only the changes: nothing is delivered for a row that already
     * matches.
     *
     * The right shape for a consumer that reacts to change and already holds
     * the state (a cache invalidation, a metric). Silently the wrong shape for
     * one that must process every row, which is why it is a different method
     * rather than a flag on `watchRows`: the choice is a word you type, not an
     * argument you can leave at its default.
     *
     * @param specification Use Model.given().match() to create a specification
     * @param args The fact or facts from which to begin, optionally followed by options; `capacity` sizes the queue of undelivered changes
     * @returns A stream; iterate it, and call stop() when done
     */
    async watchChanges<T extends unknown[], U>(
        specification: SpecificationOf<T, U>,
        ...args: RowStreamArgs<T>
    ): Promise<RowStream<U>> {
        return await this.startRows<U>("watchChanges", specification.specification, args, { from: "now", feed: "none" });
    }

    /**
     * Subscribe to the rows of a specification: the ones that match now, and
     * the ones that enter or leave from here on, with the feed held open.
     *
     * The feed is what `subscribe` has always meant here, and it is how a
     * caller says to keep the socket open. While this stream is running the
     * replicator pushes matching facts to this client, they are saved, and the
     * stream delivers them. Call `stop()` to release the feed along with the
     * listeners.
     *
     * This is the method a durable consumer wants. It is `watchRows` plus the
     * one thing that makes a server-side worker see anything at all: without a
     * held feed and without a periodic `queryRows` sweep, a client observes
     * only what it saved itself.
     *
     * This awaits the replicator -- registering the feeds, then their first
     * response -- so a caller on a boot path should bound it with
     * `feedTimeoutMs` or start it without awaiting. Unbounded, a replicator
     * that accepts the connection and never answers holds the boot path open
     * with no signal that anything is wrong (issue #280).
     *
     * @param specification Use Model.given().match() to create a specification
     * @param args The fact or facts from which to begin, optionally followed by options; `capacity` sizes the queue of undelivered changes, and `feedTimeoutMs` bounds the wait for the replicator, covering feed registration and the first response together
     * @returns A stream; iterate it, and call stop() to release the feed
     */
    async subscribeRows<T extends unknown[], U>(
        specification: SpecificationOf<T, U>,
        ...args: RowStreamArgs<T>
    ): Promise<RowStream<U>> {
        return await this.startRows<U>("subscribeRows", specification.specification, args, { from: "current", feed: "held" });
    }

    /**
     * Subscribe to only the changes, with the feed held open: nothing is
     * delivered for a row that already matches.
     *
     * Like `subscribeRows`, this awaits the replicator, and `feedTimeoutMs`
     * bounds that wait.
     *
     * @param specification Use Model.given().match() to create a specification
     * @param args The fact or facts from which to begin, optionally followed by options; `capacity` sizes the queue of undelivered changes, and `feedTimeoutMs` bounds the wait for the replicator, covering feed registration and the first response together
     * @returns A stream; iterate it, and call stop() to release the feed
     */
    async subscribeChanges<T extends unknown[], U>(
        specification: SpecificationOf<T, U>,
        ...args: RowStreamArgs<T>
    ): Promise<RowStream<U>> {
        return await this.startRows<U>("subscribeChanges", specification.specification, args, { from: "now", feed: "held" });
    }

    /**
     * Split the givens from the options and start the stream.
     *
     * The options object is optional and trails the givens, so the two are
     * told apart by count: one more argument than the specification has givens
     * means the last is options. A caller who passes the wrong number of
     * givens is already wrong, and hears about it here.
     */
    private async startRows<U>(
        method: string,
        specification: Specification,
        args: unknown[],
        mode: { from: "current" | "now", feed: "held" | "none" }
    ): Promise<RowStream<U>> {
        detectMisplacedGrants(specification);
        const expected = specification.given.length;
        let given: unknown[];
        let options: RowStreamOptions;
        if (args.length === expected) {
            given = args;
            options = {};
        }
        else if (args.length === expected + 1) {
            given = args.slice(0, expected);
            options = (args[expected] ?? {}) as RowStreamOptions;
        }
        else {
            throw new Error(`${method} expected ${expected} given facts, but received ${args.length}.`);
        }
        if (given.some(g => g === undefined || g === null)) {
            throw new Error("One or more given facts are null.");
        }

        return await startRowStream<U>(this.factManager, specification,
            given.map(g => this.prepareFactReference(g)), { ...mode, ...options },
            decisions => this.reportStreamDecisions(specification, mode.feed, decisions),
            // The clearing and settled diagnostics a `watchRows` produces for a
            // pending feed (issue #394) go where its pending diagnostic already
            // goes. They are the stream's own verdicts rather than the
            // replicator's decisions, so they do not pass through
            // `reportStreamDecisions`, which maps decisions and throws on a
            // structural denial.
            diagnostic => this.emitDistributionDiagnostics([diagnostic]));
    }

    private reportStreamDecisions(specification: Specification, feed: "held" | "none", decisions: FeedDecision[]) {
        const diagnostics = toDistributionDiagnostics(
            feed === "held" ? 'subscribe' : 'watch',
            describeSpecification(specification, 0),
            decisions
        );
        this.emitDistributionDiagnostics(diagnostics);
        // Same contract as `query` and `queryRows`: a structural denial never
        // self-heals, so a stream that could never deliver fails at its start
        // rather than looking like an empty set forever.
        const structural = diagnostics.filter(isStructuralDenial);
        if (structural.length > 0) {
            throw new DistributionDeniedError(structural);
        }
    }

    /**
     * Compute the SHA-256 hash of a fact.
     * This is a deterministic hash that can be used to identify the fact.
     * @param fact The fact to hash
     * @returns The SHA-256 hash of the fact as a base-64 string
     */
    static hash<T extends Fact>(fact: T) {
        const hash = lookupHash(fact);
        if (hash) {
            return hash;
        }
        const error = this.getFactError(fact);
        if (error) {
            throw new Error(`Cannot hash the object. It is not a fact. ${error}: ${JSON.stringify(fact)}`);
        }
        const reference = dehydrateReference(fact);
        return reference.hash;
    }

    /**
     * Create a strongly-typed fact reference from a type constructor and hash.
     * This allows you to create a minimal fact object that can be used with
     * query, watch, and subscribe APIs when you only have the hash.
     * 
     * @param ctor The constructor function with a static Type property
     * @param hash The SHA-256 hash of the fact as a base-64 string
     * @returns A fact reference object typed as T
     */
    static factReference<T extends Fact>(ctor: FactConstructor<T>, hash: string): T {
        const type = (ctor as any).Type;
        if (!type || typeof type !== 'string') {
            throw new Error(`Constructor must have a static Type property of type string. Found: ${typeof type}`);
        }
        
        const factRef = {
            type: type
        } as T;
        
        // Set the hash symbol if available
        if (hashSymbol) {
            (factRef as any)[hashSymbol] = hash;
        }
        
        return factRef;
    }

    /**
     * Compute the SHA-256 hash of a fact.
     * This is a deterministic hash that can be used to identify the fact.
     * @param fact The fact to hash
     * @returns The SHA-256 hash of the fact as a base-64 string
     */
    hash<T extends Fact>(fact: T) {
        return Jinaga.hash(fact);
    }

    /**
     * Create a strongly-typed fact reference from a type constructor and hash.
     * This allows you to create a minimal fact object that can be used with
     * query, watch, and subscribe APIs when you only have the hash.
     * 
     * @param ctor The constructor function with a static Type property
     * @param hash The SHA-256 hash of the fact as a base-64 string
     * @returns A fact reference object typed as T
     */
    factReference<T extends Fact>(ctor: FactConstructor<T>, hash: string): T {
        return Jinaga.factReference(ctor, hash);
    }

    /**
     * Purge the data store of all descendants of purge roots.
     * A purge root is a fact that satisfies a purge condition.
     * @returns Resolves when the data store has been purged.
     */
    purge(): Promise<void> {
        return this.factManager.purge();
    }

    /**
     * Processes the queue immediately, bypassing any delay.
     * This allows you to ensure that all facts have been sent to the server.
     */
    push(): Promise<void> {
        return this.factManager.push();
    }

    /**
     * Create some facts owned by a single-use principal. A key pair is
     * generated for the principal and used to sign the facts. The private
     * key is discarded after the facts are saved.
     * 
     * @param func A function that saves a set of facts and returns one or more of them
     * @returns The result of the function
     */
    async singleUse<T>(func: (principal: User) => Promise<T>): Promise<T> {
        try {
            const { last } = await this.factManager.beginSingleUse();
            const principal = hydrate<User>(last);
            return await func(principal);
        } finally {
            this.factManager.endSingleUse();
        }
    }

    private validateFact(prototype: Fact): Fact {
        let fact = this.removeNullPredecessors(prototype);

        const error = Jinaga.getFactError(fact);
        if (error) {
            throw new Error(error);
        }

        return fact as Fact;
    }

    private removeNullPredecessors(fact: HashMap): HashMap {
        if (!fact) {
            return fact;
        }
        if (fact instanceof Date) {
            return fact;
        }
        if (typeof fact !== 'object') {
            return fact;
        }
        if (Array.isArray(fact)) {
            // Let the validator report the error
            return fact;
        }
        if (lookupHash(fact)) {
            // If the fact has a hash symbol, then we need to retain its identity
            return fact;
        }
        const result: any = {};
        for (const key in fact) {
            const value = fact[key];
            if (value !== null && value !== undefined) {
                if (Array.isArray(value)) {
                    result[key] = value.filter(v => v !== null && v !== undefined).map(v => this.removeNullPredecessors(v));
                } else if (typeof value === 'object') {
                    result[key] = this.removeNullPredecessors(value);
                } else {
                    result[key] = value;
                }
            }
        }
        return result;
    }

    private static getFactError(prototype: HashMap): string | undefined {
        if (!prototype) {
            return 'A fact cannot be null.';
        }
        if (!('type' in prototype)) {
            return 'Specify the type of the fact and all of its predecessors.';
        }
        for (const field in prototype) {
            const value = toJSON(prototype[field]);
            if (typeof(value) === 'object') {
                if (Array.isArray(value)) {
                    for (const element of value) {
                        const error = this.getFactError(element);
                        if (error) {
                            return error;
                        }
                    }
                }
                else {
                    const error = this.getFactError(value);
                    if (error) {
                        return error;
                    }
                }
            }
            else if (typeof(value) === 'function') {
                return `A fact may not have any methods: ${field} in ${prototype.type} is a function.`;
            }
        }
    }

    private error(error: any) {
        Trace.error(error);
        this.errorHandlers.forEach((errorHandler) => {
            errorHandler(error);
        });
    }

    private prepareFactReference(g: unknown): FactReference {
        // Check if this is a factReference created by our helper
        // It should be an object with only a 'type' field and a hashSymbol
        if (typeof g === 'object' && g !== null) {
            const obj = g as any;
            const keys = Object.keys(obj);
            const hasType = typeof obj.type === 'string';
            const hasHash = hashSymbol && obj[hashSymbol];
            
            // If it only has a 'type' field and a hash symbol, treat it as a fact reference
            if (hasType && hasHash && keys.length === 1 && keys[0] === 'type') {
                return {
                    type: obj.type,
                    hash: hashSymbol ? obj[hashSymbol] : ''
                };
            }
        }
        
        // Otherwise, process it as a normal fact
        const fact = JSON.parse(JSON.stringify(g));
        const validatedFact = this.validateFact(fact);
        return dehydrateReference(validatedFact);
    }
}

