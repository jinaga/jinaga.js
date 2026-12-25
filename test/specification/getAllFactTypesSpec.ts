import { Specification, SpecificationParser, getAllFactTypes, getAllRoles } from "@src";

// jinaga/jinaga.js#517: `getAllFactTypesFromMatches` collected the predecessor
// type of each role in `rolesLeft` and never looked at `rolesRight`, so a type
// a path condition only passes through on its right side was left out of
// `getAllFactTypes`. jinaga-server resolves type ids from that list and then
// drops every role whose successor type has no id, so a replicator that had
// not yet loaded the middle type answered as if the path reached nothing.
//
// `getAllRoles` walks both sides, so it is the independent witness here: every
// role it returns names a successor type, and that type has to be one the list
// carries.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

/**
 * Four specifications, one for each place a path condition can sit. Each walks
 * `Registration->attendee: Attendee->user: Jinaga.User` on the right side of a
 * path, so `Attendee` is the type the path passes through and nothing else
 * mentions it.
 */
const middleType = "Attendee";

const inTopLevelMatch = parse(`(p1: Event) {
    u1: Registration [
        u1->event: Event = p1
    ]
    u2: Jinaga.User [
        u2 = u1->attendee: Attendee->user: Jinaga.User
    ]
} => u2`);

const inExistentialCondition = parse(`(p1: Event) {
    u1: Registration [
        u1->event: Event = p1
        E {
            u2: Jinaga.User [
                u2 = u1->attendee: Attendee->user: Jinaga.User
            ]
        }
    ]
} => u1`);

const inConditionOnAGiven = parse(`(p1: Registration [
    E {
        u2: Jinaga.User [
            u2 = p1->attendee: Attendee->user: Jinaga.User
        ]
    }
]) {
    a: Approval [
        a->registration: Registration = p1
    ]
} => a`);

const inNestedProjection = parse(`(p1: Event) {
    u1: Registration [
        u1->event: Event = p1
    ]
} => {
    users = {
        u2: Jinaga.User [
            u2 = u1->attendee: Attendee->user: Jinaga.User
        ]
    } => u2
}`);

const placements: [string, Specification][] = [
    ["a top-level match", inTopLevelMatch],
    ["an existential condition", inExistentialCondition],
    ["a condition on a given", inConditionOnAGiven],
    ["a nested projection", inNestedProjection]
];

describe("getAllFactTypes", () => {
    describe.each(placements)("with a path condition in %s", (_placement, specification) => {
        it("includes the type the path passes through on the right", () => {
            expect(getAllFactTypes(specification)).toContain(middleType);
        });

        it("includes the successor type of every role getAllRoles returns", () => {
            const factTypes = getAllFactTypes(specification);
            const successorTypes = getAllRoles(specification).map(role => role.successorType);
            expect(successorTypes.length).toBeGreaterThan(0);
            for (const successorType of successorTypes) {
                expect(factTypes).toContain(successorType);
            }
        });
    });

    it("holds each type once when two path conditions pass through the same type", () => {
        const twicePassedThrough = parse(`(p1: Event) {
            u1: Registration [
                u1->event: Event = p1
            ]
            u2: Jinaga.User [
                u2 = u1->attendee: Attendee->user: Jinaga.User
            ]
            u3: Registration [
                u3->event: Event = p1
                E {
                    u4: Jinaga.User [
                        u4 = u3->attendee: Attendee->user: Jinaga.User
                    ]
                }
            ]
        } => u2`);

        const factTypes = getAllFactTypes(twicePassedThrough);
        expect(factTypes).toContain(middleType);
        expect(factTypes).toEqual(Array.from(new Set(factTypes)));
    });
});
