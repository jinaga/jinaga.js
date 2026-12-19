import { DisconnectedSpecificationError, DistributionRules, Invalid, Specification, SpecificationParser, buildModel, detectDisconnectedSpecification, invertSpecification } from "@src";

function parseSpecification(input: string): Specification {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

// Test classes for Model API testing
class Player {
    static Type = "GameHub.Player";
    type = "GameHub.Player";
}

class Join {
    static Type = "GameHub.Join";
    type = "GameHub.Join";
    player!: Player;
}

describe("Disconnected specification detection", () => {
    it("allows connected specifications", () => {
        // This should not throw - all labels are connected
        expect(() => parseSpecification(`
            (player: GameHub.Player) {
                join: GameHub.Join [
                    join->player:GameHub.Player = player
                ]
                challenge: GameHub.Challenge [
                    challenge->opponentJoin:GameHub.Join = join
                ]
            }`)).not.toThrow();
    });

    it("allows single given specifications", () => {
        // Single label cannot be disconnected
        expect(() => parseSpecification(`
            (player: GameHub.Player) { }`)).not.toThrow();
    });

    it("allows empty match specifications", () => {
        // Single given with no matches
        expect(() => parseSpecification(`
            (player: GameHub.Player) { }`)).not.toThrow();
    });

    it("detects disconnected specification with multiple isolated clusters", () => {
        // Two separate match clusters: p1 connects to u1, p3 connects to u2, but no connection between clusters
        expect(() => {
            const spec = parseSpecification(`
                (p1: GameHub.Player, p3: GameHub.Game) {
                    u1: GameHub.Join [
                        u1->player:GameHub.Player = p1
                    ]
                    u2: GameHub.Level [
                        u2->game:GameHub.Game = p3
                    ]
                }`);
            invertSpecification(spec);
        }).toThrow(DisconnectedSpecificationError);
    });

    it("allows specifications with projections that reference connected labels", () => {
        // p2 is connected through a match condition
        expect(() => parseSpecification(`
            (p1: GameHub.Player, p2: GameHub.Playground) {
                u1: GameHub.Join [
                    u1->player:GameHub.Player = p1
                    u1->playground:GameHub.Playground = p2
                ]
            } => {
                playgroundCode = p2.code
            }`)).not.toThrow();
    });

    it("allows connected specifications with existential conditions", () => {
        expect(() => parseSpecification(`
            (p1: GameHub.Player) {
                u1: GameHub.Join [
                    u1->player:GameHub.Player = p1
                    !E {
                        revoked: GameHub.Join.Revoked [
                            revoked->join:GameHub.Join = u1
                        ]
                    }
                ]
            }`)).not.toThrow();
    });

    it("allows specifications with nested projections", () => {
        expect(() => parseSpecification(`
            (player: GameHub.Player) {
                join: GameHub.Join [
                    join->player:GameHub.Player = player
                ]
            } => {
                challenges = {
                    challenge: GameHub.Challenge [
                        challenge->opponentJoin:GameHub.Join = join
                    ]
                }
            }`)).not.toThrow();
    });

    it("detects disconnected specifications with nested projections", () => {
        expect(() => {
            const spec = parseSpecification(`
                (p1: GameHub.Player, p2: GameHub.Playground) {
                    u1: GameHub.Join [
                        u1->player:GameHub.Player = p1
                    ]
                } => {
                    playgrounds = {
                        playground: GameHub.Playground [
                            playground->playground:GameHub.Playground = p2
                        ]
                    }
                }`);
            invertSpecification(spec);
        }).toThrow(DisconnectedSpecificationError);
    });

    it("handles specification projections correctly - should be connected if nested matches connect to main graph", () => {
        expect(() => parseSpecification(`
            (player: GameHub.Player) {
                join: GameHub.Join [
                    join->player:GameHub.Player = player
                ]
            } => {
                challenges = {
                    challenge: GameHub.Challenge [
                        challenge->opponentJoin:GameHub.Join = join
                    ]
                } => {
                    details = challenge.details
                }
            }`)).not.toThrow();
    });

    it("detects disconnected specification projections", () => {
        expect(() => {
            const spec = parseSpecification(`
                (p1: GameHub.Player, p2: GameHub.Playground) {
                    u1: GameHub.Join [
                        u1->player:GameHub.Player = p1
                    ]
                } => {
                    playgroundChallenges = {
                        challenge: GameHub.Challenge [
                            challenge->playground:GameHub.Playground = p2
                        ]
                    }
                }`);
            invertSpecification(spec);
        }).toThrow(DisconnectedSpecificationError);
    });

    it("allows connected specifications when using Model API", () => {
        // Test that connected specifications work fine with Model API
        const model = buildModel(b => b
            .type(Player)
            .type(Join, f => f.predecessor("player", Player))
        );

        expect(() => {
            // This should work - only one given, connects properly
            model.given(Player).match((player, r) => 
                r.ofType(Join).join(j => j.player, player)
            );
        }).not.toThrow();
    });
});
describe("Disconnected specification detection at parse time", () => {
    const disconnectedProduct = `
        (o1: Office, o2: Office) {
            e1: Employee [
                e1->office: Office = o1
            ]
            e2: Employee [
                e2->office: Office = o2
            ]
        } => {
            a = e1
            b = e2
        }`;

    it("refuses a disconnected specification when it is parsed", () => {
        expect(() => parseSpecification(disconnectedProduct))
            .toThrow(DisconnectedSpecificationError);
    });

    it("names both subgraphs and their labels in the refusal", () => {
        let thrown: any = undefined;
        try {
            parseSpecification(disconnectedProduct);
        }
        catch (error: any) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(DisconnectedSpecificationError);

        // Both components, and every label in each, are named. The two
        // Employee labels carry the product that the store would otherwise
        // build, so a message that omits one does not say what was refused.
        const subgraphs = thrown.message.split("Subgraph ");
        expect(subgraphs).toHaveLength(3);
        expect(subgraphs[1]).toContain("'o1:Office'");
        expect(subgraphs[1]).toContain("'e1:Employee'");
        expect(subgraphs[2]).toContain("'o2:Office'");
        expect(subgraphs[2]).toContain("'e2:Employee'");
    });

    it("refuses it as a client error, not a crash", () => {
        expect(() => parseSpecification(disconnectedProduct))
            .toThrow(Invalid);
    });

    it("refuses a condition on a given that no match joins", () => {
        // The feeds of a condition on a given are cut from its gate, a match
        // bound to that given, `x: Root [x = p1, !E {...}]` (jinaga-spec's
        // `reduceGivenConditions` and `placeGivens`). The gate is how a feed
        // carries the `Opened` facts that decide the condition, and it uses
        // `p1`. Here nothing joins the gate to `t`, which joins only `p2`, so
        // the feed that holds both is the product of two chains. jinaga-spec
        // refuses the same specification (its gate vector
        // `given-condition-other-given`). A given that no match and no
        // condition uses is still allowed (jinaga/jinaga-spec#60).
        //
        // Before the feeds carried the condition, this specification was
        // accepted, and a replica that synced through its feeds never received
        // an `Opened` (jinaga/jinaga.js#449).
        expect(() => parseSpecification(`
            (p1: Root [
                !E {
                    op: Opened [
                        op->root: Root = p1
                    ]
                }
            ], p2: Channel) {
                t: Task [
                    t->channel: Channel = p2
                ]
            }`)).toThrow(DisconnectedSpecificationError);
    });

    it("allows a condition on a given that a match joins", () => {
        expect(() => parseSpecification(`
            (p1: Root [
                !E {
                    op: Opened [
                        op->root: Root = p1
                    ]
                }
            ], p2: Channel) {
                t: Task [
                    t->channel: Channel = p2
                    t->root: Root = p1
                ]
            }`)).not.toThrow();
    });

    it("loads a distribution rule whose share specification is disconnected", () => {
        // A read is cut into the feeds its reader asked for, so a product
        // among them refuses the read, above. A rule asks for no feed: it
        // establishes the ones it can serve, and denies a reader whose feed is
        // not among them. So the loader's check of a rule has no connectivity
        // clause (jinaga-spec's `Rule.check`), and the products of its cut are
        // dropped (`Rule.feeds`) rather than refusing the rule. Here every
        // feed of the cut holds both chains, so the rule loads and shares
        // nothing. See `test/distribution/ruleRefusalSpec.ts` for the rules
        // this turns around that do share something.
        const rules = DistributionRules.loadFromDescription(`
            distribution {
                share ${disconnectedProduct}
                with (user: Jinaga.User) {
                } => user
            }`).rules;

        expect(rules).toHaveLength(1);
        expect(rules[0].feeds).toHaveLength(0);
    });
});

describe("A given that no match uses", () => {
    // The maintainer's decision of 2026-11-23 (jinaga/jinaga-spec#60): a given
    // that no match uses is allowed. A given binds one fact rather than a set
    // of rows, so it is a parameter of the query and never a factor of a
    // product. jinaga-spec's `asFeed` takes only the givens the matches use as
    // a feed's givens, and its `isConnected` counts only those.
    //
    // Each case is checked twice over: that the parser accepts the text, and
    // that the check itself accepts the specification. A parse-time refusal and
    // a refusal from the check are two different regressions, and either one
    // keeps a replica from loading rules it must load.

    it("allows a lone given no match uses", () => {
        const spec = parseSpecification(`(p1: R) { } => p1`);
        expect(() => detectDisconnectedSpecification(spec)).not.toThrow();
    });

    it("allows a second given no match uses, where there are no matches", () => {
        // The shape of the `with` principal of a multi-given distribution
        // share rule.
        const spec = parseSpecification(`(p1: R, p2: A) { } => p2`);
        expect(() => detectDisconnectedSpecification(spec)).not.toThrow();
    });

    it("allows a given no match uses beside a match that uses another", () => {
        const spec = parseSpecification(`(p1: R, p2: A) { u: A [ u->r: R = p1 ] } => u`);
        expect(() => detectDisconnectedSpecification(spec)).not.toThrow();
    });

    it("loads a multi-given share rule whose principal uses one of its givens", () => {
        // `describeDistributionRules` to `loadFromDescription` is how a
        // replicator receives its rules, so a `with` principal that this check
        // refuses makes a shipped and legal rule unloadable. A multi-given
        // share rule has no other principal available: projecting one of its
        // givens is the shape, and joining through a fact would change the
        // rule's meaning.
        expect(() => DistributionRules.loadFromDescription(`
            distribution {
                share (blog: Blog, author: Jinaga.User) {
                    post: Post [
                        post->blog: Blog = blog
                    ]
                    comment: Comment [
                        comment->post: Post = post
                        comment->author: Jinaga.User = author
                    ]
                } => comment
                with (blog: Blog, author: Jinaga.User) {
                } => author
            }`)).not.toThrow();
    });
});

describe("The refusal of a feed that a condition on a given makes a product", () => {
    // A condition that reads a given and no match is checked on a gate match
    // bound to that given, a label the author never wrote. The refusal must
    // name only the labels the author wrote, and say what to change for the
    // shape it refuses. Following that advice must give a specification that
    // is accepted.

    function refusal(text: string): string {
        try {
            parseSpecification(text);
        }
        catch (error) {
            expect(error).toBeInstanceOf(DisconnectedSpecificationError);
            return (error as Error).message;
        }
        throw new Error("The specification was accepted.");
    }

    /** The labels a specification's text declares: every `name: Type` not reached by a role. */
    function declaredLabels(text: string): string[] {
        return [...text.matchAll(/(?<![>\w])(\w+):\s*[\w.]+/g)].map(m => m[1]);
    }

    /** The labels the refusal lists in its subgraphs. */
    function listedLabels(message: string): string[] {
        return [...message.matchAll(/'(\w+):[\w.]+'/g)].map(m => m[1]);
    }

    /** The paths the refusal offers in place of a given, such as `'a->channel'`. */
    function offeredPaths(message: string): string[] {
        return [...message.matchAll(/'(\w+(?:->\w+)+)'/g)].map(m => m[1]);
    }

    /** The givens the refusal names, such as `the given 'h'`. */
    function namedGivens(message: string): string[] {
        return [...new Set([...message.matchAll(/given '(\w+)'/g)].map(m => m[1]))].sort();
    }

    function expectOnlyWrittenLabels(text: string, message: string) {
        const declared = declaredLabels(text);
        const listed = listedLabels(message);
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.filter(label => !declared.includes(label))).toEqual([]);
    }

    it("names the given no match joins, and offers no path through a match", () => {
        const text = `
            (p1: Root [
                !E {
                    op: Opened [
                        op->root: Root = p1
                    ]
                }
            ], p2: Channel) {
                t: Task [
                    t->channel: Channel = p2
                ]
            } => t`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        expect(message).toContain("'p1'");
        expect(offeredPaths(message)).toEqual([]);
    });

    it("names a given used only inside another condition, and offers no path through a match", () => {
        const text = `
            (g: Group [
                !E {
                    d: Close [
                        d->group: Group = g
                    ]
                }
            ], h: Channel) {
                a: Item [
                    a->channel: Channel = h
                    !E {
                        x: Tag [
                            x->item: Item = a
                            x->group: Group = g
                        ]
                    }
                ]
            } => a`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        expect(message).toContain("'g'");
        expect(offeredPaths(message)).toEqual([]);
    });

    it("offers, for two conditioned givens one match joins, the paths of that match", () => {
        const text = `
            (g: Group [
                !E {
                    d: Close [
                        d->group: Group = g
                    ]
                }
            ], h: Channel [
                !E {
                    m: Mute [
                        m->channel: Channel = h
                    ]
                }
            ]) {
                a: Item [
                    a->group: Group = g
                    a->channel: Channel = h
                ]
            } => a`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        // The paths `a` reaches each given by, from its own path conditions.
        expect(offeredPaths(message).sort()).toEqual(["a->channel", "a->group"]);

        // Following the advice for the mute is accepted.
        expect(() => parseSpecification(`
            (g: Group [
                !E {
                    d: Close [
                        d->group: Group = g
                    ]
                }
            ], h: Channel) {
                a: Item [
                    a->group: Group = g
                    a->channel: Channel = h
                    !E {
                        m: Mute [
                            m->channel: Channel = a->channel: Channel
                        ]
                    }
                ]
            } => a`)).not.toThrow();
    });

    it("offers the paths of the joining match when no given has a condition", () => {
        // The freeze and the archive each read one given and no match, so
        // each is checked on its given, and only the plan joins the two.
        const text = `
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
                ]
            } => t`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        expect(offeredPaths(message).sort()).toEqual(["l->project", "l->sprint"]);

        expect(() => parseSpecification(`
            (p: Project, s: Sprint) {
                l: Plan [
                    l->project: Project = p
                    l->sprint: Sprint = s
                    !E {
                        f: Freeze [
                            f->sprint: Sprint = l->sprint: Sprint
                        ]
                    }
                ]
                t: Task [
                    t->project: Project = p
                    !E {
                        a: Archive [
                            a->project: Project = p
                        ]
                    }
                ]
            } => t`)).not.toThrow();
    });

    it("names the written labels, and offers no path, when no condition reads only a given", () => {
        // `c`'s negative condition is cut before `x` joins `c` to `u`.
        const text = `
            (p1: R, p2: A) {
                u: A [
                    u->a: A = p2
                ]
                c: A [
                    c->r: R = p1
                    !E {
                        e: E [
                            e->c: A = c
                        ]
                    }
                ]
                x: B [
                    x->c: A = c
                    x->u: A = u
                ]
            } => x`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        expect(offeredPaths(message)).toEqual([]);
    });

    it("names the given that no match joins, not the first given with a condition", () => {
        // `a` joins `g`, and nothing joins `h`, which only the mute reads.
        const text = `
            (g: Group [
                !E {
                    d: Close [
                        d->group: Group = g
                    ]
                }
            ], h: Channel [
                !E {
                    m: Mute [
                        m->channel: Channel = h
                    ]
                }
            ]) {
                a: Item [
                    a->group: Group = g
                ]
            } => a`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        expect(namedGivens(message)).toEqual(["h"]);
        expect(offeredPaths(message)).toEqual([]);
    });

    it("names the given a condition reads, not the given its condition is written on", () => {
        // The condition is written on `h`, but reads only `g`, which no match joins.
        const text = `
            (g: G, h: H [
                !E {
                    b: B [
                        b->g: G = g
                    ]
                }
            ]) {
                z: D [
                    z->h: H = h
                ]
            } => z`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        expect(listedLabels(message)).toContain("b");
        expect(namedGivens(message)).toEqual(["g"]);
        expect(offeredPaths(message)).toEqual([]);
    });

    it("offers paths through the joining match, not through a match that only names a given", () => {
        // `given` and `given2` stand for `p` and `s`; only `l` joins the two.
        const text = `
            (p: Project, s: Sprint) {
                given: Project [
                    given = p
                    !E {
                        a: Archive [
                            a->project: Project = p
                        ]
                    }
                ]
                given2: Sprint [
                    given2 = s
                    !E {
                        f: Freeze [
                            f->sprint: Sprint = s
                        ]
                    }
                ]
                l: Plan [
                    l->project: Project = given
                    l->sprint: Sprint = given2
                ]
                t: Task [
                    t->project: Project = given
                    !E {
                        d: Done [
                            d->task: Task = t
                        ]
                    }
                ]
            } => t`;
        const message = refusal(text);

        expectOnlyWrittenLabels(text, message);
        expect(namedGivens(message)).toEqual(["p", "s"]);
        expect(offeredPaths(message).sort()).toEqual(["l->project", "l->sprint"]);

        // Following the advice for both conditions is accepted.
        expect(() => parseSpecification(`
            (p: Project, s: Sprint) {
                given: Project [
                    given = p
                ]
                given2: Sprint [
                    given2 = s
                ]
                l: Plan [
                    l->project: Project = given
                    l->sprint: Sprint = given2
                    !E {
                        a: Archive [
                            a->project: Project = l->project: Project
                        ]
                    }
                    !E {
                        f: Freeze [
                            f->sprint: Sprint = l->sprint: Sprint
                        ]
                    }
                ]
                t: Task [
                    t->project: Project = given
                    !E {
                        d: Done [
                            d->task: Task = t
                        ]
                    }
                ]
            } => t`)).not.toThrow();
    });
});

describe("The refusal of a feed that the matches it carries leave a product", () => {
    // The feed of a negative condition carries the match the condition is
    // written on, the matches that match names, and its grants. A match that
    // joins those chains is in the feed only if the holder names it.

    function refusal(text: string): string {
        try {
            parseSpecification(text);
        }
        catch (error) {
            expect(error).toBeInstanceOf(DisconnectedSpecificationError);
            return (error as Error).message;
        }
        throw new Error("The specification was accepted.");
    }

    /** The team alerts of vector `own-paths-team-alerts`, with matches written before and after the alert. */
    function teamAlerts(before: string, after: string, alert = "m->team: Team = t"): string {
        return `
            (o: Organization, u: User) {
                p: Project [ p->organization: Organization = o ]
                t: Team [ t->lead: User = u ]
                ${before}
                m: Alert [
                    ${alert}
                    !E { d: Resolution [ d->alert: Alert = m  d->project: Project = p ] }
                    !E { c: Retraction [ c->alert: Alert = m ] }
                ]
                ${after}
            } => m`;
    }

    it("offers a path condition through the joining match, and the rewrite is accepted", () => {
        const assignment = "z: Assignment [ z->team: Team = t  z->project: Project = p ]";
        const message = refusal(teamAlerts(assignment, ""));

        expect(message).toContain("'z' joins them, and 'm' does not name it.");
        const offered = [...message.matchAll(/the path condition '([^']+)'/g)].map(m => m[1]);
        expect(offered).toEqual(["m->team: Team = z->team: Team"]);

        // Following the advice: add the offered condition to the alert.
        expect(() => parseSpecification(teamAlerts(assignment, "", `m->team: Team = t\n${offered[0]}`))).not.toThrow();
    });

    it("says the joining match names the holder, and offers no path", () => {
        const message = refusal(teamAlerts("", "z: Assignment [ z->alert: Alert = m  z->project: Project = p ]"));

        expect(message).toContain("'z' joins them, but it is written after 'm' and names it, so 'm' cannot name it.");
        expect(message).toContain("Join them with a match written before 'm' that does not name it");
        expect(message).not.toContain("the path condition '");
    });

    it("says the joining match is written after the holder, and offers no path", () => {
        const message = refusal(teamAlerts("", "z: Assignment [ z->team: Team = t  z->project: Project = p ]"));

        expect(message).toContain("'z' joins them, but it is written after 'm', so 'm' cannot name it.");
        expect(message).not.toContain("the path condition '");
    });
});

describe("The refusal of a child specification", () => {
    it("names a label the child declares twice as the author wrote it", () => {
        // The check reads the child renamed apart, where the second 'd' is
        // 'd2'. The refusal reads the labels a child declares too, so it
        // names both as 'd'.
        let message = "";
        try {
            parseSpecification(`
                (g0: A, g1: B) { } => {
                    c = {
                        x: X [ x->b: B = g1  !E { d: D [ d->x: X = x ] } ]
                        y: Y [ y->a: A = g0  !E { d: D [ d->y: Y = y ] } ]
                    } => x
                }`);
        }
        catch (error) {
            expect(error).toBeInstanceOf(DisconnectedSpecificationError);
            message = (error as Error).message;
        }
        expect(message).toContain("Subgraph 1: ['x:X', 'g1:B', 'd:D']; Subgraph 2: ['y:Y', 'g0:A', 'd:D']");
    });
});
