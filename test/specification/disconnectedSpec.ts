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

    it("refuses a distribution rule whose share specification is disconnected", () => {
        // The rule set is refused where it is parsed, rather than later when a
        // feed is built from it.
        expect(() => DistributionRules.loadFromDescription(`
            distribution {
                share ${disconnectedProduct}
                with (user: Jinaga.User) {
                } => user
            }`)).toThrow(DisconnectedSpecificationError);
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
