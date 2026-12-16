import { DistributionRules, Match, Specification, SpecificationParser, assertWellFormed, buildFeeds, givenNameErrors, skeletonOfSpecification, splitBeforeFirstSuccessor, validateSpecification, wellFormedErrors } from "@src";
import { AuthorizationRuleSpecification } from "../../src/authorization/authorizationRules";

// Issue #226: a match whose only condition is a positive existential parses, but
// nothing can run it. `SpecificationRunner` starts a match by following its first
// path condition, and `skeletonOfSpecification` registers the match's label while
// it walks one, so a match with no path condition names no facts at all. The
// defect used to survive parsing and feed building, and only surfaced as
// "Label workspace not found" from deep inside skeleton building -- in
// `DistributionRules`' case, from a rule unrelated to the query being authorized.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

const existentialOnlyMatch = `(user: Some.User) {
    workspace: Some.Workspace [
        E {
            admin: Some.Administrator [
                admin->user: Some.User = user
                admin->workspace: Some.Workspace = workspace
            ]
        }
    ]
} => {
    name = workspace.name
}`;

// The same intent, written as a traversal: reach the administrators of the user,
// then take the workspace each one names as its predecessor.
const traversal = `(user: Some.User) {
    admin: Some.Administrator [
        admin->user: Some.User = user
    ]
    workspace: Some.Workspace [
        workspace = admin->workspace: Some.Workspace
    ]
} => {
    name = workspace.name
}`;

// Built by hand rather than parsed, standing in for a specification that a
// downstream authoring tool composed without going through the parser.
const workspaceMatch: Match = {
    unknown: { name: "workspace", type: "Some.Workspace" },
    conditions: [
        {
            type: "existential",
            exists: true,
            matches: [
                {
                    unknown: { name: "admin", type: "Some.Administrator" },
                    conditions: [
                        {
                            type: "path",
                            rolesLeft: [{ name: "user", predecessorType: "Some.User" }],
                            labelRight: "user",
                            rolesRight: []
                        },
                        {
                            type: "path",
                            rolesLeft: [{ name: "workspace", predecessorType: "Some.Workspace" }],
                            labelRight: "workspace",
                            rolesRight: []
                        }
                    ]
                }
            ]
        }
    ]
};

const unbuildableSpecification: Specification = {
    given: [{ label: { name: "user", type: "Some.User" }, conditions: [] }],
    matches: [workspaceMatch],
    projection: { type: "fact", label: "workspace" }
};

describe("specification validation", () => {
    it("rejects a match whose only condition is an existential", () => {
        expect(() => parse(existentialOnlyMatch))
            .toThrow(/The match for 'workspace' has no path condition/);
    });

    it("rejects a match that begins with an existential condition", () => {
        expect(() => parse(`(user: Some.User) {
            workspace: Some.Workspace [
                E {
                    admin: Some.Administrator [
                        admin->user: Some.User = user
                        admin->workspace: Some.Workspace = workspace
                    ]
                }
                workspace->creator: Some.User = user
            ]
        }`)).toThrow(/The match for 'workspace' begins with an existential condition/);
    });

    it("rejects an unrooted match nested in an existential condition", () => {
        expect(() => parse(`(user: Some.User) {
            admin: Some.Administrator [
                admin->user: Some.User = user
                E {
                    workspace: Some.Workspace [
                        E {
                            other: Some.Administrator [
                                other->workspace: Some.Workspace = workspace
                                other->user: Some.User = user
                            ]
                        }
                    ]
                }
            ]
        }`)).toThrow(/The match for 'workspace' has no path condition/);
    });

    it("accepts the traversal that expresses the same intent", () => {
        const specification = parse(traversal);

        expect(validateSpecification(specification)).toEqual([]);
        for (const feed of buildFeeds(specification)) {
            expect(() => skeletonOfSpecification(feed)).not.toThrow();
        }
    });

    it("reports the defect in a specification that did not come from the parser", () => {
        const errors = validateSpecification(unbuildableSpecification);

        expect(errors.length).toBe(1);
        expect(errors[0]).toMatch(/The match for 'workspace' has no path condition/);
    });

    it("reports the defect in a match of a projection", () => {
        const errors = validateSpecification({
            given: [{ label: { name: "user", type: "Some.User" }, conditions: [] }],
            matches: [
                {
                    unknown: { name: "admin", type: "Some.Administrator" },
                    conditions: [
                        {
                            type: "path",
                            rolesLeft: [{ name: "user", predecessorType: "Some.User" }],
                            labelRight: "user",
                            rolesRight: []
                        }
                    ]
                }
            ],
            projection: {
                type: "composite",
                components: [
                    {
                        type: "specification",
                        name: "workspaces",
                        matches: [workspaceMatch],
                        projection: { type: "fact", label: "workspace" }
                    }
                ]
            }
        });

        expect(errors.length).toBe(1);
        expect(errors[0]).toMatch(/The match for 'workspace' has no path condition/);
    });

    it("finds nothing wrong with a sound specification", () => {
        expect(validateSpecification(parse(`(user: Some.User) {
            admin: Some.Administrator [
                admin->user: Some.User = user
                !E {
                    revoked: Some.Administrator.Revoked [
                        revoked->admin: Some.Administrator = admin
                    ]
                }
            ]
        }`))).toEqual([]);
    });

    it("would have built the skeleton of the feed, had the specification been sound", () => {
        // The shape of the failure this validation prevents. `buildFeeds` flattens
        // the positive existential, leaving a `workspace` match with no conditions
        // at all, which skeleton building cannot root.
        const feeds = buildFeeds(unbuildableSpecification);

        expect(feeds.length).toBeGreaterThan(0);
        expect(() => feeds.forEach(feed => skeletonOfSpecification(feed)))
            .toThrow("Label workspace not found. Known labels: user, admin");
    });
});

describe("rules that carry a specification", () => {
    it("refuses to load a distribution rule that cannot be built", () => {
        // The rule from the issue: it was accepted at load time, and every
        // subsequent authorization -- including of queries that had nothing to do
        // with this rule -- threw from `canAuthorizeByComposition`.
        expect(() => DistributionRules.combine(DistributionRules.empty, unbuildableSpecification, null))
            .toThrow(/The specification of a distribution rule is not valid\. The match for 'workspace' has no path condition/);
    });

    it("refuses to load a distribution rule whose specification names a given twice", () => {
        const twice: Specification = {
            ...parse(traversal),
            given: [parse(traversal).given[0], parse(traversal).given[0]]
        };
        expect(() => DistributionRules.combine(DistributionRules.empty, twice, null))
            .toThrow(/The specification of a distribution rule is not valid\. The name '.*' has already been used\./);
        expect(() => DistributionRules.combine(DistributionRules.empty, parse(traversal), twice))
            .toThrow(/The user specification of a distribution rule is not valid\. The name '.*' has already been used\./);
    });

    it("refuses to load a distribution rule whose user specification cannot be built", () => {
        expect(() => DistributionRules.combine(DistributionRules.empty, parse(traversal), unbuildableSpecification))
            .toThrow(/The user specification of a distribution rule is not valid/);
    });

    it("refuses to load a distribution policy that contains one", () => {
        expect(() => DistributionRules.loadFromDescription(`distribution {
            share ${existentialOnlyMatch}
            with everyone
        }`)).toThrow(/The match for 'workspace' has no path condition/);
    });

    it("still loads a sound distribution policy", () => {
        const rules = DistributionRules.loadFromDescription(`distribution {
            share ${traversal}
            with everyone
        }`);

        expect(rules.rules.length).toBe(1);
        for (const feed of rules.rules[0].feeds) {
            expect(() => skeletonOfSpecification(feed)).not.toThrow();
        }
    });

    it("refuses a distribution rule whose user specification projects a composite", () => {
        // `DistributionEngine.canDistributeTo` reads the principal out of a fact
        // projection, and throws while distributing if the rule projects anything
        // else -- the same deferred failure, one step further on.
        const composite: Specification = {
            ...parse(traversal),
            projection: {
                type: "composite",
                components: [
                    { type: "fact", name: "workspace", label: "workspace" }
                ]
            }
        };

        expect(() => DistributionRules.combine(DistributionRules.empty, parse(traversal), composite))
            .toThrow(/must project a single fact, not a composite/);
    });

    it("refuses to build an authorization rule that cannot be run", () => {
        expect(() => new AuthorizationRuleSpecification(unbuildableSpecification))
            .toThrow(/The specification of an authorization rule is not valid/);
    });
});

// The split runs a head on the graph and a tail on the store, and it relies on
// its input naming only labels that are in scope, declaring none twice, and
// projecting only labels it declares. `assertWellFormed` checks that once, where a
// rule enters the library, and hands back the type the split takes.
describe("well-formedness", () => {
    const post = (projection: string) => `(p1: Employee) {
    u1: Office [ u1 = p1->office: Office ]
} => ${projection}`;

    it("finds nothing wrong with a well-formed specification", () => {
        expect(wellFormedErrors(parse(post("u1")))).toEqual([]);
    });

    it("reports a projection that names a label nothing declares, in a specification that did not come from the parser", () => {
        // The parser now refuses this text (issue #314), so a specification that
        // carries the defect was composed somewhere else. validateSpecification
        // still passes it, because every match is rooted.
        const specification = parse(post("u1"));
        (specification.projection as any).label = "nosuchlabel";
        expect(validateSpecification(specification)).toEqual([]);
        expect(wellFormedErrors(specification)).toEqual(["The projection names the label 'nosuchlabel', which has not been defined."]);
    });

    it("reports a composite projection that names a label nothing declares", () => {
        const specification = parse(post("{ office = u1 other = u1 }"));
        (specification.projection as any).components[1].label = "nosuchlabel";
        expect(wellFormedErrors(specification)).toEqual(["The projection names the label 'nosuchlabel', which has not been defined."]);
    });

    it("reports a path condition that joins a label nothing declares, in a specification that did not come from the parser", () => {
        const specification = parse(post("u1"));
        (specification.matches[0].conditions[0] as any).labelRight = "nosuchlabel";
        expect(wellFormedErrors(specification)).toEqual(["The label 'nosuchlabel' has not been defined."]);
    });

    it("reports a match that joins its own unknown", () => {
        const specification = parse(post("u1"));
        (specification.matches[0].conditions[0] as any).labelRight = "u1";
        expect(wellFormedErrors(specification)).toEqual(["The label 'u1' has not been defined."]);
    });

    it("reports a match that declares a label already in scope", () => {
        const specification = parse(post("u1"));
        specification.matches[0].unknown.name = "p1";
        (specification.matches[0].conditions[0] as any).labelRight = "p1";
        (specification.projection as any).label = "p1";
        expect(wellFormedErrors(specification)).toEqual(["The name 'p1' has already been used."]);
    });

    it("lets sibling existential conditions reuse a name", () => {
        const specification = parse(`(p1: Employee) {
    u1: Office [
        u1 = p1->office: Office
        !E { e: Revoked [ e->office: Office = u1 ] }
        !E { e: Revoked [ e->office: Office = u1 ] }
    ]
} => u1`);
        expect(wellFormedErrors(specification)).toEqual([]);
    });

    it("reserves the labels that the split names for itself", () => {
        const specification = parse(`(p1: Employee) {
    __s0: Office [ __s0 = p1->office: Office ]
} => __s0`);
        expect(wellFormedErrors(specification)).toEqual(["The name '__s0' is reserved: labels that begin with '__' belong to the split."]);
    });

    it("reserves them for a given too, and inside an existential condition", () => {
        const specification = parse(`(__p: Employee) {
    u1: Office [
        u1 = __p->office: Office
        !E { __e: Revoked [ __e->office: Office = u1 ] }
    ]
} => u1`);
        expect(wellFormedErrors(specification)).toEqual([
            "The name '__p' is reserved: labels that begin with '__' belong to the split.",
            "The name '__e' is reserved: labels that begin with '__' belong to the split."
        ]);
    });

    it("refuses to build an authorization rule whose projection names no declared label", () => {
        const specification = parse(post("u1"));
        (specification.projection as any).label = "nosuchlabel";
        expect(() => new AuthorizationRuleSpecification(specification))
            .toThrow(/The specification of an authorization rule is not valid. The projection names the label 'nosuchlabel'/);
    });

    // Issue #428: a child specification goes on from its parent. Its matches see
    // the givens and every enclosing specification's matches, and its projection
    // sees those and its own. jinaga-spec's vectors well-formed/child-* pin this;
    // the parser rejects their text, so the objects are built here.
    const childOf = (matches: Match[], projection: any, parentProjection: any[] = []): Specification => ({
        given: [{ label: { name: "p1", type: "Root" }, conditions: [] }],
        matches: [{
            unknown: { name: "u1", type: "Item" },
            conditions: [{ type: "path", rolesLeft: [{ name: "root", predecessorType: "Root" }], labelRight: "p1", rolesRight: [] }]
        }],
        projection: { type: "composite", components: [...parentProjection, { type: "specification", name: "notes", matches, projection }] }
    });
    const note = (name: string, joins: string): Match => ({
        unknown: { name, type: "Note" },
        conditions: [{ type: "path", rolesLeft: [{ name: "item", predecessorType: "Item" }], labelRight: joins, rolesRight: [] }]
    });

    it("reports a child specification that redeclares a given", () => {
        const specification = childOf([note("p1", "u1")], { type: "fact", label: "p1" });
        expect(wellFormedErrors(specification)).toEqual(["The name 'p1' has already been used."]);
        expect(() => assertWellFormed(specification, "The specification")).toThrow(/The name 'p1' has already been used./);
    });

    it("reports a child specification that joins a label nothing declares", () => {
        const specification = childOf([note("n", "nosuch")], { type: "fact", label: "n" },
            [{ type: "fact", name: "item", label: "u1" }]);
        expect(wellFormedErrors(specification)).toEqual(["The label 'nosuch' has not been defined."]);
    });

    it("reports a child specification that projects a label it does not declare", () => {
        const specification = childOf([note("n", "u1")], { type: "fact", label: "nosuch" });
        expect(wellFormedErrors(specification)).toEqual(["The projection names the label 'nosuch', which has not been defined."]);
    });

    it("does not let a child's labels leak into its parent's projection", () => {
        const specification = childOf([note("n", "u1")], { type: "fact", label: "n" },
            [{ type: "fact", name: "leak", label: "n" }]);
        expect(wellFormedErrors(specification)).toEqual(["The projection names the label 'n', which has not been defined."]);
    });

    it("lets sibling child specifications reuse a label", () => {
        const specification = parse(`(p1: Root) {
    u1: Item [ u1->root: Root = p1 ]
} => {
    notes = { n: Note [ n->item: Item = u1 ] } => n
    others = { n: Note [ n->item: Item = u1 ] } => n
}`);
        expect(wellFormedErrors(specification)).toEqual([]);
    });

    it("lets a grandchild join its grandparent's and parent's labels, and a child project its parent's", () => {
        const specification = parse(`(p1: Root) {
    u1: Item [ u1->root: Root = p1 ]
} => {
    notes = {
        n: Note [ n->item: Item = u1 ]
    } => {
        item = u1
        replies = {
            r: Reply [ r->note: Note = n r->root: Root = p1 ]
        } => {
            reply = r
            note = n
            item = u1
            root = p1
        }
    }
}`);
        expect(wellFormedErrors(specification)).toEqual([]);
    });

    it("reports a grandchild that redeclares its parent's label", () => {
        const specification = parse(`(p1: Root) {
    u1: Item [ u1->root: Root = p1 ]
} => {
    notes = {
        n: Note [ n->item: Item = u1 ]
    } => {
        replies = {
            r: Reply [ r->note: Note = n ]
        } => r
    }
}`);
        const child = (specification.projection as any).components[0];
        child.projection.components[0].matches[0].unknown.name = "n";
        child.projection.components[0].projection.label = "n";
        expect(wellFormedErrors(specification)).toEqual(["The name 'n' has already been used."]);
    });

    it("cannot split a specification that has not been checked", () => {
        const specification = parse(post("u1"));
        // @ts-expect-error A specification must be checked before it is split.
        splitBeforeFirstSuccessor(specification);
        expect(splitBeforeFirstSuccessor(assertWellFormed(specification, "The specification")).head).toBeDefined();
    });
});

// jinaga-spec's `Specification.givensNamedOnce`: binding a reader's
// specification (`Specification.isFeedBindable`) asks that no two givens share
// a name, but well-formedness does not (vector `well-formed/given-named-twice`).
describe("givens named once", () => {
    // The parser refuses this text, so build it the way a caller that sends
    // JSON would: parse with distinct names, then name both givens alike.
    function givenNamedTwice(): Specification {
        const specification = parse(`(p1: Employee, p2: Employee) {
    u1: Office [
        u1 = p1->office: Office
    ]
} => u1`);
        specification.given[1].label.name = "p1";
        return specification;
    }

    it("reports a name two givens share", () => {
        expect(givenNameErrors(givenNamedTwice())).toEqual(["The name 'p1' has already been used."]);
    });

    it("reports nothing when each given is named once", () => {
        expect(givenNameErrors(parse(`(p1: Employee, p2: Employee) {
    u1: Office [
        u1 = p1->office: Office
    ]
} => u1`))).toEqual([]);
    });

    it("leaves a given named twice well formed", () => {
        expect(wellFormedErrors(givenNamedTwice())).toEqual([]);
    });
});
