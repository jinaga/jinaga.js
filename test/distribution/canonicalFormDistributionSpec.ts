import { DistributionEngine, DistributionResult, DistributionRules, FactEnvelope, FactReference, MemoryStore, Specification, SpecificationParser, buildFeeds } from "@src";

// DistributionEngine decides whether a rule covers a reader's feed by
// jinaga-spec's canonical forms (#479): a feed is covered when it has the
// canonical form of one of the rule's feeds, and the rule's user query names
// the reader under an assignment of givens that a correspondence of the two
// forms fixes. Each case below is a jinaga-spec vector at the pinned commit
// (`conformance/jinaga-spec.ref`): its rules, its proof and the facts its
// steps save, each fact's hash its id. Each read's expectation is the
// reference fact reader's distribution decision on the same input
// (`Policy.distributes`, `ports/typescript/content-store.ts`).

/** A fact as a vector writes it: its id, its type, and its predecessors' roles and ids. */
type Fact = [number, string, [string, number][]];

interface Rule {
  share: string;
  user: string | null;
}

const rule = (share: string, user: string | null): Rule => ({ share, user });

function parse(text: string): Specification {
  const parser = new SpecificationParser(text);
  parser.skipWhitespace();
  return parser.parseSpecification();
}

/**
 * The whole decision, not only its `type`, so that a test of a refusal can
 * assert the denial code the engine reached it by. A refusal of the reader the
 * rule's user query excludes is `principal-excluded`; one reached because no
 * rule covered the feed at all is `no-matching-rule`, and the two say different
 * things about whether the engine compared what it was meant to compare.
 */
async function decide(rules: Rule[], proof: string, facts: Fact[], givens: number[], reader: number | null,
  feedsOf: (specification: Specification) => Specification[] = buildFeeds): Promise<DistributionResult> {
  const types = new Map(facts.map(([id, type]) => [id, type]));
  const ref = (id: number): FactReference => ({ type: types.get(id)!, hash: String(id) });
  const envelopes: FactEnvelope[] = facts.map(([id, type, predecessors]) => {
    const byRole: { [role: string]: FactReference | FactReference[] } = {};
    for (const [role, p] of predecessors) {
      const existing = byRole[role];
      byRole[role] = existing === undefined ? ref(p) : [existing, ref(p)].flat();
    }
    return { fact: { type, hash: String(id), predecessors: byRole, fields: {} }, signatures: [] };
  });
  const store = new MemoryStore();
  await store.save(envelopes);
  const distribution = rules.reduce(
    (d, r) => DistributionRules.combine(d, parse(r.share), r.user === null ? null : parse(r.user)),
    DistributionRules.empty);
  const engine = new DistributionEngine(distribution, store);
  const specification = parse(proof);
  const namedStart = Object.fromEntries(specification.given.map((g, i) => [g.label.name, ref(givens[i])]));
  const user = reader === null ? null : ref(reader);
  return await engine.canDistributeToAll(feedsOf(specification), namedStart, user);
}

describe("distribution by canonical forms", () => {
  // fact-read/reordered-matches: The rule shares a group's members and
  // documents, members first, with the group's members. Alice reads them with
  // the documents first. The canonical forms are equal: she reads the plan
  // with her membership; Eve is refused. jinaga.js numbers facts in the order
  // it walks them (jinaga/jinaga.js#362).
  describe("reordered-matches", () => {
    const rules = [
      rule(`
        (g: Group) {
            m: Member [
                m->group: Group = g
            ]
            d: Document [
                d->group: Group = g
            ]
        } => {
            doc = d
            mem = m
        }`,
        `
        (g: Group) {
            m: Member [
                m->group: Group = g
                !E {
                    r: Removal [
                        r->member: Member = m
                        !E {
                            s: Restore [
                                s->removal: Removal = r
                            ]
                        }
                    ]
                }
            ]
            u: Jinaga.User [
                u = m->user: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g: Group) {
          d: Document [
              d->group: Group = g
          ]
          m: Member [
              m->group: Group = g
          ]
      } => {
          doc = d
          mem = m
      }`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [10, "Document", [["group", 1]]]
    ];
    it("admits reader 100 with givens [1]", async () => {
      expect((await decide(rules, proof, facts, [1], 100)).type).toBe("success");
    });
    it("refuses reader 102 with givens [1]", async () => {
      expect((await decide(rules, proof, facts, [1], 102)).type).toBe("failure");
    });
  });

  // fact-read/feeds-of-another-order: the rule shares a group's documents'
  // comments not hidden beside their tags not removed, comments first, with
  // the group's members; Alice reads the same, tags first. This case decides
  // only the feed that keeps both negative conditions, which has the canonical
  // form of the rule's written in the other order (#362), and it stays because
  // it isolates canonical comparison from feed construction: it is the one
  // feed of this read whose decision does not depend on where `buildFeeds`
  // cuts an excluding feed. The whole read is decided below.
  describe("feeds-of-another-order, the feed that keeps both negative conditions", () => {
    const rules = [
      rule(`
        (g: Group) {
            d: Document [
                d->group: Group = g
            ]
            c: Comment [
                c->doc: Document = d
                !E {
                    h: Hidden [
                        h->comment: Comment = c
                    ]
                }
            ]
            t: Tag [
                t->doc: Document = d
                !E {
                    x: Removed [
                        x->tag: Tag = t
                    ]
                }
            ]
        } => {
            comment = c
            tag = t
        }`,
        `
        (g: Group) {
            m: Member [
                m->group: Group = g
                !E {
                    r: Removal [
                        r->member: Member = m
                        !E {
                            s: Restore [
                                s->removal: Removal = r
                            ]
                        }
                    ]
                }
            ]
            u: Jinaga.User [
                u = m->user: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g: Group) {
          d: Document [
              d->group: Group = g
          ]
          t: Tag [
              t->doc: Document = d
              !E {
                  x: Removed [
                      x->tag: Tag = t
                  ]
              }
          ]
          c: Comment [
              c->doc: Document = d
              !E {
                  h: Hidden [
                      h->comment: Comment = c
                  ]
              }
          ]
      } => {
          comment = c
          tag = t
      }`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [10, "Document", [["group", 1]]]
    ];
    // The feed that matches no Removed and no Hidden fact keeps both conditions.
    const bothConditions = (specification: Specification) => buildFeeds(specification)
      .filter(feed => feed.matches.every(m => m.unknown.type !== "Removed" && m.unknown.type !== "Hidden"));
    it("decides one feed", () => {
      expect(bothConditions(parse(proof))).toHaveLength(1);
    });
    it("admits reader 100 with givens [1]", async () => {
      expect((await decide(rules, proof, facts, [1], 100, bothConditions)).type).toBe("success");
    });
    it("refuses reader 102 with givens [1]", async () => {
      expect((await decide(rules, proof, facts, [1], 102, bothConditions)).type).toBe("failure");
    });
  });

  // fact-read/feeds-of-another-order, every feed of the read. Each excluding
  // feed is cut at the match its condition is written on (#496), so the feed
  // that stops at a hidden comment carries the tag it was written beside and
  // the feed that stops at a removed tag carries the comment, whichever order
  // the matches appear in. Each of Alice's feeds then has the canonical form
  // of one of the rule's, so she is served, and Eve is refused by the rule's
  // user query rather than for want of a rule. Cut at the whole feed built so
  // far, in written order, the two orders' feeds differed: Alice and Eve were
  // both refused `no-matching-rule`.
  describe("feeds-of-another-order, the whole read", () => {
    const rules = [
      rule(`
        (g: Group) {
            d: Document [
                d->group: Group = g
            ]
            c: Comment [
                c->doc: Document = d
                !E {
                    h: Hidden [
                        h->comment: Comment = c
                    ]
                }
            ]
            t: Tag [
                t->doc: Document = d
                !E {
                    x: Removed [
                        x->tag: Tag = t
                    ]
                }
            ]
        } => {
            comment = c
            tag = t
        }`,
        `
        (g: Group) {
            m: Member [
                m->group: Group = g
                !E {
                    r: Removal [
                        r->member: Member = m
                        !E {
                            s: Restore [
                                s->removal: Removal = r
                            ]
                        }
                    ]
                }
            ]
            u: Jinaga.User [
                u = m->user: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g: Group) {
          d: Document [
              d->group: Group = g
          ]
          t: Tag [
              t->doc: Document = d
              !E {
                  x: Removed [
                      x->tag: Tag = t
                  ]
              }
          ]
          c: Comment [
              c->doc: Document = d
              !E {
                  h: Hidden [
                      h->comment: Comment = c
                  ]
              }
          ]
      } => {
          comment = c
          tag = t
      }`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [10, "Document", [["group", 1]]]
    ];
    it("decides more than the one feed that keeps both negative conditions", () => {
      expect(buildFeeds(parse(proof)).length).toBeGreaterThan(1);
    });
    it("admits reader 100 with givens [1]", async () => {
      expect((await decide(rules, proof, facts, [1], 100)).type).toBe("success");
    });
    it("refuses reader 102 with givens [1] as principal-excluded", async () => {
      expect(await decide(rules, proof, facts, [1], 102)).toMatchObject({
        type: "failure",
        code: "principal-excluded"
      });
    });
  });

  // fact-read/swapped-givens: `(a: Group, b: Group) { d: Document [d->primary:
  // Group = a, d->secondary: Group = b] } => d`, under a rule with the same
  // share specification shared with the owner of `a`. Alice owns group 4 and
  // Mallory group 5: Alice reads the document primary in 4 and secondary in 5;
  // Mallory is refused. jinaga.js admits her through the swapped assignment
  // (jinaga/jinaga.js#477).
  describe("swapped-givens", () => {
    const rules = [
      rule(`
        (a: Group, b: Group) {
            d: Document [
                d->primary: Group = a
                d->secondary: Group = b
            ]
        } => d`,
        `
        (a: Group, b: Group) {
            u: Jinaga.User [
                u = a->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (a: Group, b: Group) {
          d: Document [
              d->primary: Group = a
              d->secondary: Group = b
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]],
      [6, "Archive", [["group", 4]]],
      [16, "Document", [["group", 4], ["archive", 6]]],
      [17, "Document", [["group", 5], ["archive", 6]]]
    ];
    it("admits reader 100 with givens [4,5]", async () => {
      expect((await decide(rules, proof, facts, [4,5], 100)).type).toBe("success");
    });
    it("refuses reader 101 with givens [4,5]", async () => {
      expect((await decide(rules, proof, facts, [4,5], 101)).type).toBe("failure");
    });
  });

  // fact-read/swapped-rule-givens: the rule shares, with the members of `a`, a
  // pair of groups `a` and `b` and a document of each that is not deleted. Its
  // feed that stops at `x`'s deletion and its feed that stops at `y`'s are one
  // feed with `a` and `b` swapped, so each is a rule feed in its own right. The
  // reader asks for the deletions of the documents of `g1` paired with `g2`,
  // `g1` group 1 and `g2` group 2. Under the first rule feed `g1` takes `a`, so
  // the user query names Alice, a member of group 1; under the second `g1`
  // takes `b`, so `a` is group 2 and the query names Mallory. Both are served,
  // and Eve is refused. Before each excluding feed was cut at the match its
  // condition is written on (#496), Mallory was refused.
  describe("swapped-rule-givens", () => {
    const rules = [
      rule(`
        (a: Group, b: Group) {
            p: Pair [
                p->group: Group = a
                p->group: Group = b
            ]
            x: Document [
                x->pair: Pair = p
                x->group: Group = a
                !E {
                    dx: Deleted [
                        dx->document: Document = x
                    ]
                }
            ]
            y: Document [
                y->pair: Pair = p
                y->group: Group = b
                !E {
                    dy: Deleted [
                        dy->document: Document = y
                    ]
                }
            ]
        } => x`,
        `
        (a: Group, b: Group) {
            m: Member [
                m->group: Group = a
                !E {
                    r: Removal [
                        r->member: Member = m
                        !E {
                            s: Restore [
                                s->removal: Removal = r
                            ]
                        }
                    ]
                }
            ]
            u: Jinaga.User [
                u = m->user: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g1: Group, g2: Group) {
          q: Pair [
              q->group: Group = g1
              q->group: Group = g2
          ]
          z: Document [
              z->pair: Pair = q
              z->group: Group = g1
          ]
          d: Deleted [
              d->document: Document = z
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [60, "Pair", [["group", 1], ["group", 2]]],
      [61, "Document", [["pair", 60], ["group", 1]]],
      [62, "Deleted", [["document", 61]]]
    ];
    it("admits reader 100 with givens [1,2]", async () => {
      expect((await decide(rules, proof, facts, [1, 2], 100)).type).toBe("success");
    });
    it("admits reader 101 with givens [1,2]", async () => {
      expect((await decide(rules, proof, facts, [1, 2], 101)).type).toBe("success");
    });
    it("refuses reader 102 with givens [1,2] as principal-excluded", async () => {
      expect(await decide(rules, proof, facts, [1, 2], 102)).toMatchObject({
        type: "failure",
        code: "principal-excluded"
      });
    });
  });

  // fact-read/given-named-twice: The rule shares, with the owner of `b`, the
  // comments in `b` on documents primary in `a` and not flagged in `b`; the
  // proof puts the comment in a third group `c`. jinaga.js's skeletons are
  // equal, but the canonical forms are not: the proof's feed uses three
  // givens, the rule's two. So Alice, the owner of group 4, is refused the
  // comments of group 8. The rule's own specification is admitted
  // (`comments-in-the-shared-group`).
  describe("given-named-twice", () => {
    const rules = [
      rule(`
        (a: Group, b: Group) {
            d: Document [
                d->primary: Group = a
                !E {
                    x: Flag [
                        x->document: Document = d
                        x->group: Group = b
                    ]
                }
            ]
            e: Comment [
                e->doc: Document = d
                e->group: Group = b
            ]
        } => e`,
        `
        (a: Group, b: Group) {
            u: Jinaga.User [
                u = b->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (a: Group, b: Group, c: Group) {
          d: Document [
              d->primary: Group = a
              !E {
                  x: Flag [
                      x->document: Document = d
                      x->group: Group = b
                  ]
              }
          ]
          e: Comment [
              e->doc: Document = d
              e->group: Group = c
          ]
      } => e`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [8, "Group", [["owner", 101]]],
      [18, "Document", [["primary", 5]]],
      [25, "Comment", [["doc", 18], ["group", 8]]],
      [26, "Comment", [["doc", 18], ["group", 4]]]
    ];
    it("refuses reader 100 with givens [5,4,8]", async () => {
      expect((await decide(rules, proof, facts, [5,4,8], 100)).type).toBe("failure");
    });
    it("refuses reader 101 with givens [5,4,8]", async () => {
      expect((await decide(rules, proof, facts, [5,4,8], 101)).type).toBe("failure");
    });
  });

  // fact-read/comments-in-the-shared-group: The rule's own specification, with
  // the comment in `b`, group 4: Alice, its owner, reads her comment; Mallory
  // is refused.
  describe("comments-in-the-shared-group", () => {
    const rules = [
      rule(`
        (a: Group, b: Group) {
            d: Document [
                d->primary: Group = a
                !E {
                    x: Flag [
                        x->document: Document = d
                        x->group: Group = b
                    ]
                }
            ]
            e: Comment [
                e->doc: Document = d
                e->group: Group = b
            ]
        } => e`,
        `
        (a: Group, b: Group) {
            u: Jinaga.User [
                u = b->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (a: Group, b: Group) {
          d: Document [
              d->primary: Group = a
              !E {
                  x: Flag [
                      x->document: Document = d
                      x->group: Group = b
                  ]
              }
          ]
          e: Comment [
              e->doc: Document = d
              e->group: Group = b
          ]
      } => e`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [8, "Group", [["owner", 101]]],
      [18, "Document", [["primary", 5]]],
      [25, "Comment", [["doc", 18], ["group", 8]]],
      [26, "Comment", [["doc", 18], ["group", 4]]]
    ];
    it("admits reader 100 with givens [5,4]", async () => {
      expect((await decide(rules, proof, facts, [5,4], 100)).type).toBe("success");
    });
    it("refuses reader 101 with givens [5,4]", async () => {
      expect((await decide(rules, proof, facts, [5,4], 101)).type).toBe("failure");
    });
  });

  // fact-read/merged-under-the-alias-rule: The rule shares a group's documents
  // in one of its archives, written with `e = d` after a path
  // (`archivedDocuments`). Alice's proof merges `e` into `d` by hand: `(g:
  // Group) { d: Document [d->group: Group = g, d->archive: Archive->group:
  // Group = g] } => d`. The canonical forms are equal, so she reads group 4's
  // document in its archive; Mallory is refused. jinaga.js keeps a separate
  // fact for `e`, and refuses Alice.
  describe("merged-under-the-alias-rule", () => {
    const rules = [
      rule(`
        (g: Group) {
            d: Document [
                d->group: Group = g
            ]
            e: Document [
                e->archive: Archive->group: Group = g
                e = d
            ]
        } => e`,
        `
        (g: Group) {
            u: Jinaga.User [
                u = g->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g: Group) {
          d: Document [
              d->group: Group = g
              d->archive: Archive->group: Group = g
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]],
      [6, "Archive", [["group", 4]]],
      [16, "Document", [["group", 4], ["archive", 6]]],
      [17, "Document", [["group", 5], ["archive", 6]]]
    ];
    it("admits reader 100 with givens [4]", async () => {
      expect((await decide(rules, proof, facts, [4], 100)).type).toBe("success");
    });
    it("refuses reader 101 with givens [4]", async () => {
      expect((await decide(rules, proof, facts, [4], 101)).type).toBe("failure");
    });
  });

  // fact-read/alias-under-the-merged-rule: `merged-under-the-alias-rule` the
  // other way round: the rule is the hand-merged form, and Alice reads with `e
  // = d` after a path. She is served; Mallory is refused.
  describe("alias-under-the-merged-rule", () => {
    const rules = [
      rule(`
        (g: Group) {
            d: Document [
                d->group: Group = g
                d->archive: Archive->group: Group = g
            ]
        } => d`,
        `
        (g: Group) {
            u: Jinaga.User [
                u = g->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g: Group) {
          d: Document [
              d->group: Group = g
          ]
          e: Document [
              e->archive: Archive->group: Group = g
              e = d
          ]
      } => e`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]],
      [6, "Archive", [["group", 4]]],
      [16, "Document", [["group", 4], ["archive", 6]]],
      [17, "Document", [["group", 5], ["archive", 6]]]
    ];
    it("admits reader 100 with givens [4]", async () => {
      expect((await decide(rules, proof, facts, [4], 100)).type).toBe("success");
    });
    it("refuses reader 101 with givens [4]", async () => {
      expect((await decide(rules, proof, facts, [4], 101)).type).toBe("failure");
    });
  });

  // fact-read/dropped-identity: The rule shares a group's documents that are
  // in one of its archives (`e = d`) with the group's owner. Alice's proof
  // drops `e = d`, and would return Mallory's document of group 5 in group 4's
  // archive: its canonical form is not the rule's, so she is refused.
  // jinaga.js drops `e = d` from the skeleton, and admits her
  // (jinaga/jinaga.js#478). The rule's own specification is admitted
  // (`archived-documents`).
  describe("dropped-identity", () => {
    const rules = [
      rule(`
        (g: Group) {
            d: Document [
                d->group: Group = g
            ]
            e: Document [
                e->archive: Archive->group: Group = g
                e = d
            ]
        } => e`,
        `
        (g: Group) {
            u: Jinaga.User [
                u = g->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g: Group) {
          d: Document [
              d->group: Group = g
          ]
          e: Document [
              e->archive: Archive->group: Group = g
          ]
      } => e`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]],
      [6, "Archive", [["group", 4]]],
      [16, "Document", [["group", 4], ["archive", 6]]],
      [17, "Document", [["group", 5], ["archive", 6]]]
    ];
    it("refuses reader 100 with givens [4]", async () => {
      expect((await decide(rules, proof, facts, [4], 100)).type).toBe("failure");
    });
  });

  // fact-read/alias-beside-members: The rule shares a document's group's
  // members with them: `(d: Document) { m: Member [m->group: Group = d->group:
  // Group] } => m`, whose feed's tuple is `[m]`. Alice's proof writes the
  // document again beside the members, `(d: Document) { x: Document [x = d] m:
  // Member [m->group: Group = x->group: Group] } => m`: its feed's tuple holds
  // the document, which the rule's does not, so the canonical forms differ and
  // she is refused, though her projection names only `m`. jinaga.js's
  // skeletons are equal, and it admits the feed.
  describe("alias-beside-members", () => {
    const rules = [
      rule(`
        (d: Document) {
            m: Member [
                m->group: Group = d->group: Group
            ]
        } => m`,
        `
        (d: Document) {
            m: Member [
                m->group: Group = d->group: Group
                !E {
                    r: Removal [
                        r->member: Member = m
                        !E {
                            s: Restore [
                                s->removal: Removal = r
                            ]
                        }
                    ]
                }
            ]
            u: Jinaga.User [
                u = m->user: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (d: Document) {
          x: Document [
              x = d
          ]
          m: Member [
              m->group: Group = x->group: Group
          ]
      } => m`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [10, "Document", [["group", 1]]]
    ];
    it("refuses reader 100 with givens [10]", async () => {
      expect((await decide(rules, proof, facts, [10], 100)).type).toBe("failure");
    });
  });

  // fact-read/sub-feed-not-covered: The only rule shares the authors of a
  // group's documents. The proof's feed, the group's documents, is a sub-feed
  // of it (jinaga.js's `skeletonContains`), but its canonical form is not the
  // rule feed's: Alice is refused. Equality only.
  describe("sub-feed-not-covered", () => {
    const rules = [
      rule(`
        (g: Group) {
            d: Document [
                d->group: Group = g
            ]
            a: Jinaga.User [
                a = d->author: Jinaga.User
            ]
        } => a`,
        `
        (g: Group) {
            m: Member [
                m->group: Group = g
                !E {
                    r: Removal [
                        r->member: Member = m
                        !E {
                            s: Restore [
                                s->removal: Removal = r
                            ]
                        }
                    ]
                }
            ]
            u: Jinaga.User [
                u = m->user: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g: Group) {
          d: Document [
              d->group: Group = g
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [10, "Document", [["group", 1]]]
    ];
    it("refuses reader 100 with givens [1]", async () => {
      expect((await decide(rules, proof, facts, [1], 100)).type).toBe("failure");
    });
  });

  // content/symmetric-givens: `(a: Group, b: Group) { d: Document [d->group:
  // Group = a, d->group: Group = b] } => d`, under a rule with the same share
  // specification shared with the owner of `a`. Swapping the givens gives the
  // same canonical form, so both assignments correspond: with groups 5 and 4,
  // the rule names Mallory, who owns 5, and, under the swapped assignment,
  // Alice, who owns 4. Both read the document; Eve is refused.
  describe("symmetric-givens", () => {
    const rules = [
      rule(`
        (a: Group, b: Group) {
            d: Document [
                d->group: Group = a
                d->group: Group = b
            ]
        } => d`,
        `
        (a: Group, b: Group) {
            u: Jinaga.User [
                u = a->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (a: Group, b: Group) {
          d: Document [
              d->group: Group = a
              d->group: Group = b
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]],
      [6, "Archive", [["group", 4]]],
      [16, "Document", [["group", 4], ["archive", 6]]],
      [17, "Document", [["group", 5], ["archive", 6]]],
      [23, "Document", [["group", 4], ["group", 5]]]
    ];
    it("admits reader 100 with givens [5,4]", async () => {
      expect((await decide(rules, proof, facts, [5,4], 100)).type).toBe("success");
    });
    it("admits reader 101 with givens [5,4]", async () => {
      expect((await decide(rules, proof, facts, [5,4], 101)).type).toBe("success");
    });
    it("refuses reader 102 with givens [5,4]", async () => {
      expect((await decide(rules, proof, facts, [5,4], 102)).type).toBe("failure");
    });
  });

  // fact-read/tied-givens-second-correspondence: The rule `groupPair`, `(a:
  // Group, b: Group) { p: Pair [p->group: Group = a, p->group: Group = b] } =>
  // p`, shared with the members of `a`. A pair of groups A and B is saved, and
  // Alice, a member of A, reads the same feed with its givens named otherwise,
  // `g1` as B and `g2` as A. Two correspondences relate the feed to the
  // rule's, in this order: `g1` as `a`, which reads the members of B, and `g1`
  // as `b`, which reads those of A. Only the second names Alice, so she is
  // served, and only because every correspondence is tried, not the first
  // (jinaga-spec#134); Eve is refused.
  describe("tied-givens-second-correspondence", () => {
    const rules = [
      rule(`
        (a: Group, b: Group) {
            p: Pair [
                p->group: Group = a
                p->group: Group = b
            ]
        } => p`,
        `
        (a: Group, b: Group) {
            m: Member [
                m->group: Group = a
                !E {
                    r: Removal [
                        r->member: Member = m
                        !E {
                            s: Restore [
                                s->removal: Removal = r
                            ]
                        }
                    ]
                }
            ]
            u: Jinaga.User [
                u = m->user: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (g1: Group, g2: Group) {
          q: Pair [
              q->group: Group = g1
              q->group: Group = g2
          ]
      } => q`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [60, "Pair", [["group", 1], ["group", 2]]]
    ];
    it("admits reader 100 with givens [2,1]", async () => {
      expect((await decide(rules, proof, facts, [2,1], 100)).type).toBe("success");
    });
    it("refuses reader 102 with givens [2,1]", async () => {
      expect((await decide(rules, proof, facts, [2,1], 102)).type).toBe("failure");
    });
  });

  // fact-read/givens-equated: `(a: Group, b: Group) { x: Group [x = a, x = b]
  // d: Document [d->group: Group = x] } => d`, under a rule with the same
  // share specification shared with the owner of `b`. The two givens stay two
  // facts of the canonical form, so the rule's user query takes both: Alice,
  // with group 4 for both, reads its documents; Mallory, with 5 and 4, is
  // refused. Merging the givens binds only `a`, and refuses Alice.
  describe("givens-equated", () => {
    const rules = [
      rule(`
        (a: Group, b: Group) {
            x: Group [
                x = a
                x = b
            ]
            d: Document [
                d->group: Group = x
            ]
        } => d`,
        `
        (a: Group, b: Group) {
            u: Jinaga.User [
                u = b->owner: Jinaga.User
            ]
        } => u`),
    ];
    const proof = `
      (a: Group, b: Group) {
          x: Group [
              x = a
              x = b
          ]
          d: Document [
              d->group: Group = x
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [102, "Jinaga.User", []],
      [1, "Group", []],
      [2, "Group", []],
      [40, "Member", [["group", 1], ["user", 100]]],
      [41, "Member", [["group", 2], ["user", 101]]],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]],
      [6, "Archive", [["group", 4]]],
      [16, "Document", [["group", 4], ["archive", 6]]],
      [17, "Document", [["group", 5], ["archive", 6]]]
    ];
    it("admits reader 100 with givens [4,4]", async () => {
      expect((await decide(rules, proof, facts, [4,4], 100)).type).toBe("success");
    });
    it("admits reader 101 with givens [5,4]", async () => {
      expect((await decide(rules, proof, facts, [5,4], 101)).type).toBe("success");
    });
  });

  // Not a vector. `buildFeeds` orders a feed's givens by first use, so this
  // rule's feed takes `(b, a)` where its user query takes `(a, b)`. The user
  // query takes the share specification's givens by name, so the owner of the
  // folder is not read as the owner of the group.
  describe("givens the feed builder reorders", () => {
    const share = `
      (a: Group, b: Folder) {
          d: Document [
              d->folder: Folder = b
              d->group: Group = a
          ]
      } => d`;
    const rules = [
      rule(share, `
        (a: Group, b: Folder) {
            u: Jinaga.User [
                u = a->owner: Jinaga.User
            ]
        } => u`)
    ];
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [4, "Group", [["owner", 100]]],
      [7, "Folder", [["owner", 101]]],
      [15, "Document", [["folder", 7], ["group", 4]]]
    ];
    it("admits reader 100, the owner of the group", async () => {
      expect((await decide(rules, share, facts, [4, 7], 100)).type).toBe("success");
    });
    it("refuses reader 101, the owner of the folder", async () => {
      expect((await decide(rules, share, facts, [4, 7], 101)).type).toBe("failure");
    });
  });
});
