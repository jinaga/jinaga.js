import { DistributionRules, MemoryStore, Specification, SpecificationParser, buildFeeds } from "@src";
import { DistributionEngine } from "../../src/distribution/distribution-engine";
import { collapseRepeatedConditions } from "../../src/specification/collapse";

// A condition written twice on one match means what it means written once
// (#484). `buildFeeds` used to cut each writing into its own feeds: a negative
// condition written twice gave an extra feed that excludes by the second
// writing with the first attached, and a restoring condition written twice
// gave two restoring feeds. The distribution engine decides a read by
// comparing its feeds with a rule's, so a rule written with a repeat shared
// different reads from the same rule written once. Each writing below must be
// cut into the feeds of the specification written once.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

const undeleted = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x1: Deleted [
                    x1->document: Document = d
                ]
            }
        ]
    } => d`);

const undeletedTwice = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x1: Deleted [
                    x1->document: Document = d
                ]
            }
            !E {
                x2: Deleted [
                    x2->document: Document = d
                ]
            }
        ]
    } => d`);

const unrestored = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x: Deleted [
                    x->document: Document = d
                    !E {
                        r1: Restored [
                            r1->deleted: Deleted = x
                        ]
                    }
                ]
            }
        ]
    } => d`);

const unrestoredTwice = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x: Deleted [
                    x->document: Document = d
                    !E {
                        r1: Restored [
                            r1->deleted: Deleted = x
                        ]
                    }
                    !E {
                        r2: Restored [
                            r2->deleted: Deleted = x
                        ]
                    }
                ]
            }
        ]
    } => d`);

const pathOnce = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
    } => d`);

const pathTwice = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            d->group: Group = g
        ]
    } => d`);

const childUndeleted = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
    } => {
        comments = {
            c: Comment [
                c->document: Document = d
                !E {
                    x1: Deleted [
                        x1->comment: Comment = c
                    ]
                }
            ]
        } => c
    }`);

const childUndeletedTwice = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
    } => {
        comments = {
            c: Comment [
                c->document: Document = d
                !E {
                    x1: Deleted [
                        x1->comment: Comment = c
                    ]
                }
                !E {
                    x2: Deleted [
                        x2->comment: Comment = c
                    ]
                }
            ]
        } => c
    }`);

// The second match repeats the first match's condition. It reads only `d`, so
// placing moves it onto `d`, where it repeats the condition written there.
const undeletedOnTwoMatches = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x: Deleted [
                    x->document: Document = d
                ]
            }
        ]
        e: Extra [
            e->document: Document = d
            !E {
                y: Deleted [
                    y->document: Document = d
                ]
            }
        ]
    } => {
        document = d
        extra = e
    }`);

const undeletedOnOneMatch = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x: Deleted [
                    x->document: Document = d
                ]
            }
        ]
        e: Extra [
            e->document: Document = d
        ]
    } => {
        document = d
        extra = e
    }`);

// Two negative conditions that read different facts are not a repeat.
const undeletedUnarchived = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x: Deleted [
                    x->document: Document = d
                ]
            }
            !E {
                a: Archived [
                    a->document: Document = d
                ]
            }
        ]
    } => d`);

// A positive and a negative condition with the same body are not a repeat.
const undeletedAndDeleted = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
            !E {
                x: Deleted [
                    x->document: Document = d
                ]
            }
            E {
                y: Deleted [
                    y->document: Document = d
                ]
            }
        ]
    } => d`);

// Two conditions that differ only by which document of the same type they
// read are not a repeat: one asks for a link from the second document to the
// first, the other for a link from the second document to itself.
const unlinkedTwoWays = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
        d2: Document [
            d2->group: Group = g
            !E {
                x: Link [
                    x->from: Document = d2
                    x->to: Document = d
                ]
            }
            !E {
                y: Link [
                    y->from: Document = d2
                    y->to: Document = d2
                ]
            }
        ]
    } => {
        first = d
        second = d2
    }`);

const unlinkedToFirst = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
        d2: Document [
            d2->group: Group = g
            !E {
                x: Link [
                    x->from: Document = d2
                    x->to: Document = d
                ]
            }
        ]
    } => {
        first = d
        second = d2
    }`);

describe("feeds of a specification that repeats a condition", () => {
    it("cut a negative condition written twice into the feeds of it written once", () => {
        expect(buildFeeds(undeleted)).toHaveLength(2);
        expect(buildFeeds(undeletedTwice)).toEqual(buildFeeds(undeleted));
    });

    it("cut a restoring condition written twice into one restoring feed", () => {
        expect(buildFeeds(unrestored)).toHaveLength(3);
        expect(buildFeeds(unrestoredTwice)).toEqual(buildFeeds(unrestored));
    });

    it("cut a path condition written twice into the feeds of it written once", () => {
        expect(buildFeeds(pathTwice)).toEqual(buildFeeds(pathOnce));
    });

    it("cut a condition written twice in a child specification into the feeds of it written once", () => {
        expect(buildFeeds(childUndeletedTwice)).toEqual(buildFeeds(childUndeleted));
    });

    it("cut a condition repeated on a later match that reads only an earlier one into the feeds of it written once", () => {
        expect(buildFeeds(undeletedOnTwoMatches)).toEqual(buildFeeds(undeletedOnOneMatch));
    });

    it("keep two negative conditions that read different facts", () => {
        expect(buildFeeds(undeletedUnarchived)).toHaveLength(3);
    });

    it("keep a positive and a negative condition with the same body", () => {
        const conditions = collapseRepeatedConditions(undeletedAndDeleted).matches[0].conditions;
        expect(conditions.filter(c => c.type === "existential").map(c => c.type === "existential" && c.exists)).toEqual([false, true]);
    });

    it("keep two conditions that differ only by which document they read", () => {
        expect(buildFeeds(unlinkedTwoWays).length).toBeGreaterThan(buildFeeds(unlinkedToFirst).length);
    });
});

// A rule that writes a negative condition on a result once shared no read that
// writes it twice: the extra excluding feed the repeat was cut into has a
// canonical form no feed of the rule has.
describe("distribution by a rule that repeats a condition", () => {
    const start = { g: { type: "Group", hash: "g" } };

    async function decide(rule: Specification, read: Specification) {
        const rules = DistributionRules.combine(DistributionRules.empty, rule, null);
        const engine = new DistributionEngine(rules, new MemoryStore(), false);
        return (await engine.canDistributeToAll(buildFeeds(read), start, null)).type;
    }

    const pairs: [string, Specification, Specification][] = [
        ["a negative condition", undeleted, undeletedTwice],
        ["a restoring condition", unrestored, unrestoredTwice],
        ["a condition in a child specification", childUndeleted, childUndeletedTwice]
    ];

    it.each(pairs)("shares the same reads whether it writes %s once or twice", async (_, once, twice) => {
        for (const read of [once, twice]) {
            expect(await decide(once, read)).toBe("success");
            expect(await decide(twice, read)).toBe("success");
        }
    });
});
