import { FetchConnection, ForbiddenError, HttpError } from "@src";
import { waitForCondition } from "../utils/async-test-utils";

// A stand-in for the streaming Response that FetchConnection.getStream reads.
// The success shape hands back a reader that immediately reports `done`, which
// is enough to exercise the connect path without a real body.
function fakeStreamResponse(ok: boolean, status: number, statusText: string, contentType = "text/plain", body: unknown = "") {
  return {
    ok,
    status,
    statusText,
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? contentType : null) },
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) }
  };
}

describe("FetchConnection.getStream when the replicator has forgotten a feed (issue #243)", () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  function connection() {
    return new FetchConnection(
      "http://localhost",
      () => Promise.resolve({}),
      () => Promise.resolve(false)
    );
  }

  it("reports a connect failure through onError instead of swallowing it", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeStreamResponse(false, 404, "Not Found", "text/plain", "feed_not_found")
    ) as any;

    const errors: Error[] = [];
    const disconnect = connection().getStream(
      "/feeds/deadbeef?b=482.117.9",
      async () => { },
      err => { errors.push(err); },
      90);

    try {
      // The first connect attempt fails immediately; no backoff has elapsed
      // yet, so this settles as soon as the rejection propagates.
      await waitForCondition(() => errors.length > 0);
    } finally {
      disconnect();
    }

    expect(errors).toHaveLength(1);
  });

  it("preserves the status code and diagnostic body on the reported error", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeStreamResponse(false, 404, "Not Found", "text/plain", "feed_not_found")
    ) as any;

    const errors: Error[] = [];
    const disconnect = connection().getStream(
      "/feeds/deadbeef?b=482.117.9",
      async () => { },
      err => { errors.push(err); },
      90);

    try {
      await waitForCondition(() => errors.length > 0);
    } finally {
      disconnect();
    }

    // The polling GET path already does this (issue #234). Without the same
    // typing here a caller cannot tell "the server forgot this feed" from
    // "the server is unreachable", and so cannot recover from the first.
    const error = errors[0] as HttpError;
    expect(error).toBeInstanceOf(HttpError);
    expect(error.statusCode).toBe(404);
    expect(error.body).toBe("feed_not_found");
  });

  it("does not report an aborted connection as an error", async () => {
    global.fetch = jest.fn().mockImplementation(async () => {
      const abort: any = new Error("The operation was aborted.");
      abort.name = "AbortError";
      throw abort;
    }) as any;

    const errors: Error[] = [];
    const disconnect = connection().getStream(
      "/feeds/deadbeef?b=482.117.9",
      async () => { },
      err => { errors.push(err); },
      90);

    // Give the connect attempt a turn of the event loop to reject and be
    // classified, then confirm nothing was reported. There is no positive
    // event to wait for here -- the assertion is that none occurs.
    await waitForCondition(() => (global.fetch as jest.Mock).mock.calls.length > 0);
    disconnect();

    expect(errors).toHaveLength(0);
  });

  it("still reports errors raised once the stream is open", async () => {
    // A body whose reader rejects: the pre-existing read-loop path to onError,
    // which must keep working alongside the new connect-failure path.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => null },
      body: { getReader: () => ({ read: async () => { throw new Error("stream broke"); } }) }
    }) as any;

    const errors: Error[] = [];
    const disconnect = connection().getStream(
      "/feeds/deadbeef?b=482.117.9",
      async () => { },
      err => { errors.push(err); },
      90);

    try {
      await waitForCondition(() => errors.length > 0);
    } finally {
      disconnect();
    }

    expect(errors[0].message).toBe("stream broke");
  });
});

// Issue #503: a 401 and a 403 are answers the replicator will repeat for this
// reader, so the stream has an end for each, as `get` and `post` do. It used to
// back off and open the same URL again, forever by default, and it never
// reauthenticated.
describe("FetchConnection.getStream on an authentication challenge or a refusal (issue #503)", () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  /**
   * A fake `fetch` that answers from a script, one response per call, repeating
   * the last once the script runs out.
   */
  function scripted(responses: any[]) {
    const calls: string[] = [];
    const fetchMock = jest.fn().mockImplementation(async (url: string) => {
      calls.push(url);
      return responses[Math.min(calls.length - 1, responses.length - 1)];
    });
    global.fetch = fetchMock as any;
    return { calls, fetchMock };
  }

  function connection(reauthenticate: () => Promise<boolean>, headers: () => Promise<Record<string, string>> = () => Promise.resolve({})) {
    return new FetchConnection("http://localhost", headers, reauthenticate);
  }

  it("reports a 403 once and opens no further connection", async () => {
    const { calls } = scripted([fakeStreamResponse(false, 403, "Forbidden", "text/plain", "Not authorized: no rule")]);
    const reauthenticated = jest.fn().mockResolvedValue(true);

    const errors: Error[] = [];
    const disconnect = connection(reauthenticated).getStream(
      "/feeds/deadbeef?b=1", async () => { }, err => { errors.push(err); }, 90);

    try {
      await waitForCondition(() => errors.length > 0);
      // Long enough for a reconnect to have been attempted, had one been
      // scheduled: the first backoff is shorter than this.
      await new Promise(resolve => setTimeout(resolve, 1500));
    } finally {
      disconnect();
    }

    expect(errors).toHaveLength(1);
    const error = errors[0] as ForbiddenError;
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(error.statusCode).toBe(403);
    expect(error.body).toBe("Not authorized: no rule");
    expect(calls).toHaveLength(1);
    expect(reauthenticated).not.toHaveBeenCalled();
  });

  it("reauthenticates once on a 401 and delivers the reopened stream's responses", async () => {
    const line = JSON.stringify({ references: [], bookmark: "1" }) + "\n";
    const ok = {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => null },
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (sent) {
                return { done: true, value: undefined };
              }
              sent = true;
              return { done: false, value: new TextEncoder().encode(line) };
            }
          };
        }
      }
    };
    const { calls } = scripted([fakeStreamResponse(false, 401, "Unauthorized", "text/plain", "expired"), ok]);
    const reauthenticated = jest.fn().mockResolvedValue(true);
    let token = "stale";
    const headers = async () => ({ Authorization: token });
    reauthenticated.mockImplementation(async () => { token = "fresh"; return true; });

    const responses: object[] = [];
    const errors: Error[] = [];
    const disconnect = connection(reauthenticated, headers).getStream(
      "/feeds/deadbeef?b=1", async r => { responses.push(r); }, err => { errors.push(err); }, 90);

    try {
      await waitForCondition(() => responses.length > 0);
    } finally {
      disconnect();
    }

    expect(responses).toEqual([{ references: [], bookmark: "1" }]);
    expect(errors).toEqual([]);
    expect(reauthenticated).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    // The second attempt carried the headers the reauthentication produced.
    const secondHeaders = (global.fetch as jest.Mock).mock.calls[1][1].headers;
    expect(secondHeaders.Authorization).toBe("fresh");
  });

  it("reports a 401 the reauthentication did not cure, and opens no further connection", async () => {
    const { calls } = scripted([fakeStreamResponse(false, 401, "Unauthorized", "text/plain", "expired")]);
    const reauthenticated = jest.fn().mockResolvedValue(true);

    const errors: Error[] = [];
    const disconnect = connection(reauthenticated).getStream(
      "/feeds/deadbeef?b=1", async () => { }, err => { errors.push(err); }, 90);

    try {
      await waitForCondition(() => errors.length > 0);
      await new Promise(resolve => setTimeout(resolve, 1500));
    } finally {
      disconnect();
    }

    expect(errors).toHaveLength(1);
    expect((errors[0] as HttpError).statusCode).toBe(401);
    // One reauthentication, two connections, and no third.
    expect(reauthenticated).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });

  it("reports a 401 when the reauthentication declines, without opening again", async () => {
    const { calls } = scripted([fakeStreamResponse(false, 401, "Unauthorized", "text/plain", "expired")]);
    const reauthenticated = jest.fn().mockResolvedValue(false);

    const errors: Error[] = [];
    const disconnect = connection(reauthenticated).getStream(
      "/feeds/deadbeef?b=1", async () => { }, err => { errors.push(err); }, 90);

    try {
      await waitForCondition(() => errors.length > 0);
      await new Promise(resolve => setTimeout(resolve, 1500));
    } finally {
      disconnect();
    }

    expect(errors).toHaveLength(1);
    expect((errors[0] as HttpError).statusCode).toBe(401);
    expect(reauthenticated).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  // Every other status keeps the behavior it had: report and reconnect.
  it("reconnects after a 500, and after a 404", async () => {
    for (const status of [500, 404]) {
      const { calls } = scripted([fakeStreamResponse(false, status, "Error", "text/plain", "body")]);
      const reauthenticated = jest.fn().mockResolvedValue(true);

      const errors: Error[] = [];
      const disconnect = connection(reauthenticated).getStream(
        "/feeds/deadbeef?b=1", async () => { }, err => { errors.push(err); }, 90);

      try {
        // The second connection is what proves it reconnected; the first
        // backoff is under a second.
        await waitForCondition(() => calls.length > 1, 4000);
      } finally {
        disconnect();
      }

      expect((errors[0] as HttpError).statusCode).toBe(status);
      expect(reauthenticated).not.toHaveBeenCalled();
    }
  });
});
