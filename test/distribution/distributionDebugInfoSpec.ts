import { JinagaTest, Trace, User } from "@src";
import { Blog, Comment, Post, distribution, model } from "../blogModel";

// The engine's debug text reaches a developer on the feed's decision, which is
// where a read that is registered and answered `reactive` reports its verdict
// (issue #503). It used to arrive on the error a refused registration threw.
describe("distribution debug information", () => {
  Trace.off();

  const creator = new User("creator");
  const reader = new User("reader");
  const blog = new Blog(creator, "domain");
  const post = new Post(blog, creator, new Date());

  it("should provide detailed failure information in test mode", async () => {
    const specification = model.given(Blog).match((blog, facts) =>
      facts.ofType(Post)
        .join(post => post.blog, blog)
    );

    const j = JinagaTest.create({
      model,
      user: reader,
      initialState: [
        creator,
        reader,
        blog,
        post
      ],
      distribution
    });

    const { diagnostics } = await j.queryWithDiagnostics(specification, blog);
    expect(diagnostics).toHaveLength(1);
    const reason = diagnostics[0].reason;
    expect(reason).toContain("The user does not match");

    // Check for enhanced debug information that should be present in test mode
    expect(reason).toContain("Expected hashes:");
    expect(reason).toContain("User hash:");

    // Verify the user fact contains the reader's hash
    expect(reason).toContain(j.hash(reader));
  });

  it("should include matching set information when available", async () => {
    const specification = model.given(Blog).match((blog, facts) =>
      facts.ofType(Comment)
        .join(comment => comment.post.blog, blog)
    );

    const comment = new Comment(post, reader, "test comment", new Date());

    const j = JinagaTest.create({
      model,
      user: reader,
      initialState: [
        creator,
        reader,
        blog,
        post,
        comment
      ],
      distribution
    });

    const { diagnostics } = await j.queryWithDiagnostics(specification, blog);
    expect(diagnostics).toHaveLength(1);
    const reason = diagnostics[0].reason;
    expect(reason).toContain("The user does not match");

    // Verify that detailed debug information is present
    expect(reason).toContain("Expected hashes:");
    expect(reason).toContain("User hash:");

    // Verify the user fact contains the reader's information
    expect(reason).toContain(j.hash(reader));
  });
});