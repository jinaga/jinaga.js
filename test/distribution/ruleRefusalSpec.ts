import { DistributionRules, MisplacedGrantError, refusalOfError, RuleRefusal, RuleRefusedError } from "@src";

/**
 * A distribution rule is held to jinaga-spec's loader check (`Rule.check`,
 * `JinagaSpec/Content.lean`) rather than to what a read is held to. The
 * specifications below are the share specifications and user queries of
 * jinaga-spec's own vectors, named in each case, so that a reader can compare
 * the verdict here with the verdict the vector carries. The conformance
 * runner `test/conformance/rule-vectors.ts`, which
 * `npm run conformance:rules -- /path/to/jinaga-spec` runs, reads every one of
 * those vectors at the pinned commit; these cases pin the handful that the
 * change turns around, and they run without a checkout of jinaga-spec.
 */

function policy(shareText: string, userText: string | null): string {
    return `distribution {\n    share ${shareText}    with ${userText ?? "everyone\n"}}\n`;
}

function load(shareText: string, userText: string | null = null): DistributionRules {
    return DistributionRules.loadFromDescription(policy(shareText, userText));
}

function refusalOf(shareText: string, userText: string | null = null): RuleRefusal | null {
    try {
        load(shareText, userText);
    }
    catch (error) {
        const refusal = refusalOfError(error);
        if (refusal === null) {
            throw error;
        }
        return refusal;
    }
    return null;
}

// `vectors/fact-read/sprint-board-archived-placed.json`, whose rule
// jinaga-spec accepts (`refusal` null). Two of its conditions read a given
// that the match they are written on reaches, so placing them onto gates
// bound to those givens leaves a feed that joins the two gates through
// nothing.
const sprintBoardArchived = `
    (p: Project, s: Sprint) {
        l: Plan [
            l->project: Project = p
            l->sprint: Sprint = s
        ]
        t: Task [
            t->project: Project = p
            !E {
                f: Freeze [
                    f->sprint: Sprint = s
                ]
            }
            !E {
                a: Archive [
                    a->project: Project = p
                ]
            }
            !E {
                d: Done [
                    d->task: Task = t
                ]
            }
        ]
    } => t
`;

// `vectors/fact-read/team-alerts-product.json`, whose rule jinaga-spec also
// accepts. The retraction's excluding feed holds the project without the
// assignment that joins it to the team, so that one feed is a product.
const teamAlerts = `
    (o: Organization, u: User) {
        p: Project [
            p->organization: Organization = o
        ]
        t: Team [
            t->lead: User = u
        ]
        z: Assignment [
            z->team: Team = t
            z->project: Project = p
        ]
        m: Alert [
            m->team: Team = t
            !E {
                d: Resolution [
                    d->alert: Alert = m
                    d->project: Project = p
                ]
            }
            !E {
                c: Retraction [
                    c->alert: Alert = m
                ]
            }
        ]
    } => m
`;

// `vectors/content/rule-feed-not-joined.json`, which is also the repro of
// jinaga/jinaga.js#480: the document is written before the author, and nothing
// joins the two until the comment. The ban's excluding feed holds the document
// as well, so it is a product.
const commentsDocumentFirst = `
    (g: Group, u: Jinaga.User) {
        d: Document [
            d->group: Group = g
        ]
        a: Author [
            a->user: Jinaga.User = u
            !E {
                x: Ban [
                    x->author: Author = a
                ]
            }
        ]
        c: Comment [
            c->doc: Document = d
            c->author: Author = a
        ]
    } => c
`;

// The same rule with the author written first, which this library has always
// accepted. A reader is matched to a rule by canonical form, which forgets the
// order the matches are written in.
const commentsAuthorFirst = `
    (g: Group, u: Jinaga.User) {
        a: Author [
            a->user: Jinaga.User = u
            !E {
                x: Ban [
                    x->author: Author = a
                ]
            }
        ]
        d: Document [
            d->group: Group = g
        ]
        c: Comment [
            c->doc: Document = d
            c->author: Author = a
        ]
    } => c
`;

const membersOfGroup = `
    (g: Group) {
        m: Member [
            m->group: Group = g
        ]
        u: Jinaga.User [
            u = m->user: Jinaga.User
        ]
    } => u
`;

describe("A distribution rule whose feed form holds a product", () => {
    it("loads the sprint board with a condition on each given", () => {
        expect(() => load(sprintBoardArchived)).not.toThrow();
    });

    it("loads the team alerts", () => {
        expect(() => load(teamAlerts)).not.toThrow();
    });

    it("keeps the feeds of the cut that are joined, and drops the rest", () => {
        // jinaga-spec's `Rule.feeds` is the cut filtered by `isJoined`. A rule
        // asks for no feed, so a product among them costs that feed alone
        // rather than refusing the rule. Every feed it keeps is joined, and it
        // keeps at least one, so the rule still shares something.
        const rules = load(teamAlerts).rules;

        expect(rules).toHaveLength(1);
        expect(rules[0].feeds.length).toBeGreaterThan(0);
    });

    it("loads a rule connected only in another order of its matches", () => {
        // jinaga/jinaga.js#480. The same rule in a connected order has always
        // loaded, and it shares the same facts, so the order of its matches
        // decided whether a replicator could be configured with it at all.
        expect(() => load(commentsDocumentFirst)).not.toThrow();
        expect(() => load(commentsAuthorFirst)).not.toThrow();
    });

    it("shares something in either order of its matches", () => {
        // Which feeds the cut yields still depends on the order the matches
        // are written in: an excluding feed is cut at the match its condition
        // is written on, and where two matches each join a given the other
        // does not, the one written first is the grant. So the two writings
        // here keep a different number of feeds, which jinaga/jinaga-spec#104
        // and jinaga/jinaga.js#480 cover. What this change settles is the
        // prior question of whether the rule loads at all: a replicator can
        // now be configured with either writing, and either shares facts.
        expect(load(commentsDocumentFirst).rules[0].feeds.length).toBeGreaterThan(0);
        expect(load(commentsAuthorFirst).rules[0].feeds.length).toBeGreaterThan(0);
    });
});

describe("The clause a refused distribution rule breaks", () => {
    it("names notWellFormed for a share specification that declares a reserved label", () => {
        // `vectors/content/rule-declares-reserved-label.json`. `__f` is the
        // label the split pins a fact to.
        expect(refusalOf(`
            (g: Group) {
                __f: Document [
                    __f->group: Group = g
                ]
            } => __f
        `, membersOfGroup)).toBe("notWellFormed");
    });

    it("names notRooted for a share specification whose match has no path condition", () => {
        // `vectors/content/rule-match-without-a-path.json`. Only the
        // existential condition reaches `d`, so the match names no candidates.
        expect(refusalOf(`
            (g: Group) {
                d: Document [
                    E {
                        c: Comment [
                            c->document: Document = d
                            c->document: Document->group: Group = g
                        ]
                    }
                ]
            } => d
        `, membersOfGroup)).toBe("notRooted");
    });

    it("names userNotBound for a user query whose match has no path condition", () => {
        // `vectors/content/rule-user-query-without-a-path.json`. The query
        // names nobody, so the rule would share with nobody.
        expect(refusalOf(`
            (g: Group) {
                d: Document [
                    d->group: Group = g
                ]
            } => d
        `, `
            (g: Group) {
                u: Jinaga.User [
                    E {
                        m: Member [
                            m->group: Group = g
                            m->user: Jinaga.User = u
                        ]
                    }
                ]
            } => u
        `)).toBe("userNotBound");
    });

    it("names grantAfter for a grant written after what it grants", () => {
        // `vectors/content/rule-grant-written-after.json`.
        expect(refusalOf(`
            (g: Group, u: Jinaga.User) {
                d: Document [
                    d->group: Group = g
                    !E {
                        x: Deleted [
                            x->document: Document = d
                        ]
                    }
                ]
                m: Member [
                    m->group: Group = g
                    m->user: Jinaga.User = u
                ]
            } => d
        `)).toBe("grantAfter");
    });

    it("names grantInside for a grant written as a positive condition on its host", () => {
        // `vectors/content/rule-grant-on-host.json`.
        expect(refusalOf(`
            (g: Group, u: Jinaga.User) {
                d: Document [
                    d->group: Group = g
                    E {
                        a: Access [
                            a->document: Document = d
                            a->user: Jinaga.User = u
                            !E {
                                q: Revoked [
                                    q->access: Access = a
                                ]
                            }
                        ]
                    }
                    !E {
                        x: Deleted [
                            x->document: Document = d
                        ]
                    }
                ]
            } => d
        `)).toBe("grantInside");
    });

    it("throws a RuleRefusedError for the clauses that are not about a grant", () => {
        let thrown: unknown;
        try {
            load(`
                (g: Group) {
                    __f: Document [
                        __f->group: Group = g
                    ]
                } => __f
            `, membersOfGroup);
        }
        catch (error) {
            thrown = error;
        }

        expect(thrown).toBeInstanceOf(RuleRefusedError);
        expect((thrown as RuleRefusedError).refusal).toBe("notWellFormed");
    });

    it("throws a MisplacedGrantError, naming the clause, for the two that are", () => {
        let thrown: unknown;
        try {
            load(`
                (g: Group, u: Jinaga.User) {
                    d: Document [
                        d->group: Group = g
                        !E {
                            x: Deleted [
                                x->document: Document = d
                            ]
                        }
                    ]
                    m: Member [
                        m->group: Group = g
                        m->user: Jinaga.User = u
                    ]
                } => d
            `);
        }
        catch (error) {
            thrown = error;
        }

        expect(thrown).toBeInstanceOf(MisplacedGrantError);
        expect((thrown as MisplacedGrantError).refusal).toBe("grantAfter");
    });

    it("names no clause for a rule it loads", () => {
        expect(refusalOf(sprintBoardArchived)).toBeNull();
        expect(refusalOf(teamAlerts)).toBeNull();
        expect(refusalOf(commentsDocumentFirst)).toBeNull();
    });
});
