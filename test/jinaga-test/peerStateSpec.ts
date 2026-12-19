import { AuthorizationRules, JinagaTest, MemoryStore, User, dehydrateFact } from "../../src";
import { Blog, Comment, Post, Publish, distribution, model } from "../blogModel";

const authorization = (a: AuthorizationRules) => a
    .any(User)
    .type(Blog, blog => blog.creator)
    .type(Post, post => post.author)
    .type(Publish, publish => publish.post.blog.creator)
    .type(Comment, comment => comment.author);

describe("JinagaTest peer state", () => {
    const creator = new User("creator");
    const reader = new User("reader");
    const blog = new Blog(creator, "example.com");
    const post = new Post(blog, creator, "2026-01-01");
    const published = new Publish(post, "2026-01-02");

    const myComments = model.given(Blog, User).match((blog, author) =>
        blog.successors(Post, p => p.blog)
            .exists(p => p.successors(Publish, x => x.post))
            .selectMany(p => p.successors(Comment, c => c.post).join(c => c.author, author)));
    const publishedPosts = model.given(Blog).match(b =>
        b.successors(Post, p => p.blog).exists(p => p.successors(Publish, x => x.post)));
    const blogOfPost = model.given(Post).match(p => p.blog.predecessor());

    const asReader = { model, authorization, distribution, user: reader };

    it("accepts a write under a fact only the replicator holds", async () => {
        const j = await JinagaTest.createAsync({ ...asReader, replicatorState: [published] });

        await j.fact(new Comment(post, reader, "Nice", "2026-01-03"));

        expect(await j.query(myComments, blog, reader)).toHaveLength(1);
    });

    it("still rejects a fact the reader may not create", async () => {
        const j = await JinagaTest.createAsync({ ...asReader, replicatorState: [published] });

        await expect(j.fact(new Blog(creator, "other.example.com"))).rejects.toThrow("Rejected 1 fact of type Blog");
    });

    it("treats initialState as the replicator's state", async () => {
        const j = await JinagaTest.createAsync({ ...asReader, initialState: [published] });

        expect(await j.query(publishedPosts, blog)).toHaveLength(1);
    });

    it("refuses initialState together with replicatorState", async () => {
        const config = { ...asReader, initialState: [published], replicatorState: [published] };

        expect(() => JinagaTest.create(config)).toThrow("initialState");
        await expect(JinagaTest.createAsync(config)).rejects.toThrow("initialState");
    });

    it("lets the client read from what it already holds", async () => {
        const without = await JinagaTest.createAsync({ ...asReader, replicatorState: [published] });
        const holding = await JinagaTest.createAsync({ ...asReader, replicatorState: [published], clientState: [post] });

        expect(await without.query(blogOfPost, post)).toHaveLength(0);
        expect(await holding.query(blogOfPost, post)).toHaveLength(1);
    });

    it("does not copy the client's state to the replicator", async () => {
        const j = JinagaTest.create({ ...asReader, replicatorState: [blog], clientState: [published] });

        // The client reads its own copy. The replicator has no post to deliver.
        expect(await j.query(blogOfPost, post)).toHaveLength(1);
        const other = JinagaTest.create({ ...asReader, replicatorState: [blog] });
        expect(await other.query(publishedPosts, blog)).toHaveLength(0);
    });

    it("seeds one graph with both when there is no distribution", async () => {
        const j = JinagaTest.create({ model, user: reader, replicatorState: [post], clientState: [published] });

        expect(await j.query(publishedPosts, blog)).toHaveLength(1);
    });

    it("needs createAsync to seed a supplied store", async () => {
        const config = { ...asReader, clientState: [post], store: () => new MemoryStore() };

        expect(() => JinagaTest.create(config)).toThrow("createAsync");
        const j = await JinagaTest.createAsync(config);
        expect(await j.query(blogOfPost, post)).toHaveLength(1);
    });
});
