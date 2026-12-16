import {
    AuthenticationNoOp, DistributionEngine, DistributionRules, FactEnvelope, FactManager, FactReference,
    FeedResponse, FeedsResponse, ForbiddenError, Jinaga, MemoryStore, Network, ObservableSource, PassThroughFork,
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
// reader when it is requested, and a refused subscription asks again when a
// covering rule's user query gains the reader (jinaga-spec#102).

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

    // The behavior intersection exists for: a subscription refused now fills in
    // once the authorizing fact arrives. What restores it is a wake-up on the
    // covering rule's user query, which asks again for the caller's own
    // specification (jinaga-spec#102).
    describe("a subscription refused until a rule names the reader", () => {
        const facts = [alice, mallory, eve, groupA, groupB, malloryInB, document];

        it("is served its own feeds once the reader's membership arrives, and not before", async () => {
            const { j, network, ref } = await replica(alice, facts);
            const documents: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, (d: Fact) => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                expect(documents).toEqual([]);
                expect(network.served).toEqual([]);
                expect(network.refused).toBe(1);

                await j.fact(aliceInA);
                await observer.processed();

                expect(documents).toEqual([ref(document).hash]);
                // Asked again, and served, for the caller's own specification.
                expect(network.served).toHaveLength(1);
                expect(network.served[0].start).toEqual([ref(groupA)]);
                expect(network.served[0].specification.given.map(g => g.label.type)).toEqual(["Group"]);
            }
            finally {
                observer.stop();
            }
        });

        it("asks again when the reader is named, even with no row to deliver", async () => {
            const { j, network } = await replica(alice, [alice, mallory, groupA, groupB, malloryInB]);
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
                expect(network.served).toEqual([]);

                // The user query gains Alice. No document exists, so the local
                // branches gain nothing; the wake-up comes from the user
                // query, whose listener the save awaits.
                await j.fact(aliceInA);

                expect(network.served).toHaveLength(1);
            }
            finally {
                observer.stop();
            }
        });

        it("does not ask again when the user query names another reader", async () => {
            const { j, network } = await replica(alice, facts);
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
                expect(network.refused).toBe(1);

                await j.fact(eveInA);

                expect(network.refused).toBe(1);
                expect(network.served).toEqual([]);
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
                expect(network.served).toEqual([]);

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

    // A refusal while a subscription waits is the answer it is waiting on.
    // Reporting it as a failed load would tell the application that a
    // subscription working as designed had failed.
    describe("a refusal while waiting", () => {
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
            // The refresh asked, and was refused.
            expect(network.refused).toBe(2);
            expect(network.served).toEqual([]);
        });

        // Only the refusal of `POST /feeds` is the answer a waiting
        // subscription waits on. A 403 from a feed's page comes after the
        // replicator accepted the feeds, and is an error like any other.
        it("does not hide a refused feed page behind the wait", async () => {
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
                await expect(observer.refresh()).rejects.toThrow(/the page/);
            }
            finally {
                observer.stop();
            }
            expect(errors).toHaveLength(1);
        });

        it("reports a refused POST /feeds once the subscription was accepted", async () => {
            // The first request accepts. A refused page drops the cached
            // feeds, so the next refresh asks POST /feeds again, which now
            // refuses: the reader lost access, which must not pass for waiting.
            class LaterRefusingNetwork implements Network {
                feedsCalls = 0;
                async feeds(): Promise<FeedsResponse> {
                    this.feedsCalls++;
                    if (this.feedsCalls > 1) {
                        throw new ForbiddenError("Not authorized: the feeds", null);
                    }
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
                async intersectForSubscribe(start: FactReference[], specification: Specification) {
                    return [{ start, specification }, { start, specification }];
                }
            }
            const network = new LaterRefusingNetwork();
            const store = new MemoryStore();
            const j = new Jinaga(new AuthenticationNoOp(), new FactManager(
                new PassThroughFork(store), new ObservableSource(store), store, network, []),
                new SyncStatusNotifier());
            await j.fact(groupA);
            const errors: string[] = [];
            j.onError(message => errors.push(message));
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, () => { });
            try {
                await observer.loaded();
                await expect(observer.refresh()).rejects.toThrow(/the page/);
                await expect(observer.refresh()).rejects.toThrow(/the feeds/);
            }
            finally {
                observer.stop();
            }
            expect(network.feedsCalls).toBe(2);
            expect(errors).toHaveLength(2);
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

    describe("waking", () => {
        it("asks again when a Restore reinstates the reader's removed membership", async () => {
            const restore = { type: "Restore", removal: eveRemoved };
            const { j, network, ref } = await replica(eve, [eve, groupA, document, eveInA, eveRemoved]);
            const documents: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, (d: Fact) => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                expect(network.served).toEqual([]);

                await j.fact(restore);
                await observer.processed();

                expect(documents).toEqual([ref(document).hash]);
                expect(network.served).toHaveLength(1);
            }
            finally {
                observer.stop();
            }
        });

        it("asks again when the given arrives after the subscription, with the membership", async () => {
            const { j, network, ref } = await replica(alice, [alice]);
            const documents: string[] = [];
            const observer = j.subscribe(new SpecificationOf<any, any>(parse(share)), groupA, (d: Fact) => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                expect(network.served).toEqual([]);

                // The group arrives in the same save as Alice's membership.
                await j.fact(aliceInA);
                expect(network.served).toHaveLength(1);

                await j.fact(document);
                await observer.processed();
                expect(documents).toEqual([ref(document).hash]);
            }
            finally {
                observer.stop();
            }
        });

        // The rule names its givens (a, b); the subscriber writes them the other
        // way round, so the rule's `a` is the subscriber's `y`. The wake-up
        // reads the user query with the givens the correspondence assigns.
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
                expect(network.refused).toBe(1);

                await j.fact({ type: "Delegate", person: px, user: alice });
                await observer.processed();
                expect(network.refused).toBe(1);
                expect(network.served).toEqual([]);
                expect(chats).toEqual([]);

                await j.fact({ type: "Delegate", person: py, user: alice });
                await observer.processed();
                expect(network.served).toHaveLength(1);
                expect(chats).toEqual([j.hash(chat)]);
            }
            finally {
                observer.stop();
            }
        });
    });
});
