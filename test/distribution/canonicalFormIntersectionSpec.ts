import { DistributionEngine, DistributionRules, FactEnvelope, FactReference, MemoryStore, Specification, SpecificationParser } from "@src";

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

async function subscribe(share: string, user: string, facts: Fact[], reader: string, givens: number[], who: number) {
  const types = new Map(facts.map(([id, type]) => [id, type]));
  const ref = (id: number): FactReference => ({ type: types.get(id)!, hash: String(id) });
  const envelopes: FactEnvelope[] = facts.map(([id, type, predecessors]) => ({
    fact: {
      type,
      hash: String(id),
      predecessors: Object.fromEntries(predecessors.map(([role, p]) => [role, ref(p)])),
      fields: {}
    },
    signatures: []
  }));
  const store = new MemoryStore();
  await store.save(envelopes);
  const rules = DistributionRules.combine(DistributionRules.empty, parse(share), parse(user));
  const engine = new DistributionEngine(rules, store);
  const result = await engine.intersectForSubscribe(givens.map(ref), parse(reader), ref(who));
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

  // The reader names its given `x` where the rule names it `a`. It also reads
  // each document's secrets, a feed no rule covers, so neither user is
  // authorized and the subscription is intersected. (Intersecting when only
  // some of the reader's feeds are covered is a known limitation,
  // jinaga/jinaga-server#323; these tests assert only on the covered feed.)
  describe("a given the reader names differently", () => {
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
      (x: Group) {
          d: Document [
              d->group: Group = x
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
      [101, "Jinaga.User", []],
      [4, "Group", [["owner", 100]]],
      [15, "Document", [["group", 4]]]
    ];

    it("delivers the document to the owner of the group", async () => {
      const result = await subscribe(share, user, facts, reader, [4], 100);
      expect(result.intersected).toBe(true);
      expect(result.hashes).toContain("15");
    });

    it("delivers no document to another user", async () => {
      const result = await subscribe(share, user, facts, reader, [4], 101);
      expect(result.intersected).toBe(true);
      expect(result.hashes).not.toContain("15");
    });
  });
});
