import { DistributionRules, Invalid, JinagaTest, Specification, SpecificationOf, SpecificationParser } from "@src";
import { dehydrateFact } from "../../src/fact/hydrate";
import { MemoryStore } from "../../src/memory/memory-store";
import { FactEnvelope, FactReference } from "../../src/storage";

// A grant of a match is another match of its level that joins a given the
// match does not reach, and that does not need the match: it decides which
// readers may see the match. A replica's feeds carry a match's grants with
// the feed of each of its negative conditions only when each grant is written
// before what it grants, and none is written inside a positive condition of
// it beside a negative condition outside it (jinaga-spec's
// `Specification.isGrantsBefore` and `Specification.isGrantsOutside`).
// Written otherwise, the feed of the negative condition sends the match's
// facts to readers the grant does not admit, so the writing is refused where
// the author meets it: when it is parsed, queried, watched or shared.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

function refusalOf(action: () => unknown): Error | undefined {
    try {
        action();
    }
    catch (error) {
        return error as Error;
    }
    return undefined;
}

function expectMisplacedGrant(error: unknown): Error {
    expect(error).toBeInstanceOf(Invalid);
    expect((error as Error).name).toBe("MisplacedGrantError");
    return error as Error;
}

// A company's projects, their documents unless deleted, and the user's
// memberships of them unless revoked (jinaga-spec's vector
// `withhold-product-deleted-document`). The membership joins the user, which
// the document does not reach, so it is a grant of the document. Written
// after the document, the feed of the deletion is cut before it reaches the
// membership: it holds only the company, and sends the project, the document
// and its deletion to any reader.
const membershipAfterDocument = `(c: Company, u: User) {
    p: Project [
        p->company: Company = c
    ]
    d: Document [
        d->project: Project = p
        !E {
            y: Deleted [
                y->document: Document = d
            ]
        }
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
} => d`;

// The same read with the membership written first, as the refusal advises.
const membershipBeforeDocument = `(c: Company, u: User) {
    p: Project [
        p->company: Company = c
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
    d: Document [
        d->project: Project = p
        !E {
            y: Deleted [
                y->document: Document = d
            ]
        }
    ]
} => d`;

// A project's documents that the user has access to, unless the access is
// revoked, and unless deleted (jinaga-spec's vector
// `withhold-revoked-grant-on-the-match`). The access, a grant of the
// document, is written inside a positive condition of the document beside
// the deletion. The feed of the deletion and the access's own would each need
// the other, so a replica could not converge.
const accessInsideDocument = `(p: Project, u: User) {
    d: Document [
        d->project: Project = p
        E {
            a: Access [
                a->document: Document = d
                a->user: User = u
                !E {
                    q: Revoked [
                        q->access: Access = a
                    ]
                }
            ]
        }
        !E {
            x: Deleted [
                x->document: Document = d
            ]
        }
    ]
} => d`;

// The same read with the access written as a match of its own, as the
// refusal advises.
const accessAsItsOwnMatch = `(p: Project, u: User) {
    d: Document [
        d->project: Project = p
        !E {
            x: Deleted [
                x->document: Document = d
            ]
        }
    ]
    a: Access [
        a->document: Document = d
        a->user: User = u
        !E {
            q: Revoked [
                q->access: Access = a
            ]
        }
    ]
} => d`;

/** The written specification of a refused writing, built from its accepted rewrite without the parser's check. */
function membershipAfterDocumentSpecification(): Specification {
    const moved = parse(membershipBeforeDocument);
    const [p, m, d] = moved.matches;
    return { ...moved, matches: [p, d, m] };
}

function accessInsideDocumentSpecification(): Specification {
    const own = parse(accessAsItsOwnMatch);
    const [d, a] = own.matches;
    return {
        ...own,
        matches: [{
            unknown: d.unknown,
            conditions: [
                d.conditions[0],
                { type: "existential", exists: true, matches: [a] },
                d.conditions[1]
            ]
        }]
    };
}

/** A graph of plain facts, each named so the test can find its reference. */
class Graph {
    readonly store = new MemoryStore();
    private readonly envelopes: FactEnvelope[] = [];
    private readonly references = new Map<string, FactReference>();
    readonly facts = new Map<string, {}>();

    add(name: string, fact: {}): {} {
        const records = dehydrateFact(fact);
        this.envelopes.push(...records.map(record => ({ fact: record, signatures: [] })));
        const last = records[records.length - 1];
        this.references.set(name, { type: last.type, hash: last.hash });
        this.facts.set(name, fact);
        return fact;
    }

    ref(name: string): FactReference {
        return this.references.get(name)!;
    }

    async read(start: string[], specification: Specification): Promise<string[]> {
        await this.store.save(this.envelopes);
        const results = await this.store.read(start.map(name => this.ref(name)), specification);
        return results.map(r => {
            const last = dehydrateFact(r.result).pop()!;
            return [...this.references].find(([, ref]) => ref.type === last.type && ref.hash === last.hash)?.[0] ?? "?";
        }).sort();
    }
}

/** A company with two projects, a document in each, and the user's membership of the first. */
function companyGraph(options: { deleted?: boolean; revoked?: boolean }): Graph {
    const graph = new Graph();
    const c = graph.add("c", { type: "Company", name: "Acme" });
    const u = graph.add("u", { type: "User", name: "Alice" });
    const p1 = graph.add("p1", { type: "Project", company: c, name: "one" });
    const p2 = graph.add("p2", { type: "Project", company: c, name: "two" });
    const d1 = graph.add("d1", { type: "Document", project: p1, title: "plan" });
    graph.add("d2", { type: "Document", project: p2, title: "budget" });
    const m = graph.add("m", { type: "Membership", project: p1, user: u });
    if (options.deleted) graph.add("y", { type: "Deleted", document: d1 });
    if (options.revoked) graph.add("x", { type: "Revoked", membership: m });
    return graph;
}

/** A project with two documents, the user's access to the first, and another's access to the second. */
function projectGraph(options: { deleted?: boolean; revoked?: boolean }): Graph {
    const graph = new Graph();
    const p = graph.add("p", { type: "Project", name: "one" });
    const u = graph.add("u", { type: "User", name: "Alice" });
    const v = graph.add("v", { type: "User", name: "Bob" });
    const d1 = graph.add("d1", { type: "Document", project: p, title: "plan" });
    const d2 = graph.add("d2", { type: "Document", project: p, title: "budget" });
    const a = graph.add("a", { type: "Access", document: d1, user: u });
    graph.add("b", { type: "Access", document: d2, user: v });
    if (options.deleted) graph.add("x", { type: "Deleted", document: d1 });
    if (options.revoked) graph.add("q", { type: "Revoked", access: a });
    return graph;
}

const variants = [{}, { deleted: true }, { revoked: true }, { deleted: true, revoked: true }];

describe("A grant written after what it grants", () => {
    it("is refused when the specification is parsed", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(membershipAfterDocument)));
        expect(error.message).toContain("The match 'd' is granted by 'm', written after it");
        expect(error.message).toContain("joins the given 'u'");
        expect(error.message).toContain("Write 'm' before 'd'.");
    });

    it("is accepted once the grant is written before what it grants", () => {
        expect(() => parse(membershipBeforeDocument)).not.toThrow();
    });

    it("is refused by a query before anything is fetched", async () => {
        const graph = companyGraph({});
        const j = JinagaTest.create({ initialState: [...graph.facts.values()] });
        const specification = new SpecificationOf<[{}, {}], {}>(membershipAfterDocumentSpecification());
        expectMisplacedGrant(await j.query(specification, graph.facts.get("c")!, graph.facts.get("u")!).then(() => undefined, e => e));
        expectMisplacedGrant(await j.queryRows(specification, graph.facts.get("c")!, graph.facts.get("u")!).then(() => undefined, e => e));
        expectMisplacedGrant(await j.queryWithDiagnostics(specification, graph.facts.get("c")!, graph.facts.get("u")!).then(() => undefined, e => e));
    });

    it("is refused by watch and subscribe before anything is observed", async () => {
        const graph = companyGraph({});
        const j = JinagaTest.create({ initialState: [...graph.facts.values()] });
        const specification = new SpecificationOf<[{}, {}], {}>(membershipAfterDocumentSpecification());
        const given: [{}, {}] = [graph.facts.get("c")!, graph.facts.get("u")!];
        expectMisplacedGrant(refusalOf(() => j.watch(specification, ...given, () => { })));
        expectMisplacedGrant(refusalOf(() => j.subscribe(specification, ...given, () => { })));
        expectMisplacedGrant(await j.watchRows(specification, ...given).then(() => undefined, e => e));
    });

    it("reads, written before, the rows the refused writing reads", async () => {
        const after = membershipAfterDocumentSpecification();
        const before = parse(membershipBeforeDocument);
        for (const variant of variants) {
            const rows = await companyGraph(variant).read(["c", "u"], after);
            expect(await companyGraph(variant).read(["c", "u"], before)).toEqual(rows);
        }
        expect(await companyGraph({}).read(["c", "u"], before)).toEqual(["d1"]);
    });

    it("is queried, written before, for the rows the refused writing reads", async () => {
        const graph = companyGraph({});
        const j = JinagaTest.create({ initialState: [...graph.facts.values()] });
        const specification = new SpecificationOf<[{}, {}], { title: string }>(parse(membershipBeforeDocument));
        const documents = await j.query(specification, graph.facts.get("c")!, graph.facts.get("u")!);
        expect(documents.map(d => d.title)).toEqual(["plan"]);
    });
});

describe("A grant written inside a condition of what it grants", () => {
    it("is refused when the specification is parsed", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(accessInsideDocument)));
        expect(error.message).toContain("The match 'a', inside a condition of 'd', grants 'd' access");
        expect(error.message).toContain("joins the given 'u'");
        expect(error.message).toContain("Write 'a' as a match of its own, after 'd', not inside a condition.");
        expect(error.message).toContain("the read returns one result for each 'a' it matches, not one for each 'd', so 'd' is returned once for each 'a'.");
    });

    it("is accepted once the grant is written as a match of its own", () => {
        expect(() => parse(accessAsItsOwnMatch)).not.toThrow();
    });

    it("is refused by a query before anything is fetched", async () => {
        const graph = projectGraph({});
        const j = JinagaTest.create({ initialState: [...graph.facts.values()] });
        const specification = new SpecificationOf<[{}, {}], {}>(accessInsideDocumentSpecification());
        expectMisplacedGrant(await j.query(specification, graph.facts.get("p")!, graph.facts.get("u")!).then(() => undefined, e => e));
    });

    it("reads, as a match of its own, the rows the refused writing reads, one access to each document", async () => {
        const inside = accessInsideDocumentSpecification();
        const own = parse(accessAsItsOwnMatch);
        for (const variant of variants) {
            const rows = await projectGraph(variant).read(["p", "u"], inside);
            expect(await projectGraph(variant).read(["p", "u"], own)).toEqual(rows);
        }
        expect(await projectGraph({}).read(["p", "u"], own)).toEqual(["d1"]);
    });
});

describe("The refusal of a misplaced grant", () => {
    it("names the labels the author wrote, not those the feed form renames apart", () => {
        // The restoration below the deletion repeats 'z' and 'q', which the
        // form the feeds are cut from renames apart.
        const text = `(g: Group, u: User) {
            n: Note [
                n->group: Group = g
                !E { z: Archive [ z->note: Note = n ] }
                !E { q: Pin [ q->note: Note = n ] }
            ]
            d: Document [
                d->group: Group = g
                !E {
                    y: Deleted [
                        y->document: Document = d
                        !E {
                            z: Restore [ z->deleted: Deleted = y !E { w: Redelete [ w->restore: Restore = z ] } ]
                            q: Member [ q->user: User = u q->group: Group = g !E { x: Revoked [ x->member: Member = q ] } ]
                        }
                    ]
                }
            ]
        } => d`;
        const error = expectMisplacedGrant(refusalOf(() => parse(text)));
        expect(error.message).toContain("The match 'z' is granted by 'q', written after it");
        expect(error.message).toContain("joins the givens 'u' and 'g'");
        const written = ["g", "u", "n", "z", "q", "d", "y", "w", "x"];
        const named = [...error.message.matchAll(/'([^']*)'/g)].map(m => m[1]);
        expect(named.filter(label => !written.includes(label))).toEqual([]);
    });

    it("names the labels the author wrote when a condition on a given makes a gate", () => {
        const text = `(c: Company [ !E { a: Archived [ a->company: Company = c ] } ], u: User) {
            p: Project [ p->company: Company = c ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
            m: Membership [ m->project: Project = p m->user: User = u !E { x: Revoked [ x->membership: Membership = m ] } ]
        } => d`;
        const error = expectMisplacedGrant(refusalOf(() => parse(text)));
        const written = ["c", "u", "a", "p", "d", "y", "m", "x"];
        const named = [...error.message.matchAll(/'([^']*)'/g)].map(m => m[1]);
        expect(named.filter(label => !written.includes(label))).toEqual([]);
        expect(error.message).toContain("Write 'm' before 'd'.");
    });

    it("names the matches the grant needs, which move with it", () => {
        const text = `(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
            t: Team [ t->project: Project = p ]
            m: Membership [ m->team: Team = t m->user: User = u ]
        } => d`;
        const error = expectMisplacedGrant(refusalOf(() => parse(text)));
        expect(error.message).toContain("Write 'm', and the match it needs, 't', before 'd'.");
        expect(() => parse(`(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            t: Team [ t->project: Project = p ]
            m: Membership [ m->team: Team = t m->user: User = u ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
        } => d`)).not.toThrow();
    });
});

describe("The refusal of a grant at a child specification", () => {
    it("names the child's labels, not top-level labels they resemble", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(`(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            m: Membership [ m->project: Project = p m->user: User = u ]
        } => {
            docs = {
                d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
                m1: Membership [ m1->project: Project = p m1->user: User = u ]
            } => d
        }`)));
        expect(error.message).toContain("The match 'd' is granted by 'm1', written after it");
        expect(error.message).toContain("Write 'm1' before 'd'.");
    });

    it("names a child match beside a top-level match of the same type", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(`(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            d: Document [ d->project: Project = p ]
        } => {
            docs = {
                d2: Document [ d2->project: Project = p !E { y: Deleted [ y->document: Document = d2 ] } ]
                m2: Membership [ m2->project: Project = p m2->user: User = u ]
            } => d2
        }`)));
        expect(error.message).toContain("The match 'd2' is granted by 'm2', written after it");
        expect(() => parse(`(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            d: Document [ d->project: Project = p ]
        } => {
            docs = {
                m2: Membership [ m2->project: Project = p m2->user: User = u ]
                d2: Document [ d2->project: Project = p !E { y: Deleted [ y->document: Document = d2 ] } ]
            } => d2
        }`)).not.toThrow();
    });
});

describe("The refusal of a grant after a negative condition written on another match", () => {
    // The deletion reads the document, so it is checked with the document,
    // though it is written on the membership. Moving the membership before the
    // document alone would leave the deletion naming a label not yet declared.
    const written = `(c: Company, u: User) {
        p: Project [ p->company: Company = c ]
        d: Document [ d->project: Project = p ]
        m: Membership [
            m->project: Project = p
            m->user: User = u
            !E { y: Deleted [ y->document: Document = d ] }
        ]
    } => d`;

    it("says where the condition is written, and offers a rewrite that is accepted", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(written)));
        expect(error.message).toContain("The negative condition that matches 'y' is written on 'm', and is checked with 'd'.");
        expect(error.message).toContain("Write the negative condition that matches 'y' on 'd', where it is checked, and then write 'm' before 'd'.");
        expect(error.message).not.toContain("'d' has a negative condition");
        expect(() => parse(`(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            m: Membership [ m->project: Project = p m->user: User = u ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
        } => d`)).not.toThrow();
    });

    it("reads, rewritten, the rows the refused writing reads", async () => {
        const rewritten = parse(`(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            m: Membership [ m->project: Project = p m->user: User = u ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
        } => d`);
        const [p, m, d] = rewritten.matches;
        const refused: Specification = {
            ...rewritten,
            matches: [
                p,
                { ...d, conditions: [d.conditions[0]] },
                { ...m, conditions: [...m.conditions, d.conditions[1]] }
            ]
        };
        for (const variant of [{}, { deleted: true }]) {
            expect(await companyGraph(variant).read(["c", "u"], rewritten)).toEqual(await companyGraph(variant).read(["c", "u"], refused));
        }
    });
});

describe("The refusal of a grant in one of two child specifications that reuse labels", () => {
    // Two children declare 'd' and 'm1'. Only the child that writes the
    // membership after the document is refused, in either order of the
    // components, and the advice is for that child.
    const ok = `ok = {
            m1: Membership [ m1->project: Project = p m1->user: User = u ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
        } => d`;
    const bad = `bad = {
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
            m1: Membership [ m1->project: Project = p m1->user: User = u ]
        } => d`;
    const read = (children: string[]) => `(c: Company, u: User) { p: Project [ p->company: Company = c ] } => { ${children.join("\n")} }`;

    it("advises the child that is refused, whichever component is written first", () => {
        for (const children of [[ok, bad], [bad, ok]]) {
            const error = expectMisplacedGrant(refusalOf(() => parse(read(children))));
            expect(error.message).toContain("The match 'd' is granted by 'm1', written after it");
            expect(error.message).toContain("Write 'm1' before 'd'.");
            expect(error.message).not.toContain("No order");
        }
        expect(() => parse(read([ok, ok.replace("ok =", "bad =")]))).not.toThrow();
    });

    it("advises the child that writes a grant inside a condition, whichever component is written first", () => {
        const mine = `mine = { d: Document [ d->project: Project = p ] } => d`;
        const shared = `shared = { d: Document [ d->project: Project = p
            E { a: Access [ a->document: Document = d a->user: User = u !E { q: Revoked [ q->access: Access = a ] } ] }
            !E { x: Deleted [ x->document: Document = d ] } ] } => d`;
        const rewritten = `shared = { d: Document [ d->project: Project = p !E { x: Deleted [ x->document: Document = d ] } ]
            a: Access [ a->document: Document = d a->user: User = u !E { q: Revoked [ q->access: Access = a ] } ] } => d`;
        const read = (children: string[]) => `(p: Project, u: User) { } => { ${children.join("\n")} }`;
        for (const children of [[mine, shared], [shared, mine]]) {
            const error = expectMisplacedGrant(refusalOf(() => parse(read(children))));
            expect(error.message).toContain("Write 'a' as a match of its own, after 'd', not inside a condition.");
        }
        expect(() => parse(read([mine, rewritten]))).not.toThrow();
    });
});

describe("The refusal of a grant after a negative condition that reads only what is outside its level", () => {
    // The condition on the membership reads only the project, so placement
    // checks it with the first match of the child, the document.
    const written = `(c: Company, u: User) { p: Project [ p->company: Company = c ] } => {
        docs = {
            d: Document [ d->project: Project = p ]
            m: Membership [ m->project: Project = p m->user: User = u !E { y: Archived [ y->project: Project = p ] } ]
        } => d
    }`;

    it("says where the condition is written, and does not say the match it is checked with has one", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(written)));
        expect(error.message).toContain("The negative condition that matches 'y' is written on 'm', and is checked with 'd'.");
        expect(error.message).not.toContain("'d' has a negative condition");
        expect(error.message).toContain("Write 'm' before 'd'.");
        expect(() => parse(`(c: Company, u: User) { p: Project [ p->company: Company = c ] } => {
            docs = {
                m: Membership [ m->project: Project = p m->user: User = u !E { y: Archived [ y->project: Project = p ] } ]
                d: Document [ d->project: Project = p ]
            } => d
        }`)).not.toThrow();
    });
});

describe("The refusal of two grants written after what they grant", () => {
    const written = `(c: Company, u: User, v: User) {
        p: Project [ p->company: Company = c ]
        d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
        m: Membership [ m->project: Project = p m->user: User = u ]
        n: Membership [ n->project: Project = p n->user: User = v ]
    } => d`;

    it("offers an order of the matches that writes both first, which is accepted", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(written)));
        expect(error.message).toContain("Write 'd' and the matches beside it in the order 'p', 'm', 'n', 'd'.");
        expect(() => parse(`(c: Company, u: User, v: User) {
            p: Project [ p->company: Company = c ]
            m: Membership [ m->project: Project = p m->user: User = u ]
            n: Membership [ n->project: Project = p n->user: User = v ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
        } => d`)).not.toThrow();
    });
});

describe("The refusal of a grant of a condition that reads only givens", () => {
    // The ban reads only the user, so placement checks it on a match bound to
    // the given, ahead of every match the author wrote. The membership joins
    // the company, which the ban does not reach, so it grants the ban.
    const written = `(c: Company, u: User) {
        m: Membership [ m->company: Company = c E { q: Profile [ q->user: User = u q->company: Company = c ] } ]
        p: Project [ p = m->project: Project p->owner: User = u !E { b: Banned [ b->user: User = u ] } ]
    } => p`;

    it("names the condition where it is written, not the given as a match, and advises what is possible", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(written)));
        expect(error.message).toContain("The negative condition that matches 'b' is written on 'p' and reads only givens.");
        expect(error.message).not.toContain("The match 'u'");
        expect(error.message).not.toContain("'u' has a negative condition");
        expect(error.message).toContain("restate it so that it reads a match written after 'm'.");
        expect(() => parse(`(c: Company, u: User) {
            m: Membership [ m->company: Company = c E { q: Profile [ q->user: User = u q->company: Company = c ] } ]
            p: Project [ p = m->project: Project p->owner: User = u !E { b: Banned [ b->user: User = u b->project: Project = p ] } ]
        } => p`)).not.toThrow();
    });
});

describe("The refusal of a grant that no rewrite it tries resolves", () => {
    it("says what was tried, and does not advise what it found not accepted", () => {
        // The access names the team beside it in the condition, so it cannot
        // be taken out of the condition alone.
        const error = expectMisplacedGrant(refusalOf(() => parse(`(p: Project, u: User) {
            d: Document [
                d->project: Project = p
                E {
                    t: Team [ t->project: Project = p ]
                    a: Access [ a->document: Document = d a->user: User = u a->team: Team = t !E { q: Revoked [ q->access: Access = a ] } ]
                }
                !E { x: Deleted [ x->document: Document = d ] }
            ]
        } => d`)));
        expect(error.message).toContain("Writing 'a' as a match of its own after 'd' is not accepted, because the read would then not be well formed.");
        expect(error.message).toContain("Read what 'a' decides in a specification of its own.");
        expect(error.message).not.toContain("restate the read");
    });

    it("names the next grant when a rewrite resolves the refusal only with another", () => {
        const error = expectMisplacedGrant(refusalOf(() => parse(`(c: Company, u: User) { p: Project [ p->company: Company = c ] } => {
            k = {
                d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
                m: Membership [ m->project: Project = p m->user: User = u ]
            } => {
                kk = {
                    d2: Document [ d2->project: Project = p !E { y: Deleted [ y->document: Document = d2 ] } ]
                    m3: Membership [ m3->project: Project = p m3->user: User = u ]
                } => d2
            }
        }`)));
        expect(error.message).toContain("Write 'm' before 'd'.");
        expect(error.message).toContain("which a further rewrite resolves: write 'm3' before 'd2'.");
    });
});

describe("The refusal of a grant in a child specification beside a sibling that declares a gate of the same name", () => {
    // Both children declare 'g', each bound to a given with no roles, so each
    // stands for its given: 'c' in one, 'u' in the other. The membership joins
    // the user through 'g', which the document does not reach, so it grants
    // the document. Read with the sibling's 'g', it would join only the
    // company, which the document reaches, and the grant would go unseen.
    const a = `a = { g: Company [ g = c ] p: Project [ p->company: Company = g ] } => p`;
    const b = `b = {
            d: Document [ d->company: Company = c !E { y: Deleted [ y->document: Document = d ] } ]
            g: User [ g = u ]
            m: Membership [ m->user: User = g m->company: Company = c ]
        } => d`;
    const read = (children: string[]) => `(c: Company, u: User) { } => { ${children.join("\n")} }`;

    it("is refused, with the same message, whichever child is written first", () => {
        const first = expectMisplacedGrant(refusalOf(() => parse(read([a, b]))));
        const second = expectMisplacedGrant(refusalOf(() => parse(read([b, a]))));
        expect(first.message).toContain("The match 'd' is granted by 'm', written after it: 'm' joins the given 'u'");
        expect(first.message).toEqual(second.message);
    });

    it("is accepted when each child's gate of that name is bound to the same given and the grants are written first", () => {
        const other = `b = {
            g: Company [ g = c ]
            m: Membership [ m->user: User = u m->company: Company = g ]
            d: Document [ d->company: Company = g !E { y: Deleted [ y->document: Document = d ] } ]
        } => d`;
        expect(() => parse(read([a, other]))).not.toThrow();
        expect(() => parse(read([other, a]))).not.toThrow();
    });
});

describe("Writings that are not refused", () => {
    it("accepts a grant written after a match with no negative condition", () => {
        expect(() => parse(`(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            d: Document [ d->project: Project = p ]
            m: Membership [ m->project: Project = p m->user: User = u !E { x: Revoked [ x->membership: Membership = m ] } ]
        } => d`)).not.toThrow();
    });

    it("accepts a purge condition that writes a grant after what it grants, since it is never cut into feeds", () => {
        const parser = new SpecificationParser(`purge {
            (p: Project, u: User) {
                d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
                m: Membership [ m->project: Project = p m->user: User = u ]
            } => d
        }`);
        parser.skipWhitespace();
        expect(parser.parsePurgeConditions().specifications).toHaveLength(1);
        expectMisplacedGrant(refusalOf(() => parse(`(p: Project, u: User) {
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
            m: Membership [ m->project: Project = p m->user: User = u ]
        } => d`)));
    });
});

describe("A distribution rule that shares a misplaced grant", () => {
    it("is refused when its description is loaded", () => {
        expectMisplacedGrant(refusalOf(() => DistributionRules.loadFromDescription(`
            distribution {
                share ${membershipAfterDocument}
                with everyone
            }`)));
        expectMisplacedGrant(refusalOf(() => DistributionRules.loadFromDescription(`
            distribution {
                share ${accessInsideDocument}
                with everyone
            }`)));
    });

    it("is refused when it is combined from a specification", () => {
        expectMisplacedGrant(refusalOf(() => DistributionRules.empty.share(
            new SpecificationOf(membershipAfterDocumentSpecification())).withEveryone()));
    });

    it("is accepted with the grant written before what it grants, or as a match of its own", () => {
        expect(() => DistributionRules.loadFromDescription(`
            distribution {
                share ${membershipBeforeDocument}
                with everyone
                share ${accessAsItsOwnMatch}
                with everyone
            }`)).not.toThrow();
    });

    it("is not refused for its user query, which is run and never cut into feeds", () => {
        // As a read, this user query writes the membership, a grant of the
        // document, after it.
        const userQuery = `(c: Company, u: User) {
            p: Project [ p->company: Company = c ]
            d: Document [ d->project: Project = p !E { y: Deleted [ y->document: Document = d ] } ]
            m: Membership [ m->project: Project = p m->user: User = u !E { x: Revoked [ x->membership: Membership = m ] } ]
            w: User [ w = m->user: User ]
        } => w`;
        expectMisplacedGrant(refusalOf(() => parse(userQuery)));
        expect(() => DistributionRules.loadFromDescription(`
            distribution {
                share (c: Company, u: User) {
                    p: Project [ p->company: Company = c ]
                } => p
                with ${userQuery}
            }`)).not.toThrow();
    });
});
