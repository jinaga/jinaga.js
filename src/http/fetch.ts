import { Trace } from "../util/trace";
import { HttpHeaders } from "./authenticationProvider";
import { PostAccept, PostContentType, ContentTypeJson } from "./ContentType";
import { ForbiddenError, forbiddenReason, HttpError, isAuthenticationChallenge, isRetryableStatus, responseReason } from "./errors";
import { RetryOptions, RetryWaits, resolveRetrySchedule } from "./retry";
import { HttpConnection, HttpResponse } from "./web-client";

interface FetchHttpResponse {
    statusCode: number;
    statusMessage: string | undefined;
    responseType: string;
    response: any;
}

/**
 * Did the replicator answer a read request with a body that does not parse?
 *
 * A read answers from the local graph when the replicator did not answer, and
 * a request that failed on the network is reported as a synthesized 500, which
 * reads as exactly that. A successful response whose JSON is broken is an
 * answer, and a defect, so it has to reach the caller as the parse error it is.
 * A connection that drops partway through the body raises a different error,
 * and stays a network failure.
 *
 * The requests a read is made of: `POST /feeds` and `GET /feeds/:hash`, which
 * name the facts, and `POST /load`, which carries them (issue #532). A save
 * whose response does not parse keeps the synthesized status, because that
 * status is what the queue retries on.
 *
 * The error is read by name because it can come from another realm.
 */
function isMalformedReadResponse(path: string, answered: boolean, error: any): boolean {
    return answered
        && error.name === 'SyntaxError'
        && (path === '/feeds' || path.startsWith('/feeds/') || path === '/load');
}

export class FetchConnection implements HttpConnection {
    constructor(
        private url: string,
        private getHeaders: () => Promise<HttpHeaders>,
        private reauthenticate: () => Promise<boolean>,
        /**
         * The schedule the feed stream backs off on when it cannot connect
         * (issue #305). It is the same schedule `WebClient` retries a POST on,
         * so a deployment tunes both at once. Where it is unset, the stream
         * keeps the ceiling it has always had, `feedRefreshIntervalSeconds`, and
         * keeps reconnecting without a time limit.
         */
        private retry?: RetryOptions
    ) {}

    get(path: string): Promise<object> {
        return Trace.dependency('GET', path, async () => {
            let headers = await this.getHeaders();
            let response = await this.httpGet(path, headers);
            if (isAuthenticationChallenge(response.statusCode)) {
                const retry = await this.reauthenticate();
                if (retry) {
                    headers = await this.getHeaders();
                    response = await this.httpGet(path, headers);
                }
            }
            if (response.statusCode === 403) {
                // Preserve the replicator's forbidden reason from the body
                // instead of discarding it for the bare status line (W10).
                throw new ForbiddenError(forbiddenReason(response.response, response.statusMessage), response.response);
            }
            else if (response.statusCode >= 400) {
                // Surface the server's diagnostic body instead of the bare
                // status line (issue #234).
                throw new HttpError(
                    responseReason(response.response, response.statusMessage, "Unknown error"),
                    response.statusCode,
                    response.response);
            }
            else if (response.statusCode === 200) {
                if (typeof response.response === 'string') {
                    return JSON.parse(response.response);
                }
                else {
                    return <object>response.response;
                }
            }
            else {
                throw new Error(`Unexpected status code ${response.statusCode}: ${response.statusMessage}`);
            }
        });
    }

    private async httpGet(tail: string, headers: HttpHeaders): Promise<FetchHttpResponse> {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000);
        let answered = false;

        try {
            const response = await fetch(this.url + tail, {
                method: 'GET',
                headers: {
                    'Accept': ContentTypeJson,
                    ...headers
                },
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            answered = response.status < 400;
            const contentType = response.headers.get('content-type') || '';
            // An error response's body only enriches the status (issue #534).
            // Reading it the same best-effort way the stream does keeps a body
            // that cannot be read from displacing the status the replicator
            // sent, which is what everything downstream classifies on.
            const responseBody = response.status >= 400
                ? await this.readErrorBody(response)
                : (contentType.includes(ContentTypeJson) ? await response.json() : await response.text());

            return {
                statusCode: response.status,
                statusMessage: response.statusText,
                responseType: contentType,
                response: responseBody
            };
        } catch (error: any) {
            clearTimeout(timeoutId);

            if (isMalformedReadResponse(tail, answered, error)) {
                throw error;
            }
            if (error.name === 'AbortError') {
                Trace.warn('Network request timed out.');
                return {
                    statusCode: 408,
                    statusMessage: "Request Timeout",
                    responseType: '',
                    response: null
                };
            } else {
                Trace.warn('Network request failed.');
                return {
                    statusCode: 500,
                    statusMessage: "Network request failed",
                    responseType: '',
                    response: null
                };
            }
        }
    }

    getStream(path: string, onResponse: (response: object) => Promise<void>, onError: (err: Error) => void, feedRefreshIntervalSeconds: number): () => void {
        const controller = new AbortController();
        const signal = controller.signal;
        let closed = false;
        // At most one reauthentication per stream, as `get` and `post` each
        // make at most one. A second challenge after a fresh token means
        // reauthenticating did not cure it, so opening the same URL again
        // would only ask a third time.
        let reauthenticated = false;

        // Report a failure to the caller without letting a throwing handler
        // take the loop with it.
        const report = (err: Error) => {
            try {
                onError(err);
            } catch (handlerError) {
                Trace.error(handlerError);
            }
        };

        // Backoff that a disconnect can cut short. Without this the loop stays
        // parked in a timer for up to feedRefreshIntervalSeconds after the
        // caller has already let go, which delays teardown and keeps the
        // process alive on a pending timer that will only ever observe `closed`.
        let wake: (() => void) | undefined;
        const sleep = (ms: number) => new Promise<void>(resolve => {
            const timer = setTimeout(() => {
                wake = undefined;
                resolve();
            }, ms);
            wake = () => {
                clearTimeout(timer);
                wake = undefined;
                resolve();
            };
        });

        // Start a background task to read the stream.
        // This function will read one chunk and pass it to onResponse.
        // The function will then call itself to read the next chunk.
        // If an error occurs, it will retry after a delay.
        // The stream reconnects for as long as the caller holds it, so its
        // default budget is unbounded and its default ceiling is the feed
        // refresh interval. A configured schedule overrides both.
        const waits = new RetryWaits(resolveRetrySchedule(this.retry, {
            maxDelayMs: feedRefreshIntervalSeconds * 1000,
            timeoutMs: 0
        }));

        (async () => {
            while (!closed) {
                try {
                    const headers = await this.getHeaders();
                    if (closed) {
                        return;
                    }

                    const response = await fetch(this.url + path, {
                        method: 'GET',
                        headers: {
                            'Accept': 'application/x-jinaga-feed-stream',
                            ...headers
                        },
                        signal
                    });

                    if (!response.ok) {
                        // Type this the way get() types its failures (issue
                        // #234), so a caller can tell the replicator's
                        // documented 404 `feed_not_found` -- the signal that it
                        // no longer holds this feed registration -- from a
                        // server that is merely unreachable. The plain Error
                        // thrown here before carried neither status nor body,
                        // which left the two indistinguishable (issue #243).
                        const body = await this.readErrorBody(response);
                        // An authentication challenge and a refusal both have a
                        // defined end here, as they do on `get` and `post`
                        // (issue #503). Reconnecting past either one asked the
                        // replicator to repeat an answer it had already given,
                        // for as long as the caller held the stream.
                        if (isAuthenticationChallenge(response.status)) {
                            if (!reauthenticated) {
                                reauthenticated = true;
                                const retry = await this.reauthenticate();
                                if (closed) {
                                    return;
                                }
                                if (retry) {
                                    // Open again at once, with the headers the
                                    // reauthentication produced, rather than
                                    // backing off: the previous attempt failed
                                    // for a credential that has since changed.
                                    continue;
                                }
                            }
                            report(new HttpError(
                                responseReason(body, response.statusText, "Unknown error"),
                                response.status,
                                body));
                            return;
                        }
                        if (response.status === 403) {
                            // The replicator judged this reader and refused, so
                            // it will answer the same way again. Carry its
                            // reason from the body, as `get` does.
                            report(new ForbiddenError(forbiddenReason(body, response.statusText), body));
                            return;
                        }
                        throw new HttpError(
                            responseReason(body, response.statusText, "Unknown error"),
                            response.status,
                            body);
                    }

                    const reader = response.body?.getReader();
                    const decoder = new TextDecoder();
                    let buffer = '';

                    const read = async () => {
                        if (closed) {
                            return;
                        }

                        try {
                            const { done, value } = await reader?.read()!;
                            if (done) {
                                return;
                            }

                            buffer += decoder.decode(value, { stream: true });
                            const lastNewline = buffer.lastIndexOf('\n');
                            if (lastNewline >= 0) {
                                const jsonText = buffer.substring(0, lastNewline);
                                buffer = buffer.substring(lastNewline + 1);
                                const lines = jsonText.split(/\r?\n/);
                                for (const line of lines) {
                                    if (line.length > 0) {
                                        try {
                                            // As data comes in, parse non-blank lines to JSON and pass to onResponse.
                                            const json = JSON.parse(line);
                                            await onResponse(json);
                                        } catch (err) {
                                            onError(err as Error);
                                        }
                                    }
                                    // Skip blank lines.
                                }
                            }

                            // Continue reading the next chunk.
                            read();
                        } catch (err) {
                            onError(err as Error);
                        }
                    };

                    // Start reading the first chunk.
                    read();
                    break;
                } catch (err: any) {
                    if (err.name === 'AbortError') {
                        return;
                    }
                    // Report the failure before backing off (issue #243).
                    // onError used to be reachable only from the read loop
                    // above, which requires a connection that already opened,
                    // so a failure to open one was invisible outside this
                    // closure: the loop reissued the same doomed URL forever
                    // with no signal anywhere that it would never succeed.
                    report(err as Error);
                    if (closed) {
                        return;
                    }
                    const delay = waits.next();
                    if (delay === null) {
                        // A finite retry window has elapsed. The failure was
                        // already reported through onError above.
                        return;
                    }
                    await sleep(delay);
                }
            }
        })();

        return () => {
            // If the connection is closed, exit.
            closed = true;
            controller.abort();
            if (wake) {
                wake();
            }
        };
    }

    /**
     * Read a failed response's body for its diagnostic text, best effort. The
     * body only enriches the error being reported; a body that cannot be read
     * must not displace the status code that is the point of reporting it at
     * all. `get`, `post` and `getStream` all read an error body this way, so
     * each reports the status the replicator sent whatever the body holds
     * (issue #534).
     */
    private async readErrorBody(response: Response): Promise<unknown> {
        try {
            const contentType = response.headers?.get('content-type') || '';
            return contentType.includes(ContentTypeJson) ? await response.json() : await response.text();
        } catch (err) {
            Trace.warn(`Could not read the body of a failed response: ${err}`);
            return null;
        }
    }

    post(path: string, contentType: PostContentType, accept: PostAccept, body: string, timeoutSeconds: number): Promise<HttpResponse> {
        return Trace.dependency('POST', path, async () => {
            let headers = await this.getHeaders();
            let response = await this.httpPost(path, headers, contentType, accept, body, timeoutSeconds);
            if (isAuthenticationChallenge(response.statusCode)) {
                const reauthenticated = await this.reauthenticate();
                if (reauthenticated) {
                    headers = await this.getHeaders();
                    response = await this.httpPost(path, headers, contentType, accept, body, timeoutSeconds);
                }
            }
            if (response.statusCode === 403) {
                // Preserve the replicator's forbidden reason from the body
                // instead of discarding it for the bare status line (W10).
                throw new ForbiddenError(forbiddenReason(response.response, response.statusMessage), response.response);
            }
            else if (response.statusCode >= 400) {
                // Surface the server's diagnostic body instead of the bare
                // status line, and only ask for a retry when the status can
                // actually succeed on a second attempt (issue #234).
                return {
                    result: isRetryableStatus(response.statusCode) ? "retry" : "failure",
                    error: responseReason(response.response, response.statusMessage, "Unknown error"),
                    statusCode: response.statusCode,
                    body: response.response
                }
            }
            else if (response.statusCode === 201) {
                return {
                    result: "success",
                    response: {}
                };
            }
            else if (response.statusCode === 200) {
                if (typeof response.response === 'string') {
                    return {
                        result: "success",
                        response: JSON.parse(response.response)
                    };
                }
                else {
                    return {
                        result: "success",
                        response: response.response
                    };
                }
            }
            else {
                throw new Error(`Unexpected status code ${response.statusCode}: ${response.statusMessage}`);
            }
        });
    }

    private async httpPost(tail: string, headers: HttpHeaders, contentType: PostContentType, accept: PostAccept, body: string, timeoutSeconds: number): Promise<FetchHttpResponse> {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
        let answered = false;

        try {
            if (accept) {
                headers = {
                    'Accept': accept,
                    ...headers
                };
            }
            const response = await fetch(this.url + tail, {
                method: 'POST',
                headers: {
                    'Content-Type': contentType,
                    ...headers
                },
                body: body,
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            answered = response.status < 400;
            const responseContentType = response.headers.get('content-type') || '';
            // Best effort for an error body, as in `httpGet` (issue #534).
            const responseBody = response.status >= 400
                ? await this.readErrorBody(response)
                : (responseContentType.includes(ContentTypeJson) ? await response.json() : await response.text());

            return {
                statusCode: response.status,
                statusMessage: response.statusText,
                responseType: responseContentType,
                response: responseBody
            };
        } catch (error: any) {
            clearTimeout(timeoutId);

            if (isMalformedReadResponse(tail, answered, error)) {
                throw error;
            }
            if (error.name === 'AbortError') {
                Trace.warn('Network request timed out.');
                return {
                    statusCode: 408,
                    statusMessage: "Request Timeout",
                    responseType: '',
                    response: null
                };
            } else {
                Trace.warn('Network request failed.');
                return {
                    statusCode: 500,
                    statusMessage: "Network request failed",
                    responseType: '',
                    response: null
                };
            }
        }
    }

    async getAcceptedContentTypes(path: string): Promise<string[]> {
        const response = await fetch(this.url + path, { method: 'OPTIONS' });
        const contentTypeHeader = response.headers.get('accept-post');
        return contentTypeHeader ? contentTypeHeader.split(',').map(type => type.trim()) : [];
    }
}