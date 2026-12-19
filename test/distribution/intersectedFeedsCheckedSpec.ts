import {
    AuthenticationNoOp, DistributionEngine, DistributionRules, FactEnvelope, FactManager, FactReference,
    DistributionDeniedError, FeedResponse, FeedsResponse, ForbiddenError, Jinaga, MemoryStore, Network, ObservableSource, PassThroughFork,
    Specification, SpecificationOf, SpecificationParser, SyncStatusNotifier, Trace, buildFeeds, dehydrateFact
} from "@src";
import { NetworkDistribution } from "../../src/managers/NetworkManager";
import { reduceSpecification } from "../../src/specification/specification";

// jinaga-spec#93 settled that the feeds of an intersected specification must
// not be served unchecked: they hold facts no rule shares with the reader. The
// vectors `comments-beside-a-shared-feed` and `removals-beside-a-shared-feed`
// (jinaga-spec, vectors/fact-read) name those facts. `NetworkDistribution`
// used to remember the hashes of the intersected feeds it built and skip
// `canDistributeToAll` for them. Every feed it serves is now checked for the
// reader when it is requested.
//
// A reader no rule names *yet* is registered rather than refused, because some
// rule has the feed's shape and a fact naming the reader would admit it
// (issue #503). So a subscription holds its own feeds from the start, its
// pages answer nothing until a rule names the reader, and what it reads
// locally is governed by the intersected branches. Only a specification no
// rule will ever admit is refused, and that refusal ends the subscription.

type Fact = { type: string } & { [key: string]: any };

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

// The vectors' one rule: a group's documents, shared with its members that no
// unrestored removal revokes.
const share = `
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
    } => d`;
const userQuery = `
    (g: Group) {
        m: Member [
            m->group: Group = g
            !E {
                r: Removal [
                    r->member: Member = m
                    !E {
                        s: Restore [
                            s->removal: Removal = r
                        ]
                    }
                ]
            }
        ]
        u: Jinaga.User [
            u = m->user: Jinaga.User
        ]
    } => u`;
const documentsWithComments = `
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
    } => {
        comments = {
            c: Comment [
                c->doc: Document = d
            ]
        } => c
        doc = d
    }`;

const alice = { type: "Jinaga.User", publicKey: "alice" };      // 100
const mallory = { type: "Jinaga.User", publicKey: "mallory" };  // 101
const eve = { type: "Jinaga.User", publicKey: "eve" };          // 102
const groupA = { type: "Group", identifier: "A" };              // 1
const groupB = { type: "Group", identifier: "B" };              // 2
const aliceInA = { type: "Member", group: groupA, user: alice };     // 40
const malloryInB = { type: "Member", group: groupB, user: mallory }; // 41
const document = { type: "Document", group: groupA, title: "Plan" }; // 10
const comment = { type: "Comment", doc: document, text: "Nice" };    // 21
const eveInA = { type: "Member", group: groupA, user: eve };         // 45
const eveRemoved = { type: "Removal", member: eveInA };              // 46

/**
 * Records every request `NetworkDistribution` answers without refusing it, so a
 * test can read from the store the facts those feeds hold.
 */
class RecordingNetwork implements Network {
    readonly served: { start: FactReference[], specification: Specification }[] = [];
    refused = 0;

    constructor(private readonly inner: NetworkDistribution) { }

    async feeds(start: FactReference[], specification: Specification): Promise<FeedsResponse> {
        try {
            const response = await this.inner.feeds(start, specification);
            this.served.push({ start, specification });
            return response;
        }
        catch (e) {
            this.refused++;
            throw e;
        }
    }

    fetchFeed(feed: string, bookmark: string): Promise<FeedResponse> {
        return this.inner.fetchFeed(feed, bookmark);
    }

    streamFeed(feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>, onError: (err: Error) => void, feedRefreshIntervalSeconds: number): () => void {
        return this.inner.streamFeed(feed, bookmark, onResponse, onError, feedRefreshIntervalSeconds);
    }

    load(factReferences: FactReference[]): Promise<FactEnvelope[]> {
        return this.inner.load(factReferences);
    }

    intersectForSubscribe(start: FactReference[], specification: Specification) {
        return this.inner.intersectForSubscribe(start, specification);
    }
}

async function replica(reader: Fact, facts: Fact[],
    rules = DistributionRules.combine(DistributionRules.empty, parse(share), parse(userQuery))) {
    const store = new MemoryStore();
    const records = dehydrateFact(reader);
    const readerRef: FactReference = { type: "Jinaga.User", hash: records[records.length - 1].hash };
    const distribution = new NetworkDistribution(new DistributionEngine(rules, store), readerRef);
    const network = new RecordingNetwork(distribution);
    const factManager = new FactManager(
        new PassThroughFork(store), new ObservableSource(store), store, network, []);
    const j = new Jinaga(new AuthenticationNoOp(), factManager, new SyncStatusNotifier());
    for (const fact of facts) {
        await j.fact(fact);
    }
    const ref = (fact: Fact): FactReference => ({ type: fact.type, hash: j.hash(fact) });

    /** Every fact a feed the network served holds, read from the store now. */
    async function servedFacts(): Promise<string[]> {
        const hashes: string[] = [];
        for (const { start, specification } of network.served) {
            for (const feed of buildFeeds(reduceSpecification(specification))) {
                const named = specification.given.map(g => g.label.name);
                const feedStart = feed.given.map(g => start[named.indexOf(g.label.name)]);
                const rows = await store.read(feedStart, feed);
                for (const row of rows) {
                    hashes.push(...Object.values(row.tuple).map(r => r.hash));
                }
            }
        }
        return hashes;
    }

    return { j, network, distribution, store, ref, servedFacts };
}

describe("NetworkDistribution checks every feed it serves (jinaga-spec#93)", () => {
    Trace.off();

    describe("removals-beside-a-shared-feed", () => {
        const facts = [alice, mallory, eve, groupA, groupB, aliceInA, malloryInB, document, eveInA, eveRemoved];

        it("refuses the intersected feeds that hold Member 45 and Removal 46", async () => {
            for (const reader of [mallory, eve]) {
                const { distribution: network, ref, store } = await replica(reader, facts);
                const branches = await network.intersectForSubscribe([ref(groupA)], parse(share));
                // The premise: the rule is taken, the specification intersected.
                // It appends the reader as a given, and one of its feeds is
                // the lifted negative condition's, which holds Eve's
                // membership and its removal whoever asks.
                expect(branches).toHaveLength(1);
                expect(branches[0].start).toHaveLength(2);
                const intersected = reduceSpecification(branches[0].specification);
                const held: string[] = [];
                for (const feed of buildFeeds(intersected)) {
                    const named = intersected.given.map(g => g.label.name);
                    const feedStart = feed.given.map(g => branches[0].start[named.indexOf(g.label.name)]);
                    for (const row of await store.read(feedStart, feed)) {
                        held.push(...Object.values(row.tuple).map(r => r.hash));
                    }
                }
                expect(held).toEqual(expect.arrayContaining([ref(eveInA).hash, ref(eveRemoved).hash]));
                await expect(network.feeds(branches[0].start, intersected)).rejects.toThrow(ForbiddenError);
            }
        });

        it("serves none of their facts to Mallory, who subscribes to group A's documents", async () => {
            const { j, ref, servedFacts } = await replica(mallory, facts);
            const documents: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, (d: Fact) => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                await observer.processed();
            }
            finally {
                observer.stop();
            }

            expect(documents).toEqual([]);
            const served = await servedFacts();
            expect(served).not.toContain(ref(eveInA).hash);
            expect(served).not.toContain(ref(eveRemoved).hash);
        });

        it("serves none of their facts to Eve, whose membership was removed", async () => {
            const { j, ref, servedFacts } = await replica(eve, facts);
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
            }
            finally {
                observer.stop();
            }

            const served = await servedFacts();
            expect(served).not.toContain(ref(eveInA).hash);
            expect(served).not.toContain(ref(eveRemoved).hash);
        });
    });

    describe("comments-beside-a-shared-feed", () => {
        it("serves Alice neither Comment 21 nor Member 40", async () => {
            const facts = [alice, mallory, eve, groupA, groupB, aliceInA, malloryInB, document, comment];
            const { j, ref, servedFacts } = await replica(alice, facts);
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(documentsWithComments)), groupA, () => { });
            try {
                // No rule covers the comments' feed, so the subscription is
                // refused outright: no rule could name Alice and change that.
                await expect(observer.loaded()).rejects.toThrow(/Not authorized/);
            }
            finally {
                observer.stop();
            }

            const served = await servedFacts();
            expect(served).not.toContain(ref(comment).hash);
            expect(served).not.toContain(ref(aliceInA).hash);
        });
    });

    // The behavior intersection exists for: a subscription whose reader no rule
    // names yet fills in once the authorizing fact arrives. The registration is
    // accepted from the start, because a rule has the feed's shape, and what
    // the subscription reads before the fact arrives is governed by the
    // intersected branches (jinaga-spec#102, issue #503).
    describe("a subscription whose reader no rule names yet", () => {
        const facts = [alice, mallory, eve, groupA, groupB, malloryInB, document];

        it("is served its own feeds at once, and delivers the row when the membership arrives", async () => {
            const { j, network, ref } = await replica(alice, facts);
            const documents: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, (d: Fact) => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                expect(documents).toEqual([]);
                // Served for the caller's own specification, and not refused:
                // a rule has this feed's shape.
                expect(network.refused).toBe(0);
                expect(network.served).toHaveLength(1);
                expect(network.served[0].start).toEqual([ref(groupA)]);
                expect(network.served[0].specification.given.map(g => g.label.type)).toEqual(["Group"]);

                await j.fact(aliceInA);
                await observer.processed();

                expect(documents).toEqual([ref(document).hash]);
            }
            finally {
                observer.stop();
            }
        });

        it("registers the feed as reactive, with the engine's reason", async () => {
            const { j } = await replica(alice, facts);
            const { diagnostics } = await j.queryWithDiagnostics(
                new SpecificationOf<any, any>(parse(share)), groupA);

            expect(diagnostics.map(d => d.decision)).toEqual(diagnostics.map(() => "reactive"));
            expect(diagnostics.map(d => d.code)).toEqual(diagnostics.map(() => "principal-excluded"));
            expect(diagnostics.length).toBeGreaterThan(0);
            expect(diagnostics.every(d => d.reactive)).toBe(true);
        });

        it("registers once, and naming another reader does not register again", async () => {
            const { j, network } = await replica(alice, facts);
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
                expect(network.served).toHaveLength(1);

                await j.fact(eveInA);

                expect(network.refused).toBe(0);
                expect(network.served).toHaveLength(1);
            }
            finally {
                observer.stop();
            }
        });

        it("opens a row stream the same way", async () => {
            const { j, network, ref } = await replica(alice, facts);
            const stream = await j.subscribeRows(new SpecificationOf<any, any>(parse(share)), groupA);
            try {
                const changes = stream[Symbol.asyncIterator]();
                expect(stream.pending).toEqual(0);
                expect(network.served).toHaveLength(1);

                await j.fact(aliceInA);

                const first = await changes.next();
                expect(first.value.operation).toEqual("added");
                expect(j.hash(first.value.result)).toEqual(ref(document).hash);
                expect(network.served).toHaveLength(1);
            }
            finally {
                stream.stop();
            }
        });
    });

    // A reader no rule names yet is registered, so nothing about that state is
    // an error. A refusal means no rule will ever admit the specification, and
    // that is reported and ends the subscription (issue #503).
    describe("a reader no rule names yet", () => {
        it("is not reported on the error channel", async () => {
            const { j } = await replica(alice, [alice, groupA, document]);
            const errors: string[] = [];
            j.onError(message => errors.push(message));
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
            }
            finally {
                observer.stop();
            }
            expect(errors).toEqual([]);
        });

        it("is not reported when the subscription is refreshed", async () => {
            const { j, network } = await replica(alice, [alice, groupA, document]);
            const errors: string[] = [];
            j.onError(message => errors.push(message));
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
                await observer.refresh();
            }
            finally {
                observer.stop();
            }
            expect(errors).toEqual([]);
            expect(network.refused).toBe(0);
            // One `POST /feeds`: the refresh reads the registration the
            // subscription already holds.
            expect(network.served).toHaveLength(1);
        });

        // A 403 on a feed's page ends that feed's fetch as an empty page ends
        // it, with its bookmark where it was (issue #503). A reader can lose
        // access between the registration and a page, and a reactive feed is
        // registered before any rule names its reader, so neither is a failed
        // read.
        it("ends a refused feed page without failing the read", async () => {
            class PageRefusingNetwork implements Network {
                async feeds(): Promise<FeedsResponse> {
                    return { feeds: ["feed-one"] };
                }
                async fetchFeed(): Promise<FeedResponse> {
                    throw new ForbiddenError("Not authorized: the page", null);
                }
                streamFeed(feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>): () => void {
                    void onResponse([], bookmark);
                    return () => { };
                }
                async load(): Promise<FactEnvelope[]> {
                    return [];
                }
                // Two branches, so the subscription is intersected and waits.
                async intersectForSubscribe(start: FactReference[], specification: Specification) {
                    return [{ start, specification }, { start, specification }];
                }
            }
            const store = new MemoryStore();
            const j = new Jinaga(new AuthenticationNoOp(), new FactManager(
                new PassThroughFork(store), new ObservableSource(store), store, new PageRefusingNetwork(), []),
                new SyncStatusNotifier());
            await j.fact(groupA);
            const errors: string[] = [];
            j.onError(message => errors.push(message));
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
                expect(errors).toEqual([]);
                await observer.refresh();
                expect(errors).toEqual([]);
            }
            finally {
                observer.stop();
            }
            expect(errors).toEqual([]);
        });

        // Criterion 2 of issue #503: the refusal reaches the caller and the
        // error channel, and the subscription stops asking. It used to be read
        // as the answer the subscription was waiting on, so it asked again on
        // every wake-up and never settled.
        it("reports a refused POST /feeds and asks no more", async () => {
            class RefusingNetwork implements Network {
                feedsCalls = 0;
                async feeds(): Promise<FeedsResponse> {
                    this.feedsCalls++;
                    throw new ForbiddenError("Not authorized: the feeds", null);
                }
                async fetchFeed(_feed: string, bookmark: string): Promise<FeedResponse> {
                    return { references: [], bookmark };
                }
                streamFeed(feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>): () => void {
                    void onResponse([], bookmark);
                    return () => { };
                }
                async load(): Promise<FactEnvelope[]> {
                    return [];
                }
                // Two branches, so the subscription is intersected.
                async intersectForSubscribe(start: FactReference[], specification: Specification) {
                    return [{ start, specification }, { start, specification }];
                }
            }
            const network = new RefusingNetwork();
            const store = new MemoryStore();
            const j = new Jinaga(new AuthenticationNoOp(), new FactManager(
                new PassThroughFork(store), new ObservableSource(store), store, network, []),
                new SyncStatusNotifier());
            await j.fact(groupA);
            const errors: string[] = [];
            j.onError(message => errors.push(message));
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await expect(observer.loaded()).rejects.toThrow(DistributionDeniedError);
            }
            finally {
                observer.stop();
            }
            expect(network.feedsCalls).toBe(1);
            expect(errors).toHaveLength(1);
        });

        it("is still reported when no rule could ever name the reader", async () => {
            const { j } = await replica(alice, [alice, groupA, aliceInA, document, comment]);
            const errors: string[] = [];
            j.onError(message => errors.push(message));
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(documentsWithComments)), groupA, () => { });
            try {
                await expect(observer.loaded()).rejects.toThrow(/Not authorized/);
            }
            finally {
                observer.stop();
            }
            expect(errors).toHaveLength(1);
        });
    });

    // What a subscription reads before a rule names its reader is governed by
    // the intersected branches, evaluated against the local graph. These pin
    // the branches: the row appears exactly when a fact names the reader, and
    // under the correspondence of givens the covering rule fixes.
    describe("filling in once a rule names the reader", () => {
        it("delivers the row when a Restore reinstates the reader's removed membership", async () => {
            const restore = { type: "Restore", removal: eveRemoved };
            const { j, network, ref } = await replica(eve, [eve, groupA, document, eveInA, eveRemoved]);
            const documents: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, (d: Fact) => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                expect(documents).toEqual([]);
                expect(network.served).toHaveLength(1);

                await j.fact(restore);
                await observer.processed();

                expect(documents).toEqual([ref(document).hash]);
                expect(network.served).toHaveLength(1);
            }
            finally {
                observer.stop();
            }
        });

        it("delivers the row when the given arrives after the subscription, with the membership", async () => {
            const { j, network, ref } = await replica(alice, [alice]);
            const documents: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, (d: Fact) => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                expect(network.served).toHaveLength(1);

                // The group arrives in the same save as Alice's membership.
                await j.fact(aliceInA);

                await j.fact(document);
                await observer.processed();
                expect(documents).toEqual([ref(document).hash]);
            }
            finally {
                observer.stop();
            }
        });

        // The rule names its givens (a, b); the subscriber writes them the other
        // way round, so the rule's `a` is the subscriber's `y`. The branches
        // read the user query with the givens the correspondence assigns, so a
        // Delegate of the subscriber's `x` names nobody and one of its `y`
        // names the reader.
        it("follows the mapping of givens when two have the same type", async () => {
            const shareChat = `
                (a: Person, b: Person) {
                    c: Chat [
                        c->from: Person = a
                        c->to: Person = b
                    ]
                } => c`;
            const delegatesOfA = `
                (a: Person, b: Person) {
                    d: Delegate [
                        d->person: Person = a
                    ]
                    u: Jinaga.User [
                        u = d->user: Jinaga.User
                    ]
                } => u`;
            const swapped = `
                (x: Person, y: Person) {
                    c: Chat [
                        c->from: Person = y
                        c->to: Person = x
                    ]
                } => c`;
            const px = { type: "Person", name: "x" };
            const py = { type: "Person", name: "y" };
            const chat = { type: "Chat", from: py, to: px };
            const { j, network } = await replica(alice, [alice, px, py, chat],
                DistributionRules.combine(DistributionRules.empty, parse(shareChat), parse(delegatesOfA)));
            const chats: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(swapped)), px, py, (c: Fact) => {
                chats.push(j.hash(c));
            });
            try {
                await observer.loaded();
                expect(network.refused).toBe(0);
                expect(network.served).toHaveLength(1);
                expect(chats).toEqual([]);

                await j.fact({ type: "Delegate", person: px, user: alice });
                await observer.processed();
                expect(chats).toEqual([]);

                await j.fact({ type: "Delegate", person: py, user: alice });
                await observer.processed();
                expect(chats).toEqual([j.hash(chat)]);
            }
            finally {
                observer.stop();
            }
        });
    });
});
