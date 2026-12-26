import { FeedCache, ReferencesByName, Specification, SpecificationParser } from "@src";

describe("FeedCache", () => {
    it("should not report a name inherited from Object.prototype as a registered feed", () => {
        const cache = new FeedCache();
        const hashes = cache.addFeeds([specification(childOfRoot)], rootStart);

        expect(hashes).toHaveLength(1);
        expect(cache.getFeed("constructor")).toBeUndefined();
        expect(cache.getFeed("toString")).toBeUndefined();
        expect(cache.getFeed("__proto__")).toBeUndefined();
        expect(cache.getFeed("hasOwnProperty")).toBeUndefined();
    });

    it("should not report an unregistered hash as a registered feed", () => {
        const cache = new FeedCache();
        const [hash] = cache.addFeeds([specification(childOfRoot)], rootStart);

        expect(cache.getFeed(hash)).toBeDefined();
        expect(cache.getFeed(`${hash}x`)).toBeUndefined();
        expect(cache.getFeed("")).toBeUndefined();
    });

    it("should find the feeds of every call", () => {
        const cache = new FeedCache();
        const first = cache.addFeeds([specification(childOfRoot)], rootStart);
        const second = cache.addFeeds([specification(grandchildOfRoot)], rootStart);

        expect(first).toHaveLength(1);
        expect(second).toHaveLength(1);
        expect(second).not.toEqual(first);
        for (const hash of [...first, ...second]) {
            expect(cache.getFeed(hash)).toBeDefined();
        }
    });

    it("should return a repeated feed's hash once", () => {
        const cache = new FeedCache();
        const feed = specification(childOfRoot);
        const hashes = cache.addFeeds([feed, feed], rootStart);

        expect(hashes).toHaveLength(1);
        expect(cache.getFeed(hashes[0])).toBeDefined();
    });

    it("should return the hashes of a call in order", () => {
        const cache = new FeedCache();
        const childHash = cache.addFeeds([specification(childOfRoot)], rootStart);
        const grandchildHash = cache.addFeeds([specification(grandchildOfRoot)], rootStart);

        const together = new FeedCache().addFeeds([
            specification(grandchildOfRoot),
            specification(childOfRoot)
        ], rootStart);

        expect(together).toEqual([...grandchildHash, ...childHash]);
    });

    it("should return the feed and start registered last for a hash", () => {
        const cache = new FeedCache();
        // A skeleton carries no label for an unknown, so two specifications
        // that differ only in what the unknown is called share a hash while
        // their feeds stay distinguishable.
        const firstFeed = specification(childOfRoot);
        const secondFeed = specification(renamedChildOfRoot);
        const secondStart: ReferencesByName = { ...rootStart };
        const [firstHash] = cache.addFeeds([firstFeed], rootStart);
        const [secondHash] = cache.addFeeds([secondFeed], secondStart);

        expect(secondHash).toEqual(firstHash);
        expect(cache.getFeed(firstHash)?.feed).toEqual(secondFeed);
        expect(cache.getFeed(firstHash)?.feed).not.toEqual(firstFeed);
        expect(cache.getFeed(firstHash)?.namedStart).toBe(secondStart);
    });
});

const childOfRoot = `
    (root: Root) {
        child: Child [
            child->root:Root = root
        ]
    }`;

const renamedChildOfRoot = `
    (root: Root) {
        kid: Child [
            kid->root:Root = root
        ]
    }`;

const grandchildOfRoot = `
    (root: Root) {
        child: Child [
            child->root:Root = root
        ]
        grandchild: Grandchild [
            grandchild->child:Child = child
        ]
    }`;

const rootStart: ReferencesByName = {
    root: { type: "Root", hash: "cXVlcnk=" }
};

function specification(input: string): Specification {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}
