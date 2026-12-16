import { MemoryStore, SpecificationParser, buildFeeds, dehydrateFact } from "@src";
import { equivalent } from "../../src/distribution/canonical-form";
import { Specification } from "../../src/specification/specification";
import { FactEnvelope, FactReference } from "../../src/storage";

// Where each excluding feed is cut. An excluding feed carries the facts a
// negative condition reads, so that a replica can remove what they exclude.
// It used to hold every match written before the condition. It now holds the
// match the condition is written on, the matches it needs, and the matches
// that grant access to it: those that join a given it does not reach. These
// are the feeds jinaga-spec states for the same reads (`Specification.feeds`,
// `JinagaSpec/Content.lean`), on the feed vectors named in each test.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

/** A store holding these facts and their predecessors, and a reference to each. */
async function storeOf(facts: Record<string, {}>): Promise<{ store: MemoryStore; refs: Record<string, FactReference> }> {
    const envelopes: FactEnvelope[] = [];
    const refs: Record<string, FactReference> = {};
    for (const [name, fact] of Object.entries(facts)) {
        const records = dehydrateFact(fact);
        envelopes.push(...records.map(record => ({ fact: record, signatures: [] })));
        const last = records[records.length - 1];
        refs[name] = { type: last.type, hash: last.hash };
    }
    const store = new MemoryStore();
    await store.save(envelopes);
    return { store, refs };
}

/**
 * Run every feed of the specification from the givens, and return a store
 * holding exactly what those feeds delivered, with their predecessors and the
 * givens: what a replica that subscribed to the specification ends up holding.
 */
async function replicaOf(store: MemoryStore, start: FactReference[], specification: Specification): Promise<MemoryStore> {
    const named = new Map(specification.given.map((given, index) => [given.label.name, start[index]]));
    const delivered: FactReference[] = [...start];
    for (const feed of buildFeeds(specification)) {
        const feedStart = feed.given.map(given => named.get(given.label.name)!);
        const { tuples } = await store.feed(feed, feedStart, "");
        for (const tuple of tuples) {
            delivered.push(...tuple.facts);
        }
    }
    const replica = new MemoryStore();
    await replica.save(await store.load(delivered));
    return replica;
}

async function holds(store: MemoryStore, reference: FactReference): Promise<boolean> {
    return (await store.whichExist([reference])).length > 0;
}

/** Each feed of one list is equivalent to a feed of the other, whatever the labels and the order of matches. */
function sameFeeds(left: Specification[], right: Specification[]): boolean {
    return left.length === right.length &&
        left.every(feed => right.some(other => equivalent(feed, other))) &&
        right.every(feed => left.some(other => equivalent(feed, other)));
}

describe("an excluding feed cut at the match its condition is written on", () => {
    it("does not send a document whose only membership is revoked", async () => {
        // Vector `withhold-product-revoked-membership`. The document does not
        // need the membership, but every row binds both, so the read reaches
        // the document only through a membership that is not revoked. The
        // revocation's excluding feed holds the project and the membership.
        // Cut at everything written before the membership, it held the
        // document too, and sent it.
        const specification = parse(`
            (c: Company, u: User) {
                p: Project [
                    p->company: Company = c
                ]
                d: Document [
                    d->project: Project = p
                ]
                m: Membership [
                    m->project: Project = p
                    m->user: User = u
                    !E {
                        x: Revoked [
                            x->membership: Membership = m
                        ]
                    }
                ]
            } => d`);
        const company = { type: "Company", name: "Acme" };
        const user = { type: "User", publicKey: "user-1" };
        const project = { type: "Project", company, name: "Apollo" };
        const membership = { type: "Membership", project, user };
        const { store, refs } = await storeOf({
            company, user, project, membership,
            revoked: { type: "Revoked", membership },
            document: { type: "Document", project, title: "Plan" }
        });

        // The full store's answer is pinned: the only membership is revoked.
        expect(await store.read([refs.company, refs.user], specification)).toEqual([]);

        const replica = await replicaOf(store, [refs.company, refs.user], specification);
        expect(await holds(replica, refs.revoked)).toBe(true);
        expect(await holds(replica, refs.document)).toBe(false);
        expect(await replica.read([refs.company, refs.user], specification)).toEqual([]);
    });

    it("gives the same feeds for a read written in two orders", () => {
        // Vectors `tagged-documents` and `tagged-documents-tag-first`. The
        // document and the tag each join the group, so neither grants access
        // to the other. The deletion's excluding feed holds the document
        // whichever is written first. Cut at everything written before the
        // document, it held the tag when the tag came first.
        const documentFirst = parse(`
            (g: Group) {
                d: Document [
                    d->group: Group = g
                    !E {
                        x: Deleted [
                            x->document: Document = d
                        ]
                    }
                ]
                t: Tag [
                    t->group: Group = g
                ]
            } => {
                document = d
                tag = t
            }`);
        const tagFirst = parse(`
            (g: Group) {
                t: Tag [
                    t->group: Group = g
                ]
                d: Document [
                    d->group: Group = g
                    !E {
                        x: Deleted [
                            x->document: Document = d
                        ]
                    }
                ]
            } => {
                document = d
                tag = t
            }`);

        expect(sameFeeds(buildFeeds(documentFirst), buildFeeds(tagFirst))).toBe(true);
    });

    it("keeps the grant written first when two matches each join a given the other does not", async () => {
        // Vectors `grant-pure-product-document-first` and
        // `grant-pure-product-membership-first`. Nothing joins the document
        // and the membership but the organization, and each joins a given the
        // other does not: the project, the user. The one written first is the
        // grant of the other, so the feeds depend on the order, as jinaga-spec
        // states. With no membership, the membership written first withholds
        // the document and its deletion; the document written first sends them.
        const read = (first: string, second: string) => parse(`
            (o: Organization, p: Project, u: User) {
                ${first}
                ${second}
            } => d`);
        const document = `
                d: Document [
                    d->project: Project = p
                    d->organization: Organization = o
                    !E {
                        y: Deleted [
                            y->document: Document = d
                        ]
                    }
                ]`;
        const membership = `
                m: Membership [
                    m->user: User = u
                    m->organization: Organization = o
                    !E {
                        x: Revoked [
                            x->membership: Membership = m
                        ]
                    }
                ]`;
        const organization = { type: "Organization", name: "Acme" };
        const project = { type: "Project", name: "Apollo" };
        const documentFact = { type: "Document", project, organization };
        const { store, refs } = await storeOf({
            organization, project,
            user: { type: "User", publicKey: "user-1" },
            document: documentFact,
            deleted: { type: "Deleted", document: documentFact }
        });
        const start = [refs.organization, refs.project, refs.user];

        const documentFirst = await replicaOf(store, start, read(document, membership));
        expect(await holds(documentFirst, refs.document)).toBe(true);
        expect(await holds(documentFirst, refs.deleted)).toBe(true);

        const membershipFirst = await replicaOf(store, start, read(membership, document));
        expect(await holds(membershipFirst, refs.document)).toBe(false);
        expect(await holds(membershipFirst, refs.deleted)).toBe(false);
    });
});
