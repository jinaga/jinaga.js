import {
    AuthenticationNoOp, DistributionDeniedError, FactEnvelope, FactManager, FactReference, FeedResponse,
    FeedsResponse, ForbiddenError, HttpError, Jinaga, MemoryStore, Network, ObservableSource, PassThroughFork,
    Specification, SyncStatusNotifier, Trace, User
} from "@src";
import { DistributionIntersectionBranch } from "../../src/distribution/distribution-engine";
import { Blog, Post, model } from "../blogModel";

// Issue #503: what a client does with a replicator's refusals. A replicator
// built on jinaga-server#354 answers `POST /feeds` 401 or 403 where it used to
// answer 200, and answers a stream and a page the same way. These drive each of
// those answers from a script and read what the client does with it.

/** One answer in a script: a value to return, or an error to raise. */
type Answer<T> = { value: T } | { error: Error };

function answer<T>(script: Answer<T>): Promise<T> {
    return 'error' in script ? Promise.reject(script.error) : Promise.resolve(script.value);
}

class ScriptedNetwork implements Network {
    feedsCalls = 0;
    pageCalls = 0;
    streamCalls = 0;

    constructor(
        private readonly script: {
            feeds: Answer<FeedsResponse>,
            page?: Answer<FeedResponse>,
            /** Raised through the stream's `onError`, as a connection reports it. */
            streamError?: Error
        }
    ) { }

    feeds(_start: FactReference[], _specification: Specification): Promise<FeedsResponse> {
        this.feedsCalls++;
        return answer(this.script.feeds);
    }

    fetchFeed(_feed: string, bookmark: string): Promise<FeedResponse> {
        this.pageCalls++;
        return answer(this.script.page ?? { value: { references: [], bookmark } });
    }

    streamFeed(_feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>, onError: (err: Error) => void): () => void {
        this.streamCalls++;
        if (this.script.streamError) {
            onError(this.script.streamError);
        }
        else {
            void onResponse([], bookmark);
        }
        return () => { };
    }

    load(_factReferences: FactReference[]): Promise<FactEnvelope[]> {
        return Promise.resolve([]);
    }

    intersectForSubscribe(start: FactReference[], specification: Specification): Promise<DistributionIntersectionBranch[]> {
        return Promise.resolve([{ start, specification }]);
    }
}

const creator = new User("creator");
const blog = new Blog(creator, "domain");
const blogPosts = model.given(Blog).match((blog, facts) =>
    facts.ofType(Post).join(post => post.blog, blog)
);

/**
 * A replica over the scripted network, with the blog and one post already in
 * its local graph, so a read that reaches the store has a row to return.
 */
async function replica(network: ScriptedNetwork) {
    const store = new MemoryStore();
    const factManager = new FactManager(
        new PassThroughFork(store), new ObservableSource(store), store, network, []);
    const j = new Jinaga(new AuthenticationNoOp(), factManager, new SyncStatusNotifier());
    const errors: any[] = [];
    j.onError(error => errors.push(error));
    await j.fact(creator);
    await j.fact(blog);
    const post = await j.fact(new Post(blog, creator, new Date()));
    return { j, errors, post };
}

describe("a replicator's refusals (issue #503)", () => {
    Trace.off();

    describe("a refused registration", () => {
        // Criterion 1. On main the 403 reached `query` as a `ForbiddenError`,
        // which said nothing about distribution.
        it("rejects a query with a DistributionDeniedError carrying the reason", async () => {
            const network = new ScriptedNetwork({
                feeds: { error: new ForbiddenError("Not authorized: no rule covers this specification", null) }
            });
            const { j, errors } = await replica(network);

            const denial = await j.query(blogPosts, blog).then(
                () => { throw new Error("expected the query to reject"); },
                (e: unknown) => e);

            expect(denial).toBeInstanceOf(DistributionDeniedError);
            const diagnostics = (denial as DistributionDeniedError).diagnostics;
            expect(diagnostics).toHaveLength(1);
            expect(diagnostics[0].decision).toBe("denied");
            expect(diagnostics[0].code).toBe("no-matching-rule");
            expect(diagnostics[0].reactive).toBe(false);
            expect(diagnostics[0].reason).toContain("no rule covers this specification");
            // The load-error channel carries it too.
            expect(errors).toHaveLength(1);
        });

        it("reports the diagnostic on the instance hook", async () => {
            const network = new ScriptedNetwork({
                feeds: { error: new ForbiddenError("Not authorized: no rule", null) }
            });
            const { j } = await replica(network);
            const seen: string[] = [];
            j.onDistributionDiagnostic(d => seen.push(`${d.decision}:${d.code}`));

            await expect(j.query(blogPosts, blog)).rejects.toThrow(DistributionDeniedError);

            expect(seen).toEqual(["denied:no-matching-rule"]);
        });

        // A replicator that names the narrower structural code is believed.
        it("carries a structural code the response states", async () => {
            const network = new ScriptedNetwork({
                feeds: {
                    error: new ForbiddenError("Not authorized: narrowed past the rule",
                        { code: "spec-more-restrictive-than-rule", reason: "narrowed past the rule" })
                }
            });
            const { j } = await replica(network);

            const denial = await j.query(blogPosts, blog).catch((e: unknown) => e);

            expect((denial as DistributionDeniedError).diagnostics[0].code)
                .toBe("spec-more-restrictive-than-rule");
        });

        // Criterion 2. On main a waiting subscription read the refusal as the
        // answer it was waiting on, asked again on every wake-up, and never
        // settled.
        it("rejects a subscription's load and asks no more", async () => {
            const network = new ScriptedNetwork({
                feeds: { error: new ForbiddenError("Not authorized: no rule", null) }
            });
            const { j, errors } = await replica(network);

            const observer = j.subscribe(blogPosts, blog, () => { });
            try {
                await expect(observer.loaded()).rejects.toThrow(DistributionDeniedError);
            }
            finally {
                observer.stop();
            }

            expect(network.feedsCalls).toBe(1);
            expect(errors).toHaveLength(1);
            expect(errors[0]).toBeInstanceOf(DistributionDeniedError);
        });
    });

    describe("a registration answered 401", () => {
        const challenged = () => new ScriptedNetwork({
            feeds: { error: new HttpError("Not authenticated", 401, "login required") }
        });

        // Criterion 3. On main both rejected.
        it("lets a query resolve with the rows the local store holds", async () => {
            const network = challenged();
            const { j, post } = await replica(network);

            const results = await j.query(blogPosts, blog);

            expect(results.map(p => j.hash(p))).toEqual([j.hash(post)]);
        });

        it("reports not-authenticated to queryWithDiagnostics", async () => {
            const network = challenged();
            const { j, post } = await replica(network);

            const { results, diagnostics } = await j.queryWithDiagnostics(blogPosts, blog);

            expect(results.map(p => j.hash(p))).toEqual([j.hash(post)]);
            expect(diagnostics).toHaveLength(1);
            expect(diagnostics[0].code).toBe("not-authenticated");
            expect(diagnostics[0].decision).toBe("denied");
            expect(diagnostics[0].reactive).toBe(false);
        });

        it("rejects a subscription's load with the 401, so an application can ask for a login", async () => {
            const network = challenged();
            const { j } = await replica(network);

            const observer = j.subscribe(blogPosts, blog, () => { });
            try {
                const failure = await observer.loaded().then(
                    () => { throw new Error("expected the load to reject"); },
                    (e: unknown) => e);
                expect(failure).toBeInstanceOf(HttpError);
                expect((failure as HttpError).statusCode).toBe(401);
            }
            finally {
                observer.stop();
            }
        });
    });

    // Criterion 8. On main the subscriber only logged the error, so the load
    // never settled.
    describe("a stream answered 403 before any answer arrives", () => {
        it("rejects the subscription's load with the refusal", async () => {
            const network = new ScriptedNetwork({
                feeds: { value: { feeds: ["feed-one"], decisions: [] } },
                streamError: new ForbiddenError("Not authorized: the stream", "the stream")
            });
            const { j, errors } = await replica(network);

            const observer = j.subscribe(blogPosts, blog, () => { });
            try {
                const failure = await observer.loaded().then(
                    () => { throw new Error("expected the load to reject"); },
                    (e: unknown) => e);
                expect(failure).toBeInstanceOf(ForbiddenError);
                expect((failure as ForbiddenError).body).toBe("the stream");
            }
            finally {
                observer.stop();
            }

            expect(errors).toHaveLength(1);
        });
    });

    // Criterion 9. On main the refused page rejected the whole fetch, so a
    // reader who lost access between the registration and a page, and a reader
    // no rule names yet, both saw `query` throw.
    describe("a page answered 403 on a reactive feed", () => {
        it("lets a query resolve with the rows the local store holds", async () => {
            const network = new ScriptedNetwork({
                feeds: {
                    value: {
                        feeds: ["feed-one"],
                        decisions: [{
                            feed: "feed-one",
                            decision: "reactive",
                            code: "principal-excluded",
                            reason: "No rule names this user yet."
                        }]
                    }
                },
                page: { error: new ForbiddenError("Not authorized: the page", null) }
            });
            const { j, errors, post } = await replica(network);

            const { results, diagnostics } = await j.queryWithDiagnostics(blogPosts, blog);

            expect(results.map(p => j.hash(p))).toEqual([j.hash(post)]);
            expect(diagnostics.map(d => d.code)).toEqual(["principal-excluded"]);
            expect(diagnostics[0].reactive).toBe(true);
            expect(network.pageCalls).toBe(1);
            expect(errors).toEqual([]);
        });

        it("leaves the feed's bookmark where it was", async () => {
            const network = new ScriptedNetwork({
                feeds: { value: { feeds: ["feed-one"], decisions: [] } },
                page: { error: new ForbiddenError("Not authorized: the page", null) }
            });
            const store = new MemoryStore();
            const factManager = new FactManager(
                new PassThroughFork(store), new ObservableSource(store), store, network, []);
            const j = new Jinaga(new AuthenticationNoOp(), factManager, new SyncStatusNotifier());
            await j.fact(creator);
            await j.fact(blog);
            await store.saveBookmark("feed-one", "482.117.9");

            await j.query(blogPosts, blog);

            expect(await store.loadBookmark("feed-one")).toBe("482.117.9");
        });
    });
});
