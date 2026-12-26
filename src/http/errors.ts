/**
 * Thrown when the replicator responds with an error status (issue #234). The
 * server sends its actual diagnostic text in the *response body*, but the
 * previous `new Error(statusMessage)` threw all of that away and kept only the
 * generic HTTP reason phrase (`"Internal Server Error"`, `"Bad Request"`), so
 * no server-side error message ever reached a caller. `reason` is the extracted
 * human-readable message, `statusCode` is the HTTP status, and `body` is the
 * raw response body, so callers can surface or inspect the explanation.
 */
export class HttpError extends Error {
    constructor(
        public readonly reason: string,
        public readonly statusCode: number,
        public readonly body: unknown
    ) {
        super(reason);
        this.name = 'HttpError';
        // Restore the prototype chain so `instanceof HttpError` works after
        // TypeScript's down-level `extends Error` transpilation.
        Object.setPrototypeOf(this, HttpError.prototype);
    }
}

/**
 * Thrown on an HTTP 403 from the replicator (issue #207 W10). The replicator
 * sends the actual reason a `/read`/`/load`/`/feeds` request was forbidden in
 * the response body; this preserves it rather than discarding it for the bare
 * status line.
 */
export class ForbiddenError extends HttpError {
    constructor(reason: string, body: unknown) {
        super(reason, 403, body);
        this.name = 'ForbiddenError';
        Object.setPrototypeOf(this, ForbiddenError.prototype);
    }
}

/**
 * Derive a human-readable reason from an error response body, preferring a
 * plain-string body or a `reason`/`message` field, and falling back to the HTTP
 * status line otherwise. An object body without a `reason`/`message` field is
 * not stringified into the reason — that would yield noisy or oversized text
 * like `"{}"`; the raw body is preserved on `HttpError.body` for callers that
 * want to inspect it.
 */
export function responseReason(body: unknown, statusMessage: string | undefined, fallback: string): string {
    if (typeof body === 'string' && body.trim().length > 0) {
        return body;
    }
    if (body !== null && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        if (typeof record.reason === 'string' && record.reason.length > 0) {
            return record.reason;
        }
        if (typeof record.message === 'string' && record.message.length > 0) {
            return record.message;
        }
    }
    return statusMessage || fallback;
}

/**
 * The 403 flavor of {@link responseReason}, falling back to `'Forbidden'` when
 * the response carries neither a usable body nor a status line.
 */
export function forbiddenReason(body: unknown, fallback: string | undefined): string {
    return responseReason(body, fallback, 'Forbidden');
}

/**
 * Decide whether a POST that failed with this status is worth retrying
 * (issue #234). 5xx is transient by definition. Of the 4xx, only 408 — which
 * `FetchConnection` also synthesizes for its own timeout — and 429 ask to be
 * retried. Every other 4xx is deterministic: the same request will fail the
 * same way, so retrying only delays the failure the caller needs to act on.
 *
 * It lives here, beside the errors it classifies, so the connection that
 * decides whether to retry and the saver that decides whether a batch was
 * refused read the same rule rather than two copies of it (issue #395).
 */
export function isRetryableStatus(statusCode: number): boolean {
    return statusCode >= 500 || statusCode === 408 || statusCode === 429;
}

/**
 * The statuses that ask the caller to authenticate and try again: 401
 * Unauthorized, 407 Proxy Authentication Required, and 419, which some
 * deployments return for an expired session. A connection reattempts the
 * request once it has reauthenticated, so one of these reaching a caller means
 * reauthentication did not cure it.
 */
export function isAuthenticationChallenge(statusCode: number): boolean {
    return statusCode === 401 || statusCode === 407 || statusCode === 419;
}

/**
 * The statuses on which a feed stream stops rather than reconnecting
 * (issue #503): the replicator refused this reader (403), or it challenged
 * credentials, and `getStream` reauthenticates once before it gives up. Both
 * are answers the replicator will repeat for the same reader, so another
 * connection only asks the same question again.
 *
 * Every other status still reconnects, 404 and 5xx among them: a 404 means the
 * replicator no longer holds the registration, which re-registering can cure,
 * and a 5xx is transient by definition.
 *
 * `FetchConnection.getStream` stops on exactly these two, and `Subscriber`
 * reads this to tell a stream that has stopped from one that is still backing
 * off, rather than keeping a second copy of the list.
 */
export function isStreamTermination(statusCode: number): boolean {
    return statusCode === 403 || isAuthenticationChallenge(statusCode);
}

/**
 * Did the replicator judge these facts and refuse them, or did the request
 * never reach a replicator that could judge them (issue #395)?
 *
 * The distinction decides what a failed `POST /save` means for the rest of the
 * queue. A refusal is about *these* facts, so other facts may still be
 * accepted, and the same facts sent in smaller requests may be accepted too.
 * A connection failure is about the request, so every later request in the
 * flush would fail the same way.
 *
 * Derived from {@link isRetryableStatus} and {@link isAuthenticationChallenge}
 * rather than from a list of statuses of its own: a refusal is a response the
 * replicator will repeat, which is exactly a status that is neither worth
 * retrying nor curable by authenticating. An error that carries no status never
 * reached a replicator at all.
 */
export function isRefusal(error: unknown): boolean {
    if (!(error instanceof HttpError)) {
        return false;
    }
    const statusCode = error.statusCode;
    return statusCode >= 400
        && !isRetryableStatus(statusCode)
        && !isAuthenticationChallenge(statusCode);
}

/**
 * Thrown for a request that failed without the connection reporting a status
 * (issue #409). `HttpFailure` and `HttpRetry` both carry `statusCode` as an
 * option, because a third-party `HttpConnection` need not report one, and this
 * is what such a failure becomes.
 *
 * It carries no status because there was none. A request that came back
 * without one never came back with a response the replicator produced, which
 * is what {@link isUnanswered} reads it for. It extends `Error` rather than
 * `HttpError` for the same reason: there is no status to put on it.
 *
 * `WebClient` builds one from a `POST` that failed without a status, and an
 * application's own `HttpConnection` throws one from `get` to say the same of
 * a read (issue #533). `get` returns a bare promise rather than an
 * `HttpResponse`, so throwing this is how a connection reports that nothing
 * came back, and it is exported from the package entry point for that purpose.
 * Without it such a connection had to invent a status no server sent in order
 * for a read to fall back to the local graph.
 */
export class ConnectionError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'ConnectionError';
        // Restore the prototype chain so `instanceof ConnectionError` works
        // after TypeScript's down-level `extends Error` transpilation.
        Object.setPrototypeOf(this, ConnectionError.prototype);
    }
}

/**
 * Did this request fail without the replicator answering it (issue #409)?
 *
 * The complement of {@link isRefusal} over the errors a connection raises for
 * a request: a transient status, an authentication challenge that
 * reauthentication did not cure, or no status at all. Derived from that
 * classification rather than from a second list of statuses here, so the
 * channel that reports a response the replicator gave and the read that
 * answers from the local graph cannot disagree about which is which.
 *
 * A client cannot tell whether it is offline. What it can tell is whether the
 * replicator answered this request, and a read that it did not answer still
 * has the replica's own graph to answer from, exactly as a watch does on a
 * failed first start (issue #403).
 *
 * Two failures are deliberately outside it, because the replicator did answer
 * or the client is at fault:
 *
 * - **A malformed response.** `parseFeedsResponse` raises a `ValidationError`
 *   after the response arrived, so the replicator answered and the answer was
 *   wrong. That is a defect rather than absence.
 * - **An unexpected status.** `FetchConnection` raises a plain error for a
 *   status below 400 that is neither 200 nor 201, and an `HttpError` below 400
 *   is not a failure any replicator produces. The status guard here keeps both
 *   outside, rather than reading "not a refusal" as "not answered".
 */
export function isUnanswered(error: unknown): boolean {
    if (error instanceof ConnectionError) {
        return true;
    }
    if (!(error instanceof HttpError)) {
        return false;
    }
    return error.statusCode >= 400 && !isRefusal(error);
}
