import { SpecificationParser, buildFeeds, describeSpecification, invertSpecification } from "@src";
import { Specification } from "../../src/specification/specification";
import * as cases from "../vectors/feed-cases";

// The specifications these tests pass to `buildFeeds` are written once, in
// `test/vectors/feed-cases.ts`, so that `npm run vectors` emits the feeds of
// the same inputs these assertions describe (#387).

describe("feed generator", () => {
    it("should produce no feeds for an identity specification", () => {
        const feeds = getFeeds(cases.identity);

        const expectedFeeds: string[] = [ ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should produce a single feed for a simple specification", () => {
        const feeds = getFeeds(cases.simpleSuccessor);

        const expectedFeeds: string[] = [
            `(root: Root) {
                child: Child [
                    child->root: Root = root
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should produce a single feed for projection of identity", () => {
        const feeds = getFeeds(cases.projectionOfIdentity);

        const expectedFeeds: string[] = [
            `(root: Root) {
                child: Child [
                    child->root: Root = root
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should produce two feeds for a projection with two properties", () => {
        const feeds = getFeeds(cases.projectionWithTwoProperties);

        const expectedFeeds: string[] = [
            `(root: Root) {
                c1: Child1 [
                    c1->root: Root = root
                ]
            }`,
            `(root: Root) {
                c2: Child2 [
                    c2->root: Root = root
                ]
            }`
        ]

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should accept multiple givens", () => {
        const feeds = getFeeds(cases.twoGivens);

        const expectedFeeds: string[] = [
            `(user: Jinaga.User, root: Root) {
                assignment: MyApp.Assignment [
                    assignment->user: Jinaga.User = user
                    assignment->project: MyApp.Project->root: Root = root
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should accept existential conditions", () => {
        const feeds = getFeeds(cases.negativeExistentialCondition);

        const expectedFeeds: string[] = [
            `(user: Jinaga.User, root: Root) {
                assignment: MyApp.Assignment [
                    assignment->user: Jinaga.User = user
                    assignment->project: MyApp.Project->root: Root = root
                ]
                revoked: MyApp.Assignment.Revoked [
                    revoked->assignment: MyApp.Assignment = assignment
                ]
            }`,
            `(user: Jinaga.User, root: Root) {
                assignment: MyApp.Assignment [
                    assignment->user: Jinaga.User = user
                    assignment->project: MyApp.Project->root: Root = root
                    !E {
                        revoked: MyApp.Assignment.Revoked [
                            revoked->assignment: MyApp.Assignment = assignment
                        ]
                    }
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should produce no feeds for a predecessor walk carrying an existential condition", () => {
        // A feed is dropped when every one of its joins walks predecessors,
        // because the subscriber already holds every result. An existential
        // condition on such a match does not change that: the condition's own
        // matches travel in a feed of their own. Guards the filter in
        // `buildFeeds` against being widened to "the graph cannot run this",
        // which would emit a feed here and cost the whole specification its
        // distribution.
        const feeds = getFeeds(cases.predecessorWalkWithExistentialCondition);

        const expectedFeeds: string[] = [ ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should filter by a sibling negative existential after the matches of a positive existential", () => {
        // Regression for jinaga/jinaga-replicator#52: a match carrying a
        // positive existential (which is flattened into the feed's matches)
        // followed by a negative existential must give feeds in which every
        // label the negative existential names is bound before it.
        //
        // These are the feeds jinaga-spec's reference port cuts from this
        // specification (`specificationFeeds` of `feedForm`, at the commit in
        // conformance/jinaga-spec.ref). The filter goes on the last match of
        // the feed so far, the tag the positive existential joins, where every
        // label it names is bound, as the freeze's filter goes on the mirror
        // in the vector `sibling-conditions`.
        const feeds = getFeeds(cases.siblingNegativeAfterPositive);

        const expectedFeeds: string[] = [
            // Excluding feed: the item, with the tag its positive existential
            // joins, and the deletion.
            `(root: Root) {
                item: Item [
                    item->root: Root = root
                ]
                tag: Tag [
                    tag->item: Item = item
                ]
                del: Deleted [
                    del->item: Item = item
                ]
            }`,
            // Main feed: the item and its tag, filtered by the deletion.
            `(root: Root) {
                item: Item [
                    item->root: Root = root
                ]
                tag: Tag [
                    tag->item: Item = item
                    !E {
                        del: Deleted [
                            del->item: Item = item
                        ]
                    }
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should produce re-parseable, invertible feeds when a match mixes positive and negative existentials", () => {
        // The feeds produced for such a specification must be valid on their
        // own — describable, re-parseable, and invertible — because the
        // replicator serializes feeds and inverts them at NOTIFY time. A
        // mis-attached existential previously produced a feed that threw
        // "Label u2 not found" during inversion.
        const specification = cases.mixedPositiveAndNegativeExistentials;

        const feeds = buildFeeds(specification);
        expect(feeds.length).toBeGreaterThan(0);
        for (const feed of feeds) {
            const description = describeSpecification(feed, 0);
            const parser = new SpecificationParser(description);
            parser.skipWhitespace();
            const reparsed = parser.parseSpecification();
            // Inversion must not throw "Label ... not found".
            expect(() => invertSpecification(reparsed)).not.toThrow();
        }
    });

    it("should parse deeply nested projection", () => {
        const feeds = getFeeds(cases.deeplyNestedProjection);

        const expectedFeeds: string[] = [
            `(root: Root) {
                parent: Parent [
                    parent->root: Root = root
                ]
            }`,
            `(root: Root) {
                parent: Parent [
                    parent->root: Root = root
                ]
                child: Child [
                    child->parent: Parent = parent
                ]
            }`,
            `(root: Root) {
                parent: Parent [
                    parent->root: Root = root
                ]
                child: Child [
                    child->parent: Parent = parent
                ]
                grandchild: Grandchild [
                    grandchild->child: Child = child
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should accept a projection", () => {
        const feeds = getFeeds(cases.projectionOfSuccessor);

        const expectedFeeds: string[] = [
            `(root: Root) {
                project: MyApplication.Project [
                    project->root: Root = root
                ]
            }`,
            `(root: Root) {
                project: MyApplication.Project [
                    project->root: Root = root
                ]
                name: MyApplication.Project.Name [
                    name->project: MyApplication.Project = project
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should deliver projection facts for a restored entity (basic delete/restore)", () => {
        // An entity deleted once and restored once should have its projection facts
        // delivered via feeds. The feed set must include a tuple (tenant, event, d, r, name).
        //
        // These are the feeds jinaga-spec's reference port cuts from this
        // specification (`specificationFeeds` of `feedForm`, at the commit in
        // conformance/jinaga-spec.ref). The vector `not-exists-restored`
        // states the same feeds for the same read with its projection written
        // as a match: the excluding feed of the deletion is not filtered by
        // the restoration, since a restoring feed delivers what it would
        // filter out.
        const feeds = getFeeds(cases.deleteAndRestoreWithProjection);

        const expectedFeeds: string[] = [
            // Excluding feed: the deletion, unfiltered.
            `(tenant: Tenant) {
                event: Event [
                    event->tenant: Tenant = tenant
                ]
                d: EventDelete [
                    d->event: Event = event
                ]
            }`,
            // Main event feed, filtered by the deletion.
            `(tenant: Tenant) {
                event: Event [
                    event->tenant: Tenant = tenant
                    !E {
                        d: EventDelete [
                            d->event: Event = event
                        ]
                    }
                ]
            }`,
            // EventName feed, filtered by the deletion.
            `(tenant: Tenant) {
                event: Event [
                    event->tenant: Tenant = tenant
                    !E {
                        d: EventDelete [
                            d->event: Event = event
                        ]
                    }
                ]
                name: EventName [
                    name->event: Event = event
                ]
            }`,
            // Restoring feed: the deletion and its restoration.
            `(tenant: Tenant) {
                event: Event [
                    event->tenant: Tenant = tenant
                ]
                d: EventDelete [
                    d->event: Event = event
                ]
                r: EventRestore [
                    r->eventDelete: EventDelete = d
                ]
            }`,
            // Restoring delivery feed: EventName for events with a delete+restore pair.
            `(tenant: Tenant) {
                event: Event [
                    event->tenant: Tenant = tenant
                ]
                d: EventDelete [
                    d->event: Event = event
                ]
                r: EventRestore [
                    r->eventDelete: EventDelete = d
                ]
                name: EventName [
                    name->event: Event = event
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should deliver multiple projection components for a restored entity", () => {
        // Both EventName and EventDate must appear in restoring feeds.
        const feeds = getFeeds(cases.deleteAndRestoreWithTwoProjectionComponents);

        // Both date and name must appear in restoring feeds
        const restoringFeeds = feeds.filter(f =>
            f.includes("r: EventRestore") &&
            !f.includes("!E {\n                        r: EventRestore")
        );
        expect(restoringFeeds.some(f => f.includes("date: EventDate"))).toBe(true);
        expect(restoringFeeds.some(f => f.includes("name: EventName"))).toBe(true);
    });

    it("should not regress projection delivery for a never-deleted entity", () => {
        // An entity with no deletes should still receive projection facts via feeds.
        const feeds = getFeeds(cases.neverDeletedWithProjection);

        const expectedFeeds: string[] = [
            // Delete detector — bare join
            `(root: Root) {
                project: MyApplication.Project [
                    project->root: Root = root
                ]
                deleted: MyApplication.Project.Deleted [
                    deleted->project: MyApplication.Project = project
                ]
            }`,
            // Main project feed with condition
            `(root: Root) {
                project: MyApplication.Project [
                    project->root: Root = root
                    !E {
                        deleted: MyApplication.Project.Deleted [
                            deleted->project: MyApplication.Project = project
                        ]
                    }
                ]
            }`,
            // Name feed with same condition
            `(root: Root) {
                project: MyApplication.Project [
                    project->root: Root = root
                    !E {
                        deleted: MyApplication.Project.Deleted [
                            deleted->project: MyApplication.Project = project
                        ]
                    }
                ]
                name: MyApplication.Project.Name [
                    name->project: MyApplication.Project = project
                ]
            }`
        ];

        expect(feeds).toEqual(expectedFeeds);
    });

    it("should deliver projection facts at even parity for deeply nested restore (three levels)", () => {
        // !E{ Delete [ !E{ Restore [ !E{ UnRestore } ] } ] }
        // Parity 1 (Delete) = odd  → hiding  → no projection extension
        // Parity 2 (Restore) = even → restoring → projection extended here
        // Parity 3 (UnRestore) = odd → hiding again → no projection extension
        const feeds = getFeeds(cases.threeLevelRestoreWithProjection);

        // FeedZ must exist: the parity-2 restoring delivery feed contains del, rest, and name.
        // (rest carries a simplified !E{unrest} condition, so "unrest" still appears in its
        // description — but only nested inside !E, not as a top-level match.)
        const hasRestoringNameFeed = feeds.some(f =>
            f.includes("del: EventDelete") &&
            f.includes("rest: EventRestore") &&
            f.includes("name: EventName")
        );
        expect(hasRestoringNameFeed).toBe(true);

        // No feed should have unrest as a top-level match alongside name.
        // In describeSpecification(feed, 3).trim(), top-level matches begin with 16 spaces.
        // A wrong-parity (3, odd) extension would produce a feed where both appear at that depth.
        const hasWrongParityFeed = feeds.some(f =>
            /^ {16}unrest: EventUnRestore/m.test(f) &&
            /^ {16}name: EventName/m.test(f)
        );
        expect(hasWrongParityFeed).toBe(false);
    });

    it("should not duplicate givens when a given is consumed inside the restore branch", () => {
        // approver is referenced only inside the restore branch and also in the projection.
        // Without the fix, the outer unusedGivens (which still contains approver) would be
        // passed to addProjections, causing approver to be added again to the already-complete
        // lastNegating specification and producing a duplicate given.
        const feeds = getFeeds(cases.givenConsumedInRestoreBranch);

        // The restoring projection feed (contains rest and name at top level) must exist.
        const restoringProjectionFeed = feeds.find(f =>
            f.includes("rest: EventRestore") &&
            !f.includes("!E {\n                        rest: EventRestore") &&
            f.includes("name: EventName")
        );
        expect(restoringProjectionFeed).toBeDefined();

        // approver must appear as a given exactly once — no duplicates.
        // Duplicate givens would produce "(tenant: Tenant, approver: Approver, approver: Approver)".
        expect(restoringProjectionFeed).toContain("(tenant: Tenant, approver: Approver) {");
    });
});

function getFeeds(specification: Specification): string[] {
    const feeds = buildFeeds(specification);
    const descriptions = feeds.map(feed => describeSpecification(feed, 3).trim());
    return descriptions;
}