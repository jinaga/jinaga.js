import { DistributionDeniedError, DistributionDiagnostic, DistributionRules, JinagaTest, Trace, User, buildModel } from "@src";
import { Blog, Comment, Post, Publish, distribution, model } from "../blogModel";

// Issue #230. `JinagaTest` used to build its `DistributionEngine` over the very
// store `initialState` was written into, so a test client read the facts its
// distribution rules withhold. A reader no rule named, and a caller with no
// user at all, each read the seeded post out of their own graph.
//
// The harness is two peers. With distribution rules set the seeded facts belong
// to the replicator, and the test client holds only the facts it saves and the
// facts an authorized feed delivers, so these tests say what a deployed client
// receives rather than what one store happens to hold.
describe("JinagaTest answers from the replicator's graph (issue #230)", () => {
    Trace.off();

    const creator = new User("creator");
    const reader = new User("reader");
    const commenter = new User("commenter");
    const blog = new Blog(creator, "domain");
    const post = new Post(blog, creator, new Date());
    const comment = new Comment(post, commenter, "text", new Date());

    const allPosts = model.given(Blog).match((blog, facts) =>
        facts.ofType(Post)
            .join(post => post.blog, blog)
    );

    const publishedPosts = model.given(Blog).match((blog, facts) =>
        facts.ofType(Post)
            .join(post => post.blog, blog)
            .exists(post => facts.ofType(Publish)
                .join(publish => publish.post, post)
            )
    );

    // A `notExists` no rule imposes. The creator's rule shares every post of
    // the blog, so this feed asks for a shape that rule does not have.
    const unpublishedPosts = model.given(Blog).match((blog, facts) =>
        facts.ofType(Post)
            .join(post => post.blog, blog)
            .notExists(post => facts.ofType(Publish)
                .join(publish => publish.post, post)
            )
    );

    // Given a `Post` rather than a `Blog`: no rule has a feed that starts here.
    const commentsOfPost = model.given(Post).match((post, facts) =>
        facts.ofType(Comment)
            .join(comment => comment.post, post)
    );

    function replica(user: User | undefined, seeded: {}[] = []) {
        return JinagaTest.create({
            model,
            user,
            initialState: [creator, reader, commenter, blog, post, comment, ...seeded],
            distribution
        });
    }

    // Criterion 1.
    it("gives an anonymous reader nothing, and reports not-authenticated", async () => {
        const j = replica(undefined);

        const { results, diagnostics } = await j.queryWithDiagnostics(allPosts, blog);

        expect(results).toEqual([]);
        expect(diagnostics.map(d => d.code)).toEqual(["not-authenticated"]);
    });

    // Criterion 2.
    it("gives a reader no rule names nothing, and reports principal-excluded", async () => {
        const j = replica(reader);

        const { results, diagnostics } = await j.queryWithDiagnostics(allPosts, blog);

        expect(results).toEqual([]);
        expect(diagnostics.map(d => d.code)).toEqual(["principal-excluded"]);
    });

    // Criterion 3. The post is in the replicator's graph alone, so a result
    // here is one the feed delivered and the client then saved.
    it("delivers the seeded post to the creator through the feed", async () => {
        const j = replica(creator);

        const results = await j.query(allPosts, blog);

        expect(results.map(p => j.hash(p))).toEqual([j.hash(post)]);
    });

    // Criterion 4. A refusal raised in process carries the engine's own code,
    // so an application is told which of the two structural denials applied.
    it("rejects a specification narrowed past its rule as spec-more-restrictive-than-rule", async () => {
        const j = replica(creator);

        const denial = await j.query(unpublishedPosts, blog).then(
            () => { throw new Error("expected the query to reject"); },
            (e: unknown) => e);

        expect(denial).toBeInstanceOf(DistributionDeniedError);
        expect((denial as DistributionDeniedError).diagnostics.map(d => d.code))
            .toEqual(["spec-more-restrictive-than-rule"]);
    });

    // Criterion 4, second code.
    it("rejects a specification no rule covers as no-matching-rule", async () => {
        const j = replica(creator);

        const denial = await j.query(commentsOfPost, post).then(
            () => { throw new Error("expected the query to reject"); },
            (e: unknown) => e);

        expect(denial).toBeInstanceOf(DistributionDeniedError);
        expect((denial as DistributionDeniedError).diagnostics.map(d => d.code))
            .toEqual(["no-matching-rule"]);
    });

    // Criterion 5. The published-posts rule is shared with everyone, so the
    // feed delivers to a client with no user at all.
    it("delivers a published post to an anonymous reader", async () => {
        const j = replica(undefined, [new Publish(post, new Date())]);

        const results = await j.query(publishedPosts, blog);

        expect(results.map(p => j.hash(p))).toEqual([j.hash(post)]);
    });

    // Criterion 7.
    it("reports a watch's feed decision through diagnostics() and onDiagnostic", async () => {
        const j = replica(reader);
        const received: DistributionDiagnostic[] = [];
        const observer = j.watch(allPosts, blog, () => { });
        observer.onDiagnostic(d => received.push(d));
        try {
            await observer.loaded();

            // The feed's own registration decision comes first. The second
            // is the settled diagnostic a watch raises once its flush shows
            // that no write of this client's can authorize the feed, which is
            // not a decision of the registration.
            const decision = observer.diagnostics()[0];
            expect(decision.decision).toBe("reactive");
            expect(decision.code).toBe("principal-excluded");
            expect(decision.reactive).toBe(true);
            expect(decision.feed).toEqual(expect.any(String));
            expect(decision.feed).not.toBe("");
            expect(received).toContainEqual(decision);
        }
        finally {
            observer.stop();
        }
    });
});

// Criterion 6. A reader a rule does not name yet needs a fact that names them,
// and only a membership-shaped rule has one: in the blog model every rule's
// user query answers with a given or with the blog's creator, neither of which
// a saved fact can change.
describe("JinagaTest delivers a seeded row once a fact names the reader (issue #230)", () => {
    Trace.off();

    class Group {
        static Type = "Decisions.Group" as const;
        type = Group.Type;
        constructor(public creator: User, public identifier: string) { }
    }

    class Member {
        static Type = "Decisions.Member" as const;
        type = Member.Type;
        constructor(public group: Group, public user: User) { }
    }

    class Document {
        static Type = "Decisions.Document" as const;
        type = Document.Type;
        constructor(public group: Group, public title: string) { }
    }

    const groupModel = buildModel(b => b
        .type(User)
        .type(Group, f => f.predecessor("creator", User))
        .type(Member, f => f
            .predecessor("group", Group)
            .predecessor("user", User))
        .type(Document, f => f.predecessor("group", Group))
    );

    const groupDocuments = groupModel.given(Group).match((group, facts) =>
        facts.ofType(Document).join(document => document.group, group)
    );

    const groupDistribution = (r: DistributionRules) => r
        .share(groupDocuments)
        .with(groupModel.given(Group).match((group, facts) =>
            facts.ofType(Member)
                .join(member => member.group, group)
                .selectMany(member => facts.ofType(User).join(user => user, member.user))
        ));

    const owner = new User("owner");
    const latecomer = new User("latecomer");
    const group = new Group(owner, "A");
    const seeded = new Document(group, "Plan");

    it("delivers nothing while no rule names the reader, and the seeded row once one does", async () => {
        const j = JinagaTest.create({
            model: groupModel,
            user: latecomer,
            initialState: [owner, latecomer, group, seeded],
            distribution: groupDistribution
        });
        const received: string[] = [];
        const observer = j.subscribe(groupDocuments, group, d => {
            received.push(j.hash(d));
        });
        try {
            await observer.loaded();
            expect(received).toEqual([]);

            await j.fact(new Member(group, latecomer));
            await observer.processed();

            // The document was never the client's. The feed carried it once
            // the membership admitted this reader.
            expect(received).toEqual([j.hash(seeded)]);
        }
        finally {
            observer.stop();
        }
    });
});
