import { DistributionEngine, DistributionResult, DistributionRules, FactEnvelope, FactReference, MemoryStore, ProjectedResult, Specification, SpecificationParser, buildFeeds } from "@src";

// A distribution check decides about one reader. It used to read every user
// the rule names and look for that reader in the list, so one check cost the
// whole audience and a crowd reading at once cost the square of its size
// (#516). The engine now puts the question to the store as a specification:
// the rule's user query with one more given, which takes the reader, and its
// projected user pinned to that given.
//
// The facts below are an event with an audience, as the issue's reproduction
// writes it: each member attends, and the rule shares the event's state with
// the users who attend.

/** A fact as the tests write it: its id, its type, and its predecessors' roles and ids. */
type Fact = [number, string, [string, number][]];

const ownerId = 1;
const eventId = 2;
const stateId = 3;
const outsiderId = 4;
const attendeeId = (i: number) => 100 + i;
const attendanceId = (i: number) => 1000 + i;

/** An event whose state is shared, an audience of `size` users who attend it, and one who does not. */
function audience(size: number): Fact[] {
  const facts: Fact[] = [
    [ownerId, "Jinaga.User", []],
    [eventId, "Event", [["owner", ownerId]]],
    [stateId, "State", [["event", eventId]]],
    [outsiderId, "Jinaga.User", []]
  ];
  for (let i = 0; i < size; i++) {
    facts.push([attendeeId(i), "Jinaga.User", []]);
    facts.push([attendanceId(i), "Attendee", [["event", eventId], ["user", attendeeId(i)]]]);
  }
  return facts;
}

const shareState = `(event: Event) {
    state: State [
        state->event: Event = event
    ]
} => state`;

/** The users who attend the event. The audience the rule names. */
const whoAttends = `(event: Event) {
    attendance: Attendee [
        attendance->event: Event = event
    ]
    attendee: Jinaga.User [
        attendee = attendance->user: Jinaga.User
    ]
} => attendee`;

/**
 * The same audience, written by an author who named one of their own labels
 * `distributionUser`. The given the engine adds takes another name, so the
 * pin reaches the user the author projects rather than the author's label.
 */
const whoAttendsNamingTheGiven = `(event: Event) {
    distributionUser: Attendee [
        distributionUser->event: Event = event
    ]
    attendee: Jinaga.User [
        attendee = distributionUser->user: Jinaga.User
    ]
} => attendee`;

/** The same, with the author's `distributionUser` on the label the rule projects. */
const whoAttendsProjectingTheGivenName = `(event: Event) {
    attendance: Attendee [
        attendance->event: Event = event
    ]
    distributionUser: Jinaga.User [
        distributionUser = attendance->user: Jinaga.User
    ]
} => distributionUser`;

/** A reader reads their own attendance, and the user query projects the given that takes them. */
const shareOwnAttendance = `(event: Event, reader: Jinaga.User) {
    attendance: Attendee [
        attendance->event: Event = event
        attendance->user: Jinaga.User = reader
    ]
} => attendance`;

const readerWhoAttends = `(event: Event, reader: Jinaga.User) {
    attendance: Attendee [
        attendance->event: Event = event
        attendance->user: Jinaga.User = reader
    ]
} => reader`;

/**
 * A `MemoryStore` that counts the solutions its reads return. That count is
 * what a replica pays for the check: jinaga-server's `PostgresStore.read`
 * loads the projected user of each solution with its ancestors.
 */
class CountingStore extends MemoryStore {
  public solutionsRead = 0;

  async read(start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
    const results = await super.read(start, specification);
    this.solutionsRead += results.length;
    return results;
  }
}

function parse(text: string): Specification {
  const parser = new SpecificationParser(text);
  parser.skipWhitespace();
  return parser.parseSpecification();
}

function reference(facts: Fact[], id: number): FactReference {
  const fact = facts.find(([factId]) => factId === id);
  if (!fact) {
    throw new Error(`No fact with id ${id}.`);
  }
  return { type: fact[1], hash: String(id) };
}

function envelopes(facts: Fact[]): FactEnvelope[] {
  return facts.map(([id, type, predecessors]) => ({
    fact: {
      type,
      hash: String(id),
      predecessors: Object.fromEntries(predecessors.map(([role, p]) => [role, reference(facts, p)])),
      fields: {}
    },
    signatures: []
  }));
}

/** The decision one reader receives, and the solutions the store returned to reach it. */
async function decide(share: string, user: string, facts: Fact[], givens: number[], reader: number): Promise<{
  result: DistributionResult;
  solutionsRead: number;
}> {
  const store = new CountingStore();
  await store.save(envelopes(facts));
  const distributionRules = DistributionRules.combine(DistributionRules.empty, parse(share), parse(user));
  // Not a test engine: `isTest` is what asks for the whole audience by name.
  const engine = new DistributionEngine(distributionRules, store, false);
  const specification = parse(share);
  const namedStart = Object.fromEntries(specification.given.map((g, i) => [g.label.name, reference(facts, givens[i])]));
  store.solutionsRead = 0;
  const result = await engine.canDistributeToAll(buildFeeds(specification), namedStart, reference(facts, reader));
  return { result, solutionsRead: store.solutionsRead };
}

describe("a distribution check asks about one user", () => {
  it("reads one solution for a member of the audience, whatever the audience holds", async () => {
    const facts = audience(20);

    const member = await decide(shareState, whoAttends, facts, [eventId], attendeeId(7));

    expect(member.result.type).toBe("success");
    // One way the rule names this user: one attendance. Not twenty, which is
    // how many it names in all.
    expect(member.solutionsRead).toBe(1);
  });

  it("reads no solution for a user the rule does not name, whatever the audience holds", async () => {
    const facts = audience(20);

    const outsider = await decide(shareState, whoAttends, facts, [eventId], outsiderId);

    expect(outsider.result.type).toBe("failure");
    if (outsider.result.type === "failure") {
      expect(outsider.result.code).toBe("principal-excluded");
    }
    expect(outsider.solutionsRead).toBe(0);
  });

  it("admits a member and refuses an outsider when the rule's author named a label after the given", async () => {
    const facts = audience(3);

    const member = await decide(shareState, whoAttendsNamingTheGiven, facts, [eventId], attendeeId(1));
    const outsider = await decide(shareState, whoAttendsNamingTheGiven, facts, [eventId], outsiderId);

    expect(member.result.type).toBe("success");
    expect(outsider.result.type).toBe("failure");
    if (outsider.result.type === "failure") {
      expect(outsider.result.code).toBe("principal-excluded");
    }
  });

  it("admits a member and refuses an outsider when the label the rule projects is named after the given", async () => {
    const facts = audience(3);

    const member = await decide(shareState, whoAttendsProjectingTheGivenName, facts, [eventId], attendeeId(2));
    const outsider = await decide(shareState, whoAttendsProjectingTheGivenName, facts, [eventId], outsiderId);

    expect(member.result.type).toBe("success");
    expect(outsider.result.type).toBe("failure");
    if (outsider.result.type === "failure") {
      expect(outsider.result.code).toBe("principal-excluded");
    }
  });

  it("admits the reader a user query projects from a given only while its other match has a solution", async () => {
    const facts = audience(3);

    const attends = await decide(shareOwnAttendance, readerWhoAttends, facts, [eventId, attendeeId(0)], attendeeId(0));
    const doesNot = await decide(shareOwnAttendance, readerWhoAttends, facts, [eventId, outsiderId], outsiderId);

    expect(attends.result.type).toBe("success");
    expect(doesNot.result.type).toBe("failure");
    if (doesNot.result.type === "failure") {
      expect(doesNot.result.code).toBe("principal-excluded");
    }
  });
});
