import { Specification, SpecificationParser, boundErrors, detectDisconnectedSpecification, detectMisplacedGrants, givenNameErrors, rootedErrors, validateSpecification, wellFormedErrors } from "@src";

// Issue #502: jinaga-spec states the check a content read's proof must pass
// before it is evaluated (RR-1, `Proof.bound`), and this library held the
// pieces separately, so each replicator assembled the rule itself and lagged
// it as the spec grew. `boundErrors` decides it here.
//
// The vectors in jinaga-spec's `vectors/content` are the authority on which
// proofs are bound; `test/conformance/content-vectors.ts` runs every one of
// them. These cases pin the clauses that a reader of this file needs to see,
// and the one clause no other export decides.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

const documentsOfAGroup = `(group: Blog.Group) {
    document: Blog.Document [
        document->group: Blog.Group = group
    ]
} => document`;

/**
 * jinaga-spec's `feed-not-bindable-proof`: the user's memberships of a group
 * beside each of the group's documents the member has not hidden, or has
 * hidden and restored. The read passes every check the feed endpoint makes of
 * a feed, but its restored feed does not: placed as a feed of its own, the
 * hiding moves onto the document, and the membership, which joins the user
 * and does not need the document, is then a grant of the document written
 * after it.
 */
const feedNotBindable = `(group: Blog.Group, user: Jinaga.User) {
    document: Blog.Document [
        document->group: Blog.Group = group
    ]
    member: Blog.Member [
        member->group: Blog.Group = group
        member->user: Jinaga.User = user
        !E {
            hidden: Blog.Hidden [
                hidden->document: Blog.Document = document
                !E {
                    restored: Blog.Restored [
                        restored->hidden: Blog.Hidden = hidden
                        restored->member: Blog.Member = member
                    ]
                }
            ]
        }
    ]
} => member`;

/**
 * A group's documents that nothing has hidden, with the hiding reached only
 * through a negative condition of its own: `hidden` has no path condition.
 * The parser refuses this text, so the specification is built by hand, as one
 * arriving as JSON would be.
 */
const unrootedInsideNegation: Specification = {
    given: [{ label: { name: "group", type: "Blog.Group" }, conditions: [] }],
    matches: [{
        unknown: { name: "document", type: "Blog.Document" },
        conditions: [
            { type: "path", rolesLeft: [{ name: "group", predecessorType: "Blog.Group" }], labelRight: "group", rolesRight: [] },
            {
                type: "existential", exists: false, matches: [{
                    unknown: { name: "hidden", type: "Blog.Hidden" },
                    conditions: [{
                        type: "existential", exists: false, matches: [{
                            unknown: { name: "restored", type: "Blog.Restored" },
                            conditions: [{ type: "path", rolesLeft: [{ name: "hidden", predecessorType: "Blog.Hidden" }], labelRight: "hidden", rolesRight: [] }]
                        }]
                    }]
                }]
            }
        ]
    }],
    projection: { type: "fact", label: "document" }
};

/**
 * jinaga-spec's vector `context-chain/path-after-existential`, which records
 * this specification as rooted: `message` has a path condition, written after
 * a negative existential one. The parser refuses the text, so the
 * specification is built by hand.
 */
const pathAfterExistential: Specification = {
    given: [
        { label: { name: "user", type: "Jinaga.User" }, conditions: [] },
        { label: { name: "topic", type: "Blog.Topic" }, conditions: [] }
    ],
    matches: [{
        unknown: { name: "message", type: "Blog.Message" },
        conditions: [
            {
                type: "existential", exists: false, matches: [{
                    unknown: { name: "read", type: "Blog.Read" },
                    conditions: [
                        { type: "path", rolesLeft: [{ name: "user", predecessorType: "Jinaga.User" }], labelRight: "user", rolesRight: [] },
                        { type: "path", rolesLeft: [{ name: "message", predecessorType: "Blog.Message" }], labelRight: "message", rolesRight: [] }
                    ]
                }]
            },
            { type: "path", rolesLeft: [{ name: "topic", predecessorType: "Blog.Topic" }], labelRight: "topic", rolesRight: [] }
        ]
    }],
    projection: { type: "fact", label: "message" }
};

describe("a bound proof", () => {
    it("reports nothing when every given is bound and the specification is bindable", () => {
        expect(boundErrors(parse(documentsOfAGroup), 1)).toEqual([]);
    });

    it("reports a proof that leaves a given unbound", () => {
        const errors = boundErrors(parse(documentsOfAGroup), 0);

        expect(errors.length).toBe(1);
        expect(errors[0]).toMatch(/supplies 0 facts for 1 given/);
    });

    it("reports a proof that supplies more facts than the specification has givens", () => {
        const errors = boundErrors(parse(documentsOfAGroup), 2);

        expect(errors.length).toBe(1);
        expect(errors[0]).toMatch(/supplies 2 facts for 1 given/);
    });

    it("reports a condition on a given, which no theorem covers", () => {
        const specification = parse(`(group: Blog.Group) {
            document: Blog.Document [
                document->group: Blog.Group = group
            ]
        } => document`);
        const withCondition: Specification = {
            ...specification,
            given: [{
                label: specification.given[0].label,
                conditions: [{
                    type: "existential", exists: false, matches: [{
                        unknown: { name: "archived", type: "Blog.Archived" },
                        conditions: [{ type: "path", rolesLeft: [{ name: "group", predecessorType: "Blog.Group" }], labelRight: "group", rolesRight: [] }]
                    }]
                }]
            }]
        };

        const errors = boundErrors(withCondition, 1);

        expect(errors.length).toBe(1);
        expect(errors[0]).toMatch(/The given 'group' carries conditions/);
    });

    it("reports a name that two givens share", () => {
        const specification = parse(documentsOfAGroup);
        const namedTwice: Specification = {
            ...specification,
            given: [specification.given[0], specification.given[0]]
        };

        expect(boundErrors(namedTwice, 2)).toEqual(givenNameErrors(namedTwice));
        expect(boundErrors(namedTwice, 2).length).toBeGreaterThan(0);
    });

    it("reports a match reached only through a negative existential condition", () => {
        expect(rootedErrors(unrootedInsideNegation).length).toBeGreaterThan(0);
        expect(validateSpecification(unrootedInsideNegation).length).toBeGreaterThan(0);
        expect(boundErrors(unrootedInsideNegation, 1)).toEqual(
            expect.arrayContaining([expect.stringMatching(/The match for 'hidden' has no path condition/)]));
    });

    it("binds a proof whose match has its path condition after an existential one", () => {
        // jinaga-spec's vector `context-chain/path-after-existential` records
        // this specification as rooted, so RR-1 calls such a read bound.
        // `validateSpecification` refuses it, and is right to at an authoring
        // boundary; `boundErrors` must not.
        expect(rootedErrors(pathAfterExistential)).toEqual([]);
        expect(validateSpecification(pathAfterExistential).length).toBeGreaterThan(0);
        expect(boundErrors(pathAfterExistential, 2)).toEqual([]);
    });

    it("reports every clause that can be decided on its own", () => {
        const specification = parse(documentsOfAGroup);
        const namedTwice: Specification = {
            ...specification,
            given: [specification.given[0], specification.given[0]]
        };

        // The given count and the duplicate name are independent of each
        // other, so one call reports both.
        const errors = boundErrors(namedTwice, 1);

        expect(errors).toEqual(expect.arrayContaining(givenNameErrors(namedTwice)));
        expect(errors).toEqual(expect.arrayContaining([expect.stringMatching(/supplies 1 fact for 2 givens/)]));
    });

    it("reports a specification one of whose own feeds the feed endpoint would refuse", () => {
        const specification = parse(feedNotBindable);

        // Every check this library held before `boundErrors` accepts it: the
        // specification itself is one the feed endpoint would serve.
        expect(wellFormedErrors(specification)).toEqual([]);
        expect(validateSpecification(specification)).toEqual([]);
        expect(givenNameErrors(specification)).toEqual([]);
        expect(() => detectDisconnectedSpecification(specification)).not.toThrow();
        expect(() => detectMisplacedGrants(specification)).not.toThrow();

        // One of the feeds it would request does not pass that same check, so
        // the proof is not bound.
        expect(boundErrors(specification, 2).length).toBeGreaterThan(0);
    });
});
