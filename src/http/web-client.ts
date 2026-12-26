import { serializeSave } from "../fork/serialize";
import { FactEnvelope } from "../storage";
import { Trace } from "../util/trace";
import { ContentTypeGraph, ContentTypeJson, ContentTypeText, PostAccept, PostContentType } from "./ContentType";
import { ConnectionError, HttpError, isRefusal } from "./errors";
import { parseFeedsResponse } from "./messageParsers";
import { FeedResponse, FeedsResponse, LoadMessage, LoadResponse, LoginResponse } from "./messages";
import { RetryOptions, RetrySchedule, RetryWaits, resolveRetrySchedule } from "./retry";
import { serializeGraph } from "./serializer";

export type SyncStatus = {
    sending: boolean;
    retrying: boolean;
    retryInSeconds: number;
    warning: string;
}

/**
 * Report that a request is about to wait before trying again, with the wait the
 * schedule just produced and the transient error that provoked it (issue #399).
 *
 * The call site supplies it rather than the retry loop deciding for itself.
 * `SyncStatus` describes outgoing facts, so a retried `POST /save` reports and a
 * retried `POST /load` reports nothing, and that is a property of the caller
 * rather than of the loop: passing the reporting in keeps the loop from
 * branching on the path it was handed.
 */
export type RetryReporter = (waitMs: number, error: string) => void;

/**
 * Notified when a request came back with a response the replicator gave
 * (issue #400). It carries nothing: what it reports is that the replicator
 * answered, which is the only evidence a client has that it is reachable.
 */
export type ResponseListener = () => void;

/**
 * Notified when a `POST /save` is about to wait before trying again (issue
 * #394). It carries nothing: what it reports is that the replicator is not
 * answering this save yet, which is all a caller bounding a flush needs.
 */
export type SaveRetryListener = () => void;

export class SyncStatusNotifier {
    private syncStatusHandlers: ((status: SyncStatus) => void)[] = [];

    onSyncStatus(handler: (status: SyncStatus) => void) {
        this.syncStatusHandlers.push(handler);
    }

    notify(status: SyncStatus) {
        this.syncStatusHandlers.forEach(handler => {
            handler(status);
        });
    }
}

export interface HttpSuccess {
    result: "success";
    response: {}
}

export interface HttpFailure {
    result: "failure";
    error: string;
    /** HTTP status, when the connection knows it. See {@link httpError}. */
    statusCode?: number;
    /** Raw response body, preserved for callers that want to inspect it. */
    body?: unknown;
}

export interface HttpRetry {
    result: "retry";
    error: string
    /** HTTP status, when the connection knows it. See {@link httpError}. */
    statusCode?: number;
    /** Raw response body, preserved for callers that want to inspect it. */
    body?: unknown;
}

export type HttpResponse = HttpSuccess | HttpFailure | HttpRetry;

export interface HttpConnection {
    /**
     * Read a path, resolving with the parsed response body. It reports a
     * failure only by throwing, and which error it throws is what tells a read
     * whether the replicator answered (issue #533). There are three cases:
     *
     * - **A response with an error status.** Throw an `HttpError` carrying that
     *   status, or a `ForbiddenError` for a 403. The status decides what a
     *   read does. A 403, or a 401 that reauthenticating did not cure, refuses
     *   this reader that feed's page: the feed's fetch ends, and `query` serves
     *   the local graph. A transient status (408, 429 or 5xx) also falls back
     *   to the local graph. Any other error status, such as a 400 or a 404,
     *   makes `query` reject.
     * - **No response at all.** Throw a `ConnectionError`. There is no status
     *   to report, and none is to be invented: a request that got no response
     *   never reached a replicator that could judge it, and a read it did not
     *   answer serves the replica's own graph.
     * - **Anything else thrown** is read as a defect rather than as absence,
     *   and `query` rejects with it. A malformed response is the case this
     *   keeps outside: the replicator answered and the answer was wrong.
     */
    get(path: string): Promise<{}>;
    getStream(path: string, onResponse: (response: {}) => Promise<void>, onError: (err: Error) => void, feedRefreshIntervalSeconds: number): () => void;
    post(path: string, contentType: PostContentType, accept: PostAccept, body: string, timeoutSeconds: number): Promise<HttpResponse>;
    getAcceptedContentTypes(path: string): Promise<string[]>;
}

/**
 * Build the error to throw for a failed response. A connection that reports the
 * status gets the richer `HttpError`, so callers can read `statusCode` and the
 * raw `body` (issue #234); the status is optional on `HttpFailure`/`HttpRetry`,
 * so a third-party `HttpConnection` that omits it gets a `ConnectionError`,
 * which says the one thing there is to say about it: the request failed and
 * nothing came back that the replicator produced (issue #409).
 */
function httpError(response: HttpFailure | HttpRetry): Error {
    return response.statusCode === undefined
        ? new ConnectionError(response.error)
        : new HttpError(response.error, response.statusCode, response.body);
}

function delay(timeMs: number): Promise<void> {
    return new Promise<void>(resolve => {
        setTimeout(resolve, timeMs);
    });
}

export interface WebClientConfig {
    timeoutSeconds: number;
    /**
     * How long a failed request waits before it is retried, and how long the
     * retrying may go on (issue #305). Defaults reproduce the schedule the
     * client used when it was fixed: four attempts over roughly seven seconds.
     */
    retry?: RetryOptions;
}

export class WebClient {
    private saveContentTypes: string[] | null = null;
    private readonly retrySchedule: RetrySchedule;
    private readonly responseListeners = new Set<ResponseListener>();
    private readonly saveRetryListeners = new Set<SaveRetryListener>();

    constructor(
        private httpConnection: HttpConnection,
        private syncStatusNotifier: SyncStatusNotifier,
        private config: WebClientConfig) {
        this.retrySchedule = resolveRetrySchedule(config.retry);
    }

    /**
     * Register a listener for every response the replicator gave (issue #400).
     * Returns a function that unregisters it.
     *
     * A client cannot tell whether it is offline. The one thing it can observe
     * is that a request it made came back with an answer the replicator
     * produced, which is what this reports: a success, or a refusal as
     * {@link isRefusal} classifies it. A connection failure, a transient status
     * and an authentication challenge are all excluded, because none of them
     * shows the request reached a replicator at all.
     *
     * The outgoing queue subscribes to it, so facts that stalled on a lost
     * connection are sent once the replicator starts answering again rather
     * than waiting for the application to write.
     */
    onResponse(listener: ResponseListener): () => void {
        this.responseListeners.add(listener);
        return () => {
            this.responseListeners.delete(listener);
        };
    }

    /**
     * Register a listener for every retry of a `POST /save` (issue #394).
     * Returns a function that unregisters it.
     *
     * The same event the sync status reports as `retrying: true` (issue #399),
     * on a channel a caller can unregister from. A watch waiting for its own
     * facts to reach the replicator ends that wait here: a save that is
     * retrying is one the replicator is not answering, and waiting out its
     * schedule would hold the watch's load for the whole retry budget, which is
     * unbounded under `retry: { timeoutMs: 0 }`.
     */
    onSaveRetry(listener: SaveRetryListener): () => void {
        this.saveRetryListeners.add(listener);
        return () => {
            this.saveRetryListeners.delete(listener);
        };
    }

    /**
     * Report that the replicator answered. A listener's failure is logged and
     * swallowed: the request it is reporting has already succeeded, and letting
     * a listener turn that into a rejection would make the report change what
     * the request returns.
     */
    private notifyResponse() {
        this.responseListeners.forEach(listener => {
            try {
                listener();
            }
            catch (error) {
                Trace.error(error);
            }
        });
    }

    /**
     * Report a failure that is the replicator's own answer, and hand the error
     * back so the caller can throw it. Derived from {@link isRefusal} rather
     * than from a second list of statuses here.
     */
    private reported<T>(error: T): T {
        if (isRefusal(error)) {
            this.notifyResponse();
        }
        return error;
    }

    /**
     * `POST` through the connection, reporting a refusal it raised by throwing.
     *
     * An `HttpConnection` reports a failure in either of two shapes, and
     * `FetchConnection` uses both: most error statuses come back as an
     * `HttpFailure`, while a 403 is thrown as a `ForbiddenError` so the
     * replicator's forbidden reason survives. A refusal classified only on the
     * returned shape would therefore miss the one status most likely to carry
     * it, so the thrown shape is classified here and the returned one at each
     * caller's own exit.
     */
    private async postReporting(path: string, contentType: PostContentType, accept: PostAccept, body: string): Promise<HttpResponse> {
        try {
            return await this.httpConnection.post(path, contentType, accept, body, this.config.timeoutSeconds);
        }
        catch (error) {
            throw this.reported(error);
        }
    }

    /**
     * `GET` a path, reporting the response the replicator gave. The connection
     * reports a failure by throwing, so both outcomes are classified here.
     */
    private async getReporting(path: string): Promise<{}> {
        try {
            const response = await this.httpConnection.get(path);
            this.notifyResponse();
            return response;
        }
        catch (error) {
            throw this.reported(error);
        }
    }

    async login() {
        return <LoginResponse> await this.getReporting('/login');
    }

    /**
     * Publish a sync status to whoever registered through `j.onSyncStatus`.
     * The notifier has been held here since the client was written but never
     * fired, so the public handler could never observe anything. The save
     * queue uses it to report that it is not draining (issue #245).
     */
    notifySyncStatus(status: SyncStatus) {
        this.syncStatusNotifier.notify(status);
    }

    async save(envelopes: FactEnvelope[]) {
        if (this.saveContentTypes === null) {
            this.saveContentTypes = await this.httpConnection.getAcceptedContentTypes('/save');
        }

        if (this.saveContentTypes.includes(ContentTypeGraph)) {
            await this.post('/save', ContentTypeGraph, undefined, serializeGraph(envelopes));
        } else {
            await this.post('/save', ContentTypeJson, ContentTypeJson, JSON.stringify(serializeSave(envelopes)));
        }
    }

    async saveWithRetry(envelopes: FactEnvelope[]) {
        if (this.saveContentTypes === null) {
            this.saveContentTypes = await this.httpConnection.getAcceptedContentTypes('/save');
        }

        if (this.saveContentTypes.includes(ContentTypeGraph)) {
            await this.postWithLimitedRetry('/save', ContentTypeGraph, undefined, serializeGraph(envelopes), this.reportSaveRetry);
        } else {
            await this.postWithLimitedRetry('/save', ContentTypeJson, ContentTypeJson, JSON.stringify(serializeSave(envelopes)), this.reportSaveRetry);
        }
    }

    async load(load: LoadMessage) {
        return <LoadResponse> await this.post('/load', ContentTypeJson, ContentTypeJson, JSON.stringify(load));
    }

    async loadWithRetry(load: LoadMessage) {
        return <LoadResponse> await this.postWithLimitedRetry('/load', ContentTypeJson, ContentTypeJson, JSON.stringify(load));
    }

    async feeds(request: string): Promise<FeedsResponse> {
        const response = await this.post('/feeds', ContentTypeText, ContentTypeJson, request);
        return parseFeedsResponse(response);
    }

    async feed(feed: string, bookmark: string): Promise<FeedResponse> {
        return <FeedResponse> await this.getReporting(`/feeds/${feed}?b=${bookmark}`);
    }

    streamFeed(feed: string, bookmark: string, onResponse: (response: FeedResponse) => Promise<void>, onError: (err: Error) => void, feedRefreshIntervalSeconds: number): () => void {
        return this.httpConnection.getStream(`/feeds/${feed}?b=${bookmark}`, r => {
            // Data on the stream is the replicator answering, so it counts the
            // same way a request's response does (issue #400).
            this.notifyResponse();
            return onResponse(r as FeedResponse);
        }, onError, feedRefreshIntervalSeconds);
    }

    private async post(path: string, contentType: PostContentType, accept: PostAccept, body: string) {
        const response = await this.postReporting(path, contentType, accept, body);
        if (response.result === 'success') {
            this.notifyResponse();
            return response.response;
        }
        else {
            throw this.reported(httpError(response));
        }
    }

    /**
     * Publish each retry of a `POST /save` through the sync status, so a
     * consumer learns that the save is stalled while it still is rather than
     * once the schedule has run out (issue #399). An unreachable replicator
     * reaches the retry loop too -- `FetchConnection` reports a network error
     * and its own timeout as statuses the loop reads as transient -- so without
     * this the first a consumer heard of one was the stall warning, minutes
     * later, or never under an unbounded schedule.
     *
     * `retryInSeconds` is the wait the schedule just produced, carried here in
     * the milliseconds the loop is about to wait, rather than a second
     * calculation of the backoff beside the one that does the waiting
     * (Article 2).
     */
    private readonly reportSaveRetry: RetryReporter = (waitMs, error) => {
        this.notifySyncStatus({
            sending: true,
            retrying: true,
            retryInSeconds: waitMs / 1000,
            warning: error
        });
        // The same event, on the channel `onSaveRetry` serves (issue #394).
        // Derived from this one call site rather than from a second reading of
        // the retry loop, so the two channels cannot disagree about whether a
        // save is retrying. A listener's failure is logged and swallowed: it is
        // reporting on a request that is still in flight, and must not change
        // what that request does.
        this.saveRetryListeners.forEach(listener => {
            try {
                listener();
            }
            catch (e) {
                Trace.error(e);
            }
        });
    };

    /**
     * Post, retrying a response the connection reported as transient. The
     * waits, and the point at which the retrying gives up, come from the
     * configured schedule rather than from constants here (issue #305).
     *
     * `onRetry`, where the caller supplies one, hears about each wait before it
     * is taken.
     */
    private async postWithLimitedRetry(path: string, contentType: PostContentType, accept: PostAccept, body: string, onRetry?: RetryReporter) {
        const waits = new RetryWaits(this.retrySchedule);

        while (true) {
            const response = await this.postReporting(path, contentType, accept, body);
            if (response.result === 'success') {
                this.notifyResponse();
                return response.response;
            }
            else if (response.result === 'failure') {
                throw this.reported(httpError(response));
            }
            else {
                const waitMs = waits.next();
                if (waitMs === null) {
                    // A transient result that outlived the schedule never
                    // showed that the replicator received the request, so it is
                    // not a response to report (issue #400).
                    throw httpError(response);
                }
                Trace.warn(`Retrying in ${waitMs / 1000} seconds: ${response.error}`);
                // Reported before the wait rather than after it. A report that
                // arrives once the wait has elapsed tells a consumer about a
                // delay it can no longer act on, and leaves `retryInSeconds`
                // naming a wait that is already over.
                if (onRetry) {
                    onRetry(waitMs, response.error);
                }
                await delay(waitMs);
            }
        }
    }
}
