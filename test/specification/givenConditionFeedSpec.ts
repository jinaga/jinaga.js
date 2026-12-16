import { DistributionIntersectionBranch } from "../../src/distribution/distribution-engine";
import { dehydrateFact } from "../../src/fact/hydrate";
import { PassThroughFork } from "../../src/fork/pass-through-fork";
import { FeedResponse, FeedsResponse } from "../../src/http/messages";
import { FactManager } from "../../src/managers/factManager";
import { Network } from "../../src/managers/NetworkManager";
import { MemoryStore } from "../../src/memory/memory-store";
import { ObservableSource } from "../../src/observable/observable";
import { buildFeeds } from "../../src/specification/feed-builder";
import { Specification } from "../../src/specification/specification";
import { SpecificationParser } from "../../src/specification/specification-parser";
import { FactEnvelope, FactReference } from "../../src/storage";

// jinaga/jinaga.js#449: `buildFeeds` dropped the conditions on a specification's
// givens, so no feed carried the facts that decide them. A replica that synced
// through the feeds read a closed gate as open, and was sent the items behind
// it. The feeds are now cut from the placed form (jinaga-spec's
// `Specification.placeGivens`): a condition on a given is reduced onto a gate
// match bound to that given, and every condition is placed on the match that
// binds what it reads.
//
// The specifications are jinaga-spec's vectors at the pinned commit
// (`conformance/jinaga-spec.ref`): the gate vectors `given-condition`,
// `given-condition-positive` and `given-condition-nested`, and the feed vector
// `withhold-frozen-group`. The graphs are written here.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

const closedGroupItems = parse(`
    (g: Group [
        !E {
            d: Close [
                d->group: Group = g
            ]
        }
    ]) {
        a: Item [
            a->group: Group = g
        ]
    } => a`);

const closedGroupItemsPositive = parse(`
    (g: Group [
        E {
            d: Close [
                d->group: Group = g
            ]
        }
    ]) {
        a: Item [
            a->group: Group = g
        ]
    } => a`);

const closedNotReopenedGroupItems = parse(`
    (g: Group [
        E {
            d: Close [
                d->group: Group = g
                !E {
                    o: Reopen [
                        o->close: Close = d
                    ]
                }
            ]
        }
    ]) {
        a: Item [
            a->group: Group = g
        ]
    } => a`);

const frozenGroupDocuments = parse(`
    (g: Group) {
        a: Folder [
            a->group: Group = g
            !E {
                z: Frozen [
                    z->group: Group = g
                ]
            }
        ]
        d: Document [
            d->group: Group = g
            !E {
                x: Removed [
                    x->document: Document = d
                ]
            }
        ]
    } => d`);

/** A graph of plain facts, each named so the test can find its reference. */
class Graph {
    readonly store = new MemoryStore();
    private readonly envelopes: FactEnvelope[] = [];
    private readonly references = new Map<string, FactReference>();

    add(name: string, fact: {}): FactReference {
        const records = dehydrateFact(fact);
        this.envelopes.push(...records.map(record => ({ fact: record, signatures: [] })));
        const last = records[records.length - 1];
        const reference = { type: last.type, hash: last.hash };
        this.references.set(name, reference);
        return reference;
    }

    ref(name: string): FactReference {
        return this.references.get(name)!;
    }

    nameOf(reference: FactReference): string | undefined {
        for (const [name, r] of this.references) {
            if (r.type === reference.type && r.hash === reference.hash) {
                return name;
            }
        }
        return undefined;
    }

    async saved(): Promise<Graph> {
        await this.store.save(this.envelopes);
        return this;
    }
}

/** The facts the specification's feeds deliver from the graph, as the replicator serves them. */
async function delivered(graph: Graph, start: FactReference[], specification: Specification): Promise<FactReference[]> {
    const facts: FactReference[] = [];
    for (const feed of buildFeeds(specification)) {
        const givens = feed.given.map(g => start[specification.given.findIndex(s => s.label.name === g.label.name)]);
        const { tuples } = await graph.store.feed(feed, givens, "");
        for (const tuple of tuples) {
            facts.push(...tuple.facts);
        }
    }
    return facts;
}

/** What a replica holding only what the feeds deliver, with predecessors, reads. */
async function readReplica(graph: Graph, start: FactReference[], specification: Specification): Promise<string[]> {
    const replica = new MemoryStore();
    await replica.save(await graph.store.load([...start, ...await delivered(graph, start, specification)]));
    return names(graph, await replica.read(start, specification));
}

async function readWhole(graph: Graph, start: FactReference[], specification: Specification): Promise<string[]> {
    return names(graph, await graph.store.read(start, specification));
}

function names(graph: Graph, results: { result: any }[]): string[] {
    return results.map(r => graph.nameOf(dehydrateFact(r.result).pop()!) ?? "?").sort();
}

async function deliveredNames(graph: Graph, start: FactReference[], specification: Specification): Promise<string[]> {
    return [...new Set((await delivered(graph, start, specification)).map(r => graph.nameOf(r) ?? "?"))].sort();
}

function group(closed: boolean) {
    const graph = new Graph();
    const g = { type: "Group", identifier: "g" };
    graph.add("group", g);
    graph.add("item", { type: "Item", group: g, identifier: "i" });
    if (closed) {
        graph.add("close", { type: "Close", group: g });
    }
    return graph.saved();
}

describe("feeds of a specification with a condition on a given", () => {
    it("carry the facts the condition reads", () => {
        // The gate's excluding feed walks from the group to its closures.
        const feeds = buildFeeds(closedGroupItems);
        expect(feeds.some(feed => feed.matches.some(match => match.unknown.type === "Close"))).toBe(true);
    });

    it("give a replica a closed group's closure", async () => {
        const graph = await group(true);
        const start = [graph.ref("group")];

        expect(await readWhole(graph, start, closedGroupItems)).toEqual([]);
        expect(await readReplica(graph, start, closedGroupItems)).toEqual([]);
    });

    it("send no item of a closed group", async () => {
        // The item is a detail of a group the read excludes, so the feeds
        // withhold it: only the group and its closure are sent.
        const graph = await group(true);

        expect(await deliveredNames(graph, [graph.ref("group")], closedGroupItems)).toEqual(["close", "group"]);
    });

    it("still send the items of an open group", async () => {
        const graph = await group(false);
        const start = [graph.ref("group")];

        expect(await readWhole(graph, start, closedGroupItems)).toEqual(["item"]);
        expect(await readReplica(graph, start, closedGroupItems)).toEqual(["item"]);
    });

    it("give a replica the closure a positive condition requires", async () => {
        const graph = await group(true);
        const start = [graph.ref("group")];

        expect(await readWhole(graph, start, closedGroupItemsPositive)).toEqual(["item"]);
        expect(await readReplica(graph, start, closedGroupItemsPositive)).toEqual(["item"]);
    });

    it("give a replica the closure and the reopening of a nested condition", async () => {
        const graph = new Graph();
        const g = { type: "Group", identifier: "g" };
        graph.add("group", g);
        graph.add("item", { type: "Item", group: g, identifier: "i" });
        const firstClose = { type: "Close", group: g, sequence: 1 };
        graph.add("first close", firstClose);
        graph.add("reopen", { type: "Reopen", close: firstClose });
        graph.add("second close", { type: "Close", group: g, sequence: 2 });
        await graph.saved();
        const start = [graph.ref("group")];

        expect(await readWhole(graph, start, closedNotReopenedGroupItems)).toEqual(["item"]);
        expect(await readReplica(graph, start, closedNotReopenedGroupItems)).toEqual(["item"]);
    });
});

describe("feeds of a condition that reads only a given", () => {
    it("send no folder of a frozen group", async () => {
        // The freeze names only the group. Written on the folder, its
        // excluding feed carried the folder too; placed onto a gate bound to
        // the group, it carries only the freeze, and the frozen group's folder
        // is withheld.
        const graph = new Graph();
        const g = { type: "Group", identifier: "g" };
        graph.add("group", g);
        graph.add("folder", { type: "Folder", group: g, identifier: "f" });
        graph.add("frozen", { type: "Frozen", group: g });
        const document = { type: "Document", group: g, identifier: "d" };
        graph.add("document", document);
        graph.add("removed", { type: "Removed", document });
        await graph.saved();
        const start = [graph.ref("group")];

        expect(await readWhole(graph, start, frozenGroupDocuments)).toEqual([]);
        expect(await readReplica(graph, start, frozenGroupDocuments)).toEqual([]);
        expect(await deliveredNames(graph, start, frozenGroupDocuments)).toEqual(["frozen", "group"]);
    });
});

/**
 * A replicator that serves each feed `buildFeeds` makes of a specification
 * from an upstream store. A bookmark counts the tuples already sent, so a
 * fetch after the upstream store gains facts returns only the new ones.
 */
class FeedsNetwork implements Network {
    private readonly feedsById = new Map<string, { feed: Specification; start: FactReference[] }>();

    constructor(private readonly upstream: MemoryStore) { }

    feeds(start: FactReference[], specification: Specification): Promise<FeedsResponse> {
        const ids = buildFeeds(specification).map(feed => {
            const id = `feed-${this.feedsById.size}`;
            const givens = feed.given.map(g => start[specification.given.findIndex(s => s.label.name === g.label.name)]);
            this.feedsById.set(id, { feed, start: givens });
            return id;
        });
        return Promise.resolve({ feeds: ids });
    }

    async fetchFeed(id: string, bookmark: string): Promise<FeedResponse> {
        const { feed, start } = this.feedsById.get(id)!;
        const { tuples } = await this.upstream.feed(feed, start, "");
        const sent = bookmark === "" ? 0 : Number(bookmark);
        return {
            references: tuples.slice(sent).flatMap(tuple => tuple.facts),
            bookmark: String(tuples.length)
        };
    }

    streamFeed(feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>): () => void {
        void onResponse([], bookmark);
        return () => { };
    }

    load(references: FactReference[]): Promise<FactEnvelope[]> {
        return this.upstream.load(references);
    }

    intersectForSubscribe(start: FactReference[], specification: Specification): Promise<DistributionIntersectionBranch[]> {
        return Promise.resolve([{ start, specification }]);
    }
}

describe("a replica that syncs a condition on a given through its feeds", () => {
    it("removes the items of a group once its closure arrives", async () => {
        const upstream = new Graph();
        const g = { type: "Group", identifier: "g" };
        upstream.add("group", g);
        upstream.add("item", { type: "Item", group: g, identifier: "i" });
        await upstream.saved();

        const replica = new MemoryStore();
        await replica.save(await upstream.store.load([upstream.ref("group")]));
        const network = new FeedsNetwork(upstream.store);
        const factManager = new FactManager(new PassThroughFork(replica), new ObservableSource(replica), replica, network, []);

        const items = new Set<string>();
        const observer = factManager.startObserver<{ identifier: string }>([upstream.ref("group")], closedGroupItems, item => {
            items.add(item.identifier);
            return () => { items.delete(item.identifier); };
        }, false);
        try {
            await observer.loaded();
            expect([...items]).toEqual(["i"]);

            // Another replica closes the group. Only the gate's feed carries
            // the closure; the item's feed has nothing new.
            const close = dehydrateFact({ type: "Close", group: g });
            await upstream.store.save(close.map(fact => ({ fact, signatures: [] })));

            await observer.refresh();
            await observer.processed();

            expect([...items]).toEqual([]);
        }
        finally {
            observer.stop();
        }
    });
});
