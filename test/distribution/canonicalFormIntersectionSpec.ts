import { DistributionEngine, DistributionRules, FactEnvelope, FactReference, MemoryStore, Specification, SpecificationParser, intersectSpecificationWithDistributionRule } from "@src";

// intersectForSubscribe lifts a rule's user query into the reader's
// specification when the reader is not yet authorized, so that the
// subscription delivers rows once an authorizing fact arrives. The rule's
// givens take the reader's givens through a correspondence of canonical forms
// (`Rule.covers`), as canDistributeTo binds them, never by name or by
// position (#477, #479).

type Fact = [number, string, [string, number][]];

function parse(text: string): Specification {
  const parser = new SpecificationParser(text);
  parser.skipWhitespace();
  return parser.parseSpecification();
}

async function subscribe(share: string, user: string, facts: Fact[], reader: string, givens: number[], who: number,
  later: Fact[] = []) {
  const types = new Map([...facts, ...later].map(([id, type]) => [id, type]));
  const ref = (id: number): FactReference => ({ type: types.get(id)!, hash: String(id) });
  const envelope = ([id, type, predecessors]: Fact): FactEnvelope => ({
    fact: {
      type,
      hash: String(id),
      predecessors: Object.fromEntries(predecessors.map(([role, p]) => [role, ref(p)])),
      fields: {}
    },
    signatures: []
  });
  const store = new MemoryStore();
  await store.save(facts.map(envelope));
  const rules = DistributionRules.combine(DistributionRules.empty, parse(share), parse(user));
  const engine = new DistributionEngine(rules, store);
  const result = await engine.intersectForSubscribe(givens.map(ref), parse(reader), ref(who));
  // Facts that arrive after the subscription, such as the one that names the reader.
  await store.save(later.map(envelope));
  const hashes: string[] = [];
  for (const branch of result.branches) {
    const rows = await store.read(branch.start, branch.specification);
    for (const row of rows) {
      hashes.push(...Object.values(row.tuple).map(r => (r as FactReference).hash));
    }
  }
  return { intersected: result.intersected, hashes };
}

describe("intersection by canonical forms", () => {
  // The rule shares the documents of two groups with the owner of the first,
  // `primary`. The reader writes the givens in the other order: its `b` is the
  // rule's `a`. Group 4, owned by Alice (100), is document 15's primary group;
  // group 5, owned by Mallory (101), is its secondary.
  describe("givens the reader swaps", () => {
    const share = `
      (a: Group, b: Group) {
          d: Document [
              d->primary: Group = a
              d->secondary: Group = b
          ]
      } => d`;
    const user = `
      (a: Group, b: Group) {
          u: Jinaga.User [
              u = a->owner: Jinaga.User
          ]
      } => u`;
    const reader = `
      (a: Group, b: Group) {
          d: Document [
              d->primary: Group = b
              d->secondary: Group = a
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]]
    ];

    it("delivers no document to the owner of the secondary group", async () => {
      const result = await subscribe(share, user, facts, reader, [5, 4], 101);
      expect(result.intersected).toBe(true);
      expect(result.hashes).not.toContain("15");
    });

    it("delivers the document to the owner of the primary group", async () => {
      const result = await subscribe(share, user, facts, reader, [5, 4], 100);
      expect(result.hashes).toContain("15");
    });
  });

  // The reader names its given `x` where the rule names it `a`. The rule
  // shares a group's documents with its members, so a user is named once a
  // membership arrives, after the subscription.
  describe("a given the reader names differently", () => {
    const share = `
      (a: Group) {
          d: Document [
              d->group: Group = a
          ]
      } => d`;
    const user = `
      (a: Group) {
          m: Member [
              m->group: Group = a
          ]
          u: Jinaga.User [
              u = m->user: Jinaga.User
          ]
      } => u`;
    const reader = `
      (x: Group) {
          d: Document [
              d->group: Group = x
          ]
      } => d`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [4, "Group", []],
      [15, "Document", [["group", 4]]]
    ];
    const membership: Fact[] = [[30, "Member", [["group", 4], ["user", 100]]]];

    it("delivers the document to a member who joins after subscribing", async () => {
      const result = await subscribe(share, user, facts, reader, [4], 100, membership);
      expect(result.intersected).toBe(true);
      expect(result.hashes).toContain("15");
    });

    it("delivers no document to another user", async () => {
      const result = await subscribe(share, user, facts, reader, [4], 101, membership);
      expect(result.intersected).toBe(true);
      expect(result.hashes).not.toContain("15");
    });
  });

  // The intersected specification gates every feed of the reader's
  // specification by one user query, under one mapping of givens. A reader
  // whose feeds the rule covers only under different mappings, or whose
  // specification has a feed no rule covers, makes a read jinaga-spec refuses
  // (a replicator serves only feeds a rule covers for the reader,
  // jinaga-spec#93), so it is not intersected: the read fails authorization.
  describe("feeds covered under different mappings", () => {
    // The rule shares the documents of two groups, and the notes of the
    // first, with the owner of the first. The reader's `x` is covered with
    // `a` as the rule's `a`; its `y` reads the notes of `b`, covered only with
    // `b` as the rule's `a`. Group 4 is Alice's (100), group 5 Mallory's (101).
    const share = `
      (a: Group, b: Group) {
          d: Document [
              d->primary: Group = a
              d->secondary: Group = b
          ]
      } => {
          d = d
          notes = {
              n: Note [
                  n->group: Group = a
              ]
          } => n
      }`;
    const user = `
      (a: Group, b: Group) {
          u: Jinaga.User [
              u = a->owner: Jinaga.User
          ]
      } => u`;
    const reader = `
      (a: Group, b: Group) {
      } => {
          x = {
              d: Document [
                  d->primary: Group = a
                  d->secondary: Group = b
              ]
          } => d
          y = {
              d2: Document [
                  d2->primary: Group = b
                  d2->secondary: Group = a
              ]
              n: Note [
                  n->group: Group = b
              ]
          } => n
      }`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [101, "Jinaga.User", []],
      [4, "Group", [["owner", 100]]],
      [5, "Group", [["owner", 101]]],
      [15, "Document", [["primary", 4], ["secondary", 5]]],
      [16, "Document", [["primary", 5], ["secondary", 4]]],
      [20, "Note", [["group", 5]]]
    ];

    it("does not intersect for the owner of the first group", async () => {
      const result = await subscribe(share, user, facts, reader, [4, 5], 100);
      expect(result.intersected).toBe(false);
    });

    it("does not intersect for the owner of the second group", async () => {
      const result = await subscribe(share, user, facts, reader, [4, 5], 101);
      expect(result.intersected).toBe(false);
    });
  });

  describe("a feed no rule covers", () => {
    // The rule shares a group's documents with its owner. The reader also
    // reads each document's secrets, which no rule shares.
    const share = `
      (a: Group) {
          d: Document [
              d->group: Group = a
          ]
      } => d`;
    const user = `
      (a: Group) {
          u: Jinaga.User [
              u = a->owner: Jinaga.User
          ]
      } => u`;
    const reader = `
      (a: Group) {
          d: Document [
              d->group: Group = a
          ]
      } => {
          secrets = {
              s: Secret [
                  s->document: Document = d
              ]
          } => s
      }`;
    const facts: Fact[] = [
      [100, "Jinaga.User", []],
      [4, "Group", [["owner", 100]]],
      [15, "Document", [["group", 4]]],
      [20, "Secret", [["document", 15]]]
    ];

    it("does not intersect for the owner of the group", async () => {
      const result = await subscribe(share, user, facts, reader, [4], 100);
      expect(result.intersected).toBe(false);
    });
  });
});

// A given condition is part of the specification it is written in. The
// intersected specification keeps the reader's given conditions, and carries
// each condition the rule's user query writes on a given onto the reader's
// given that the rule's given takes, so the branch admits exactly the users
// the user query names when canDistributeTo reads it.
describe("given conditions in intersection", () => {
  const share = `
    (a: Group) {
        d: Document [
            d->group: Group = a
        ]
    } => d`;
  // The members of a group that is not banned.
  const user = `
    (a: Group [
        !E {
            b: Ban [
                b->group: Group = a
            ]
        }
    ]) {
        m: Member [
            m->group: Group = a
        ]
        u: Jinaga.User [
            u = m->user: Jinaga.User
        ]
    } => u`;
  const facts: Fact[] = [
    [100, "Jinaga.User", []],
    [4, "Group", []],
    [15, "Document", [["group", 4]]]
  ];
  const membership: Fact[] = [[30, "Member", [["group", 4], ["user", 100]]]];
  const ban: Fact[] = [[40, "Ban", [["group", 4]]]];

  for (const name of ["a", "x"]) {
    const reader = `
      (${name}: Group) {
          d: Document [
              d->group: Group = ${name}
          ]
      } => d`;

    describe(`a reader whose given is named ${name}`, () => {
      it("delivers no document to a member of a banned group", async () => {
        const result = await subscribe(share, user, [...facts, ...ban], reader, [4], 100, membership);
        expect(result.intersected).toBe(true);
        expect(result.hashes).not.toContain("15");
      });

      it("delivers the document to a member of a group that is not banned", async () => {
        const result = await subscribe(share, user, facts, reader, [4], 100, membership);
        expect(result.intersected).toBe(true);
        expect(result.hashes).toContain("15");
      });
    });
  }

  it("keeps the reader's own given conditions", async () => {
    // The reader excludes a hidden group. Read directly, it returns nothing
    // for group 4; the intersected specification must too, whoever is named.
    const userOfGroup = `
      (a: Group) {
          m: Member [
              m->group: Group = a
          ]
          u: Jinaga.User [
              u = m->user: Jinaga.User
          ]
      } => u`;
    const reader = parse(`
      (x: Group [
          !E {
              h: Hidden [
                  h->group: Group = x
              ]
          }
      ]) {
          d: Document [
              d->group: Group = x
          ]
      } => d`);
    const all: Fact[] = [
      ...facts,
      [30, "Member", [["group", 4], ["user", 100]]],
      [50, "Hidden", [["group", 4]]]
    ];
    const types = new Map(all.map(([id, type]) => [id, type]));
    const ref = (id: number): FactReference => ({ type: types.get(id)!, hash: String(id) });
    const store = new MemoryStore();
    await store.save(all.map(([id, type, predecessors]) => ({
      fact: { type, hash: String(id), predecessors: Object.fromEntries(predecessors.map(([role, p]) => [role, ref(p)])), fields: {} },
      signatures: []
    })));
    const intersected = intersectSpecificationWithDistributionRule(reader, parse(userOfGroup), { a: "x" });
    const rows = await store.read([ref(4), ref(100)], intersected);
    expect(rows).toHaveLength(0);
    // The same specification without the hidden group delivers the document,
    // so the empty result is the given condition's.
    const unhidden = new MemoryStore();
    await unhidden.save(all.filter(([id]) => id !== 50).map(([id, type, predecessors]) => ({
      fact: { type, hash: String(id), predecessors: Object.fromEntries(predecessors.map(([role, p]) => [role, ref(p)])), fields: {} },
      signatures: []
    })));
    expect(await unhidden.read([ref(4), ref(100)], intersected)).toHaveLength(1);
  });
});
