import {
    DistributionEngine, DistributionRules, DistributionDeniedError, HttpError, JinagaTest, MemoryStore,
    SpecificationParser, Specification, Trace, buildModel, User, dehydrateFact, FactReference
} from "@src";
import { NetworkDistribution } from "../../src/managers/NetworkManager";

// Issue #503: the in-process network answers each request the way a replicator
// built on jinaga-server#354 answers it, so a `JinagaTest` run shows a developer
// what their application will receive. On main every refusal was a
// `ForbiddenError`, whatever the engine's code, and a reader no rule named yet
// could not subscribe at all.

class Group {
    static Type = "Refusal.Group" as const;
    type = Group.Type;
    constructor(public creator: User, public identifier: string) { }
}

class Member {
    static Type = "Refusal.Member" as const;
    type = Member.Type;
    constructor(public group: Group, public user: User) { }
}

class Document {
    static Type = "Refusal.Document" as const;
    type = Document.Type;
    constructor(public group: Group, public title: string) { }
}

class Comment {
    static Type = "Refusal.Comment" as const;
    type = Comment.Type;
    constructor(public document: Document, public text: string) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Group, f => f.predecessor("creator", User))
    .type(Member, f => f
        .predecessor("group", Group)
        .predecessor("user", User))
    .type(Document, f => f.predecessor("group", Group))
    .type(Comment, f => f.predecessor("document", Document))
);

const groupDocuments = model.given(Group).match((group, facts) =>
    facts.ofType(Document).join(document => document.group, group)
);

const groupComments = model.given(Group).match((group, facts) =>
    facts.ofType(Comment).join(comment => comment.document.group, group)
);

// One rule: a group's documents, shared with its members. Nothing shares the
// comments, so a specification that reads them has a feed no rule has.
const distribution = (r: DistributionRules) => r
    .share(groupDocuments)
    .with(model.given(Group).match((group, facts) =>
        facts.ofType(Member)
            .join(member => member.group, group)
            .selectMany(member => facts.ofType(User).join(user => user, member.user))
    ));

const creator = new User("creator");
const reader = new User("reader");
const group = new Group(creator, "A");
const document = new Document(group, "Plan");
const comment = new Comment(document, "Nice");

function replica(user: User | undefined) {
    return JinagaTest.create({
        model,
        user,
        initialState: [creator, reader, group, document, comment],
        distribution
    });
}

describe("the in-process network answers as a replicator does (issue #503)", () => {
    Trace.off();

    // Criterion 10. On main the registration was refused with a
    // `ForbiddenError`, so the subscription could not even be opened.
    describe("a reader no rule names yet, under a rule with the feed's shape", () => {
        it("subscribes without rejecting, and delivers the row once a membership names the reader", async () => {
            const j = replica(reader);
            const documents: string[] = [];
            const observer = j.subscribe(groupDocuments, group, d => {
                documents.push(j.hash(d));
            });
            try {
                await observer.loaded();
                expect(documents).toEqual([]);

                await j.fact(new Member(group, reader));
                await observer.processed();

                expect(documents).toEqual([j.hash(document)]);
            }
            finally {
                observer.stop();
            }
        });

        it("reports the feed as reactive to queryWithDiagnostics", async () => {
            const j = replica(reader);

            const { diagnostics } = await j.queryWithDiagnostics(groupDocuments, group);

            expect(diagnostics).toHaveLength(1);
            expect(diagnostics[0].decision).toBe("reactive");
            expect(diagnostics[0].code).toBe("principal-excluded");
            expect(diagnostics[0].reactive).toBe(true);
            // The feed hash correlates the decision with the feed it is about.
            expect(diagnostics[0].feed).toEqual(expect.any(String));
            expect(diagnostics[0].feed).not.toBe("");
        });
    });

    // Criterion 11. On main it rejected with a `ForbiddenError`, which told an
    // application nothing about distribution. A structural denial is now the
    // same error over HTTP and in process.
    describe("a specification with a feed no rule has", () => {
        it("rejects a query with a DistributionDeniedError whose reason names the specification", async () => {
            const j = replica(reader);

            const denial = await j.query(groupComments, group).then(
                () => { throw new Error("expected the query to reject"); },
                (e: unknown) => e);

            expect(denial).toBeInstanceOf(DistributionDeniedError);
            const diagnostics = (denial as DistributionDeniedError).diagnostics;
            expect(diagnostics).toHaveLength(1);
            expect(diagnostics[0].decision).toBe("denied");
            expect(diagnostics[0].reactive).toBe(false);
            // The engine names the feed it could not distribute, which carries
            // the specification's own text.
            expect(diagnostics[0].reason).toContain("Cannot distribute to");
            expect(diagnostics[0].reason).toContain(Comment.Type);
        });
    });

    // Criterion 12. On main it raised a `ForbiddenError`, where a replicator
    // answers 401 and a client reauthenticates.
    describe("with no user, a feed only a rule with a user query has", () => {
        it("raises an HttpError of status 401", async () => {
            const store = new MemoryStore();
            const network = new NetworkDistribution(
                new DistributionEngine(
                    DistributionRules.combine(DistributionRules.empty,
                        parse(`
                            (g: Refusal.Group) {
                                d: Refusal.Document [
                                    d->group: Refusal.Group = g
                                ]
                            } => d`),
                        parse(`
                            (g: Refusal.Group) {
                                m: Refusal.Member [
                                    m->group: Refusal.Group = g
                                ]
                                u: Jinaga.User [
                                    u = m->user: Jinaga.User
                                ]
                            } => u`)),
                    store),
                null);
            const records = dehydrateFact(group as any);
            const groupRef: FactReference = { type: Group.Type, hash: records[records.length - 1].hash };

            const failure = await network.feeds([groupRef], groupDocuments.specification).then(
                () => { throw new Error("expected the registration to be refused"); },
                (e: unknown) => e);

            expect(failure).toBeInstanceOf(HttpError);
            expect((failure as HttpError).statusCode).toBe(401);
            expect((failure as HttpError).message).toContain("Not authenticated");
        });
    });
});

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}
