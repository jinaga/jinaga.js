import {
    DistributionRules, FactEnvelope, FactReference, MemoryStore, Trace, User, buildModel, dehydrateFact
} from "@src";
import { DistributionEngine } from "../../src/distribution/distribution-engine";
import { NetworkDistribution } from "../../src/managers/NetworkManager";

// Issue #230. A bookmark into an in-process feed is a position in that feed's
// history, not a count of the tuples it selects today.
//
// The two are not the same, because a feed's current tuples are not an
// append-only sequence. `buildFeeds` leaves the negative condition on the
// ordinary feed, so a fact that witnesses it withdraws a tuple from what that
// feed selects. Counting today's tuples would hand the freed position to the
// next tuple to arrive, and a reader already past that position would never
// see it.
describe("an in-process feed's bookmark is a position in its history (issue #230)", () => {
    Trace.off();

    class Blog {
        static Type = "History.Blog" as const;
        type = Blog.Type;
        constructor(public creator: User, public domain: string) { }
    }

    class Post {
        static Type = "History.Post" as const;
        type = Post.Type;
        constructor(public blog: Blog, public title: string) { }
    }

    class Publish {
        static Type = "History.Publish" as const;
        type = Publish.Type;
        constructor(public post: Post, public at: string) { }
    }

    const model = buildModel(b => b
        .type(User)
        .type(Blog, f => f.predecessor("creator", User))
        .type(Post, f => f.predecessor("blog", Blog))
        .type(Publish, f => f.predecessor("post", Post))
    );

    const unpublishedPosts = model.given(Blog).match((blog, facts) =>
        facts.ofType(Post)
            .join(post => post.blog, blog)
            .notExists(post => facts.ofType(Publish)
                .join(publish => publish.post, post)
            )
    );

    const distribution = (r: DistributionRules) => r
        .share(unpublishedPosts)
        .withEveryone();

    const creator = new User("creator");
    const blog = new Blog(creator, "domain");
    const first = new Post(blog, "first");
    const second = new Post(blog, "second");
    const third = new Post(blog, "third");

    function envelopesOf(fact: {}): FactEnvelope[] {
        return dehydrateFact(fact).map(record => ({ fact: record, signatures: [] }));
    }

    function referenceOf(fact: {}): FactReference {
        const records = dehydrateFact(fact);
        const last = records[records.length - 1];
        return { type: last.type, hash: last.hash };
    }

    it("delivers a tuple that arrives after a witness withdrew an earlier one", async () => {
        const store = new MemoryStore();
        await store.save([
            ...envelopesOf(creator),
            ...envelopesOf(blog),
            ...envelopesOf(first),
            ...envelopesOf(second)
        ]);
        const network = new NetworkDistribution(
            new DistributionEngine(distribution(new DistributionRules([])), store, true),
            null,
            store);

        // The ordinary feed is the one that carries the negative condition.
        // The excluding feed selects the `Publish` facts, and holds none yet.
        const { feeds } = await network.feeds([referenceOf(blog)], unpublishedPosts.specification);
        const ordinary: string[] = [];
        for (const feed of feeds) {
            const page = await network.fetchFeed(feed, "");
            if (page.references.some(r => r.type === Post.Type)) {
                ordinary.push(feed);
            }
        }
        expect(ordinary).toHaveLength(1);
        const feed = ordinary[0];

        // Both posts have been read, so the reader stands at the end.
        const atEnd = await network.fetchFeed(feed, "2");
        expect(atEnd.references).toEqual([]);

        // Publishing the second post withdraws its tuple: the feed now selects
        // one tuple where it selected two.
        await network.receive(envelopesOf(new Publish(second, "2026-12-19T05:00:00Z")));

        // A third post arrives. A count of today's tuples would put it at
        // position 1, which this reader has already read past.
        await network.receive(envelopesOf(third));

        const page = await network.fetchFeed(feed, "2");

        expect(page.references.map(r => r.hash)).toContain(referenceOf(third).hash);
        expect(page.bookmark).toBe("3");
    });
});
