import {
  AuthenticationNoOp,
  DistributionDeniedError,
  DistributionDiagnostic,
  FactManager,
  FetchConnection,
  ForbiddenError,
  HttpConnection,
  HttpError,
  HttpNetwork,
  HttpResponse,
  Jinaga,
  MemoryStore,
  ObservableSource,
  PassThroughFork,
  SyncStatusNotifier,
  WebClient,
} from "@src";
import { ContentTypeJson } from "../../src/http/ContentType";
import { Blog, Post, model } from "../blogModel";
import { User } from "@src";

const FEED = "feed-hash";
const heldLocally = "2026-11-16T06:00:00.000Z";

/**
 * What the stub connection does with a request, so a test scripts the shape a
 * real connection would produce rather than a typed result the client never
 * parses (issue #409). `FetchConnection` reports an unreachable replicator and
 * its own timeout as returned statuses, and a 403 by throwing, so both arms
 * are needed to reach the classification this issue reads.
 */
type Outcome =
  | { kind: "response"; response: HttpResponse }
  | { kind: "throw"; error: Error };

const feedsSuccess: Outcome = {
  kind: "response",
  response: { result: "success", response: { feeds: [FEED] } }
};

class StubConnection implements HttpConnection {
  public feedsOutcome: Outcome = feedsSuccess;
  public feedOutcome: Outcome = {
    kind: "response",
    response: { result: "success", response: { references: [], bookmark: "" } }
  };
  public feedsPosts = 0;

  get(path: string): Promise<{}> {
    if (path.startsWith("/feeds/")) {
      if (this.feedOutcome.kind === "throw") {
        return Promise.reject(this.feedOutcome.error);
      }
      const response = this.feedOutcome.response;
      if (response.result === "success") {
        return Promise.resolve(response.response);
      }
      return Promise.reject(response.statusCode === undefined
        ? new Error(response.error)
        : new HttpError(response.error, response.statusCode, response.body));
    }
    return Promise.resolve({});
  }

  getStream(
    _path: string,
    onResponse: (response: {}) => Promise<void>,
    _onError: (err: Error) => void,
    _feedRefreshIntervalSeconds: number
  ): () => void {
    Promise.resolve().then(() => onResponse({ references: [], bookmark: "" }));
    return () => {};
  }

  post(path: string, _contentType: string, _accept: string | undefined, _body: string): Promise<HttpResponse> {
    if (path === "/feeds") {
      this.feedsPosts++;
      if (this.feedsOutcome.kind === "throw") {
        return Promise.reject(this.feedsOutcome.error);
      }
      return Promise.resolve(this.feedsOutcome.response);
    }
    if (path === "/load") {
      return Promise.resolve({ result: "success", response: { facts: [] } });
    }
    return Promise.resolve({ result: "success", response: {} });
  }

  getAcceptedContentTypes(_path: string): Promise<string[]> {
    return Promise.resolve([ContentTypeJson]);
  }
}

describe("a read whose fetch the replicator did not answer (issue #409)", () => {
  const creator = new User("creator");
  const blog = new Blog(creator, "domain");

  const blogPosts = model.given(Blog).match((blog, facts) =>
    facts.ofType(Post).join(post => post.blog, blog)
  );

  let connection: StubConnection;
  let j: Jinaga;

  beforeEach(async () => {
    connection = new StubConnection();
    const webClient = new WebClient(connection, new SyncStatusNotifier(), { timeoutSeconds: 5 });
    const network = new HttpNetwork(webClient);
    const store = new MemoryStore();
    const factManager = new FactManager(
      new PassThroughFork(store),
      new ObservableSource(store),
      store,
      network,
      []
    );
    j = new Jinaga(new AuthenticationNoOp(), factManager, null);
    // A fact this replica already holds, so the local graph has an answer the
    // replicator's silence must not hide.
    await j.fact(new Post(blog, creator, heldLocally));
  });

  // Criterion 1. An unreachable replicator reports a synthesized 500, its own
  // timeout a 408, and a connection that reports no status at all a bare
  // error. None of the three is a response the replicator gave, so the local
  // graph is the only answer there is.
  it.each([
    ["a synthesized 500", <Outcome>{ kind: "response", response: { result: "retry", error: "Network error", statusCode: 500, body: undefined } }],
    ["its own timeout as a 408", <Outcome>{ kind: "response", response: { result: "retry", error: "Timeout", statusCode: 408, body: undefined } }],
    ["a failure with no status", <Outcome>{ kind: "response", response: { result: "failure", error: "Network error" } }],
  ])("serves the local graph when POST /feeds fails with %s", async (_label, outcome) => {
    connection.feedsOutcome = outcome;

    const posts = await j.query(blogPosts, blog);

    expect(posts.map(p => p.createdAt)).toEqual([heldLocally]);
  });

  it("serves the local graph to queryRows when POST /feeds fails", async () => {
    connection.feedsOutcome = {
      kind: "response",
      response: { result: "retry", error: "Network error", statusCode: 500, body: undefined }
    };

    const rows = await j.queryRows(blogPosts, blog);

    expect(rows.map(r => r.result.createdAt)).toEqual([heldLocally]);
    expect(rows.every(r => typeof r.rowHash === "string" && r.rowHash.length > 0)).toBe(true);
  });

  // Criterion 2. The registration was answered, so the feeds are known; the
  // page that follows is the request the replicator did not answer.
  it("serves the local graph when a feed fetch fails", async () => {
    connection.feedOutcome = {
      kind: "throw",
      error: new HttpError("Network error", 500, undefined)
    };

    const posts = await j.query(blogPosts, blog);

    expect(posts.map(p => p.createdAt)).toEqual([heldLocally]);
  });

  // Criterion 3. No decision arrived, so there is nothing to report.
  it("serves the local graph to queryWithDiagnostics with empty diagnostics", async () => {
    connection.feedsOutcome = {
      kind: "response",
      response: { result: "retry", error: "Network error", statusCode: 500, body: undefined }
    };
    const received: DistributionDiagnostic[] = [];
    j.onDistributionDiagnostic(d => received.push(d));

    const { results, diagnostics } = await j.queryWithDiagnostics(blogPosts, blog);

    expect(results.map(p => p.createdAt)).toEqual([heldLocally]);
    expect(diagnostics).toEqual([]);
    expect(received).toEqual([]);
  });

  // Criterion 4. A 403 is a response the replicator gave, so it still rejects.
  // `FetchConnection` raises it by throwing a `ForbiddenError`, which the
  // registration reports as the structural denial a refused registration is;
  // a connection that reports 403 as a returned failure raises the status.
  it("rejects when POST /feeds is refused with a thrown ForbiddenError", async () => {
    connection.feedsOutcome = {
      kind: "throw",
      error: new ForbiddenError("No rule covers this reader.", undefined)
    };

    await expect(j.query(blogPosts, blog)).rejects.toThrow(DistributionDeniedError);
  });

  it("rejects when POST /feeds reports 403 as a returned failure", async () => {
    connection.feedsOutcome = {
      kind: "response",
      response: { result: "failure", error: "Forbidden", statusCode: 403, body: undefined }
    };

    await expect(j.query(blogPosts, blog)).rejects.toThrow(HttpError);
  });

  // Criterion 5. An answered registration whose decision is structural is an
  // authoring error, not absence.
  it("throws DistributionDeniedError when an answered registration is structurally denied", async () => {
    connection.feedsOutcome = {
      kind: "response",
      response: {
        result: "success",
        response: {
          feeds: [FEED],
          decisions: [
            { feed: FEED, decision: "denied", code: "no-matching-rule", reason: "No rule covers this specification." }
          ]
        }
      }
    };

    await expect(j.query(blogPosts, blog)).rejects.toThrow(DistributionDeniedError);
  });

  // Criterion 6. The replicator answered; the answer was malformed. That is a
  // defect, and absence is not what it means.
  it("rejects when the feeds response fails to parse", async () => {
    connection.feedsOutcome = {
      kind: "response",
      response: { result: "success", response: { notFeeds: [] } }
    };

    await expect(j.query(blogPosts, blog)).rejects.toThrow("Expected an array 'feeds' property.");
  });

  // Criterion 7. Nothing was cached, so the next query asks again and returns
  // what the replicator sends.
  it("asks again on the next query once the replicator answers", async () => {
    connection.feedsOutcome = {
      kind: "response",
      response: { result: "retry", error: "Network error", statusCode: 500, body: undefined }
    };

    await j.query(blogPosts, blog);
    const postsAfterFailure = connection.feedsPosts;

    connection.feedsOutcome = feedsSuccess;
    const posts = await j.query(blogPosts, blog);

    expect(connection.feedsPosts).toBeGreaterThan(postsAfterFailure);
    expect(posts.map(p => p.createdAt)).toEqual([heldLocally]);
  });
});

/**
 * The same read over the connection an application uses. `FetchConnection`
 * reports a request that failed on the network as a status of its own, so what
 * it does with a body it cannot parse decides whether that body reads as an
 * answer or as silence. A stub connection cannot show that.
 */
describe("a read over FetchConnection whose response has a broken body (issue #409)", () => {
  const creator = new User("creator");
  const blog = new Blog(creator, "domain");
  const blogPosts = model.given(Blog).match((blog, facts) =>
    facts.ofType(Post).join(post => post.blog, blog)
  );

  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  const json = (body: string) => new Response(body, {
    status: 200,
    headers: { "content-type": ContentTypeJson }
  });

  async function replicaHoldingAPost(respond: (path: string) => Response): Promise<Jinaga> {
    global.fetch = jest.fn(async (url: string) => respond(new URL(url).pathname)) as any;
    const connection = new FetchConnection(
      "http://localhost", () => Promise.resolve({}), () => Promise.resolve(false));
    const webClient = new WebClient(connection, new SyncStatusNotifier(), { timeoutSeconds: 5 });
    const store = new MemoryStore();
    const factManager = new FactManager(
      new PassThroughFork(store),
      new ObservableSource(store),
      store,
      new HttpNetwork(webClient),
      []
    );
    const j = new Jinaga(new AuthenticationNoOp(), factManager, null);
    await j.fact(new Post(blog, creator, heldLocally));
    return j;
  }

  it("rejects when the registration is answered with JSON that does not parse", async () => {
    const j = await replicaHoldingAPost(() => json('{"feeds": ['));

    await expect(j.query(blogPosts, blog)).rejects.toMatchObject({ name: "SyntaxError" });
  });

  it("rejects when a feed page is answered with JSON that does not parse", async () => {
    const j = await replicaHoldingAPost(path => path === "/feeds"
      ? json(JSON.stringify({ feeds: [FEED] }))
      : json('{"references": ['));

    await expect(j.query(blogPosts, blog)).rejects.toMatchObject({ name: "SyntaxError" });
  });

  const errorJson = (status: number, statusText: string, body = "") => new Response(body, {
    status,
    statusText,
    headers: { "content-type": ContentTypeJson }
  });

  // Criterion 1 of issue #534. The replicator refused the registration and
  // labelled a body that does not parse as JSON. The refusal is the answer it
  // gave, so the local graph is not what this read means.
  it("rejects when the registration is refused with a 403 whose body does not parse", async () => {
    const j = await replicaHoldingAPost(() => errorJson(403, "Forbidden"));

    await expect(j.query(blogPosts, blog)).rejects.toThrow(DistributionDeniedError);
  });

  it("rejects when the registration fails with a 400 whose body does not parse", async () => {
    const j = await replicaHoldingAPost(() => errorJson(400, "Bad Request"));

    const error = await j.query(blogPosts, blog).catch(e => e);

    expect(error).toBeInstanceOf(HttpError);
    expect(error.statusCode).toBe(400);
  });

  // The boundary of criterion 4. Reading the status rather than synthesizing a
  // 500 makes a refused page the refusal it is, and a refused page ends that
  // feed's fetch with its bookmark unchanged rather than failing the read, as
  // `documentation/feeds.md` states. So this read still answers from the local
  // graph, before the change and after it.
  it("serves the local graph when a feed page is refused with a 403 whose body does not parse", async () => {
    const j = await replicaHoldingAPost(path => path === "/feeds"
      ? json(JSON.stringify({ feeds: [FEED] }))
      : errorJson(403, "Forbidden"));

    const posts = await j.query(blogPosts, blog);

    expect(posts.map(p => p.createdAt)).toEqual([heldLocally]);
  });

  // The connection dropped while the body was arriving, so the replicator did
  // not finish answering. That is absence, unlike a body that arrived whole
  // and does not parse.
  it("serves the local graph when the connection drops partway through the body", async () => {
    const j = await replicaHoldingAPost(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"feeds": ['));
        controller.error(new TypeError("terminated"));
      }
    }), { status: 200, headers: { "content-type": ContentTypeJson } }));

    const posts = await j.query(blogPosts, blog);

    expect(posts.map(p => p.createdAt)).toEqual([heldLocally]);
  });
});

/**
 * `POST /load` carries the facts a feed page named, so a body that does not
 * parse there raises the same question the feed requests already answered
 * (issue #532). The replicator answered, and the answer was wrong, so the read
 * must not fall back to the local graph the way it does for a request the
 * replicator never answered.
 */
describe("a /load over FetchConnection whose response has a broken body (issue #532)", () => {
  const creator = new User("creator");
  const blog = new Blog(creator, "domain");
  const blogPosts = model.given(Blog).match((blog, facts) =>
    facts.ofType(Post).join(post => post.blog, blog)
  );

  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  const json = (body: string, status: number = 200) => new Response(body, {
    status,
    headers: { "content-type": ContentTypeJson }
  });

  /**
   * A fact the feed page names and the replica does not hold, so the read goes
   * on to `POST /load` for it. A page naming only facts the replica already
   * holds never reaches that request.
   *
   * Each request gets a response of its own, because a body can be read once.
   */
  const unheldPost = { type: Post.Type, hash: "unheld-post-hash" };
  const feedPage = () => json(JSON.stringify({ references: [unheldPost], bookmark: "1" }));
  const feedsAnswer = () => json(JSON.stringify({ feeds: [FEED] }));

  /** Every request path the connection issued, in order. */
  function record(respond: (path: string) => Response): string[] {
    const paths: string[] = [];
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (init?.method !== "OPTIONS") {
        paths.push(path);
      }
      return respond(path);
    }) as any;
    return paths;
  }

  function connect(retrySchedule?: { initialDelayMs: number, maxDelayMs: number, timeoutMs: number }): WebClient {
    const connection = new FetchConnection(
      "http://localhost", () => Promise.resolve({}), () => Promise.resolve(false));
    return new WebClient(connection, new SyncStatusNotifier(),
      { timeoutSeconds: 5, retry: retrySchedule });
  }

  async function replicaHoldingAPost(): Promise<Jinaga> {
    const webClient = connect();
    const store = new MemoryStore();
    const factManager = new FactManager(
      new PassThroughFork(store),
      new ObservableSource(store),
      store,
      new HttpNetwork(webClient),
      []
    );
    const j = new Jinaga(new AuthenticationNoOp(), factManager, null);
    await j.fact(new Post(blog, creator, heldLocally));
    return j;
  }

  // Criterion 1. The replicator answered the load, and the answer was wrong.
  // Today the read reports that as silence and hands back the single local row,
  // which reads to an application as a complete answer.
  it("rejects when a /load is answered with JSON that does not parse", async () => {
    record(path => path === "/feeds" ? feedsAnswer()
      : path === "/load" ? json('{"facts": [')
      : feedPage());
    const j = await replicaHoldingAPost();

    await expect(j.query(blogPosts, blog)).rejects.toMatchObject({ name: "SyntaxError" });
  });

  // Criterion 2. A broken body is not transient, so repeating the request only
  // asks the replicator to repeat the defect.
  it("makes one request and rejects when loadWithRetry is answered with JSON that does not parse", async () => {
    const paths = record(() => json('{"facts": ['));
    const webClient = connect({ initialDelayMs: 1, maxDelayMs: 1, timeoutMs: 3 });

    await expect(webClient.loadWithRetry({ references: [unheldPost] }))
      .rejects.toMatchObject({ name: "SyntaxError" });

    expect(paths.filter(p => p === "/load")).toEqual(["/load"]);
  });

  // Criterion 3. The connection dropped while the body was arriving, so the
  // replicator did not finish answering. That is absence, and the local graph
  // is still the only answer there is.
  it("serves the local graph when the connection drops partway through the /load body", async () => {
    const dropped = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"facts": ['));
        controller.error(new TypeError("terminated"));
      }
    }), { status: 200, headers: { "content-type": ContentTypeJson } });
    const paths = record(path => path === "/feeds" ? feedsAnswer()
      : path === "/load" ? dropped()
      : feedPage());
    const j = await replicaHoldingAPost();

    const posts = await j.query(blogPosts, blog);

    expect(paths).toContain("/load");
    expect(posts.map(p => p.createdAt)).toEqual([heldLocally]);
  });

  // Criterion 4. A 5xx is transient whatever its body says, so the retry
  // schedule still runs. The replicator never answered the request, so a body
  // that does not parse carries no answer either.
  it.each([
    ["a body that parses", '{"reason": "upstream failed"}'],
    ["a body that does not parse", '{"facts": ['],
  ])("retries a /load answered with a 5xx carrying %s", async (_label, body) => {
    const paths = record(() => json(body, 503));
    const webClient = connect({ initialDelayMs: 1, maxDelayMs: 1, timeoutMs: 3 });

    await expect(webClient.loadWithRetry({ references: [unheldPost] })).rejects.toThrow(HttpError);

    expect(paths.filter(p => p === "/load").length).toBeGreaterThan(1);
  });

  // Criterion 5. A save whose response does not parse keeps the synthesized
  // 500, because that status is what the queue retries on.
  it("reports the synthesized 500 when a /save is answered with JSON that does not parse", async () => {
    record(() => json('{"facts": ['));
    const webClient = connect();

    await expect(webClient.save([])).rejects.toMatchObject({
      name: "HttpError",
      statusCode: 500
    });
  });
});
