import { DistributionEngine, DistributionResult, DistributionRules, FactEnvelope, FactReference, MemoryStore, ProjectedResult, Specification, SpecificationParser, buildFeeds } from "@src";

// Deciding whether a rule names one reader needs one bit, and the engine used
// to get it by asking the store for the solutions of a pinned user query and
// testing whether there were any (#527). A store that can reach that bit for
// less than the cost of composing the solutions now says so with `exists`, and
// the engine asks it instead. A store that says nothing is read as before.
//
// The facts are an event with an audience, as in `oneUserDistributionCheckSpec`:
// each member attends, the rule shares the event's state with the users who
// attend, and one user does not attend.

/** A fact as the tests write it: its id, its type, and its predecessors' roles and ids. */
type Fact = [number, string, [string, number][]];

const ownerId = 1;
const eventId = 2;
const stateId = 3;
const outsiderId = 4;
const attendeeId = 5;
const attendanceId = 6;

const facts: Fact[] = [
  [ownerId, "Jinaga.User", []],
  [eventId, "Event", [["owner", ownerId]]],
  [stateId, "State", [["event", eventId]]],
  [outsiderId, "Jinaga.User", []],
  [attendeeId, "Jinaga.User", []],
  [attendanceId, "Attendee", [["event", eventId], ["user", attendeeId]]]
];

const shareState = `(event: Event) {
    state: State [
        state->event: Event = event
    ]
} => state`;

/** The users who attend the event. Not an identity, so the store decides. */
const whoAttends = `(event: Event) {
    attendance: Attendee [
        attendance->event: Event = event
    ]
    attendee: Jinaga.User [
        attendee = attendance->user: Jinaga.User
    ]
} => attendee`;

/** What the engine asked of a store, in the order it asked. */
interface Asked {
  start: FactReference[];
  specification: Specification;
}

/**
 * A `MemoryStore` that records the reads the engine makes of it, and offers no
 * `exists`. This is every store in this repository: neither `MemoryStore` nor
 * `IndexedDBStore` has a cheaper answer than `read`.
 */
class RecordingStore extends MemoryStore {
  public readonly reads: Asked[] = [];

  async read(start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
    this.reads.push({ start, specification });
    return super.read(start, specification);
  }

  /** Read the graph without counting it as a read the engine made. */
  protected readDirect(start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
    return super.read(start, specification);
  }
}

/**
 * The same store, offering `exists`. It answers over the graph `MemoryStore`
 * holds, which is what a store with a cheaper answer would answer about, and
 * records what it was asked.
 */
class ExistsStore extends RecordingStore {
  public readonly existsCalls: Asked[] = [];

  constructor(private readonly rejection?: Error) {
    super();
  }

  async exists(start: FactReference[], specification: Specification): Promise<boolean> {
    this.existsCalls.push({ start, specification });
    if (this.rejection) {
      throw this.rejection;
    }
    return (await this.readDirect(start, specification)).length > 0;
  }
}

function parse(text: string): Specification {
  const parser = new SpecificationParser(text);
  parser.skipWhitespace();
  return parser.parseSpecification();
}

function reference(id: number): FactReference {
  const fact = facts.find(([factId]) => factId === id);
  if (!fact) {
    throw new Error(`No fact with id ${id}.`);
  }
  return { type: fact[1], hash: String(id) };
}

function envelopes(): FactEnvelope[] {
  return facts.map(([id, type, predecessors]) => ({
    fact: {
      type,
      hash: String(id),
      predecessors: Object.fromEntries(predecessors.map(([role, p]) => [role, reference(p)])),
      fields: {}
    },
    signatures: []
  }));
}

/** Put the decision about one reader to a store, and report what the store was asked. */
async function decide<TStore extends RecordingStore>(store: TStore, reader: number): Promise<{
  store: TStore;
  decision: () => Promise<DistributionResult>;
}> {
  await store.save(envelopes());
  const distributionRules = DistributionRules.combine(DistributionRules.empty, parse(shareState), parse(whoAttends));
  // Not a test engine: `isTest` is what reads the whole audience to name it in
  // a refusal, and it reads only after the decision has already been made.
  const engine = new DistributionEngine(distributionRules, store, false);
  const specification = parse(shareState);
  const namedStart = Object.fromEntries(specification.given.map(g => [g.label.name, reference(eventId)]));
  store.reads.length = 0;
  return {
    store,
    decision: () => engine.canDistributeToAll(buildFeeds(specification), namedStart, reference(reader))
  };
}

describe("a distribution check over a store that can answer whether a specification has any result", () => {
  it("admits a member of the audience, asking the store once and composing no solutions", async () => {
    const { store, decision } = await decide(new ExistsStore(), attendeeId);

    const result = await decision();

    expect(result.type).toBe("success");
    expect(store.existsCalls.length).toBe(1);
    expect(store.reads.length).toBe(0);
  });

  it("refuses a user the rule does not name, asking the store once and composing no solutions", async () => {
    const { store, decision } = await decide(new ExistsStore(), outsiderId);

    const result = await decision();

    expect(result.type).toBe("failure");
    if (result.type === "failure") {
      expect(result.code).toBe("principal-excluded");
    }
    expect(store.existsCalls.length).toBe(1);
    expect(store.reads.length).toBe(0);
  });

  it("asks it about the start facts and the specification it would otherwise read", async () => {
    // The expectation is the question the engine puts to a store that offers
    // nothing, taken from the engine itself rather than written out here, so
    // the two paths cannot drift apart while this test still passes.
    const read = await decide(new RecordingStore(), attendeeId);
    await read.decision();
    expect(read.store.reads.length).toBe(1);

    const asked = await decide(new ExistsStore(), attendeeId);
    await asked.decision();

    expect(asked.store.existsCalls.length).toBe(1);
    expect(asked.store.existsCalls[0].start).toEqual(read.store.reads[0].start);
    expect(asked.store.existsCalls[0].specification).toEqual(read.store.reads[0].specification);
  });

  it("rejects when the store rejects, rather than refusing the reader or reading instead", async () => {
    const rejection = new Error("The store could not decide.");
    const { store, decision } = await decide(new ExistsStore(rejection), attendeeId);

    await expect(decision()).rejects.toThrow(rejection);
    expect(store.reads.length).toBe(0);
  });
});
