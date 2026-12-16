import { freeLabels, freshLabels, labelsInMatches, labelsInProjection, reduceGivenConditions, relabelMatches, usedGivens } from "./inverse-candidates";
import { Condition, Label, Match, PathCondition, Projection, Specification, isExistentialCondition, isPathCondition } from "./specification";

/**
 * Placement, ported from jinaga-spec's `Specification.place`
 * (`JinagaSpec/Place.lean`) and `Specification.placeGivens`
 * (`JinagaSpec/PlaceGivens.lean`), and its TypeScript reference port
 * (`ports/typescript/feed-builder.ts`, `place`, and
 * `ports/typescript/place-givens.ts`).
 *
 * A condition belongs where the labels it reads are bound, not where it was
 * written. Feeds are cut from the specification as it is written, so a
 * condition that reads only a given, or one written on a later match than the
 * one it reads, ends up in a feed that does not carry the facts it reads, or
 * joins its matches to nothing. Placing first puts each condition on the
 * match that binds what it reads, and the condition on a given onto a gate
 * match bound to that given, so the feeds cut from the result carry the facts
 * that decide it. jinaga-spec proves that the placed specification reads the
 * same results, child specifications included (`placeGivens_read`,
 * `placeGivens_readsOf`).
 */

/**
 * Where a condition goes among the matches of its level: the last match it
 * names, or the first if it names none (jinaga-spec's `hostOf`).
 */
function hostOf(matches: Match[], condition: Condition): number {
    const named = freeLabels(condition);
    return matches.reduce((host, match, index) => named.includes(match.unknown.name) ? index : host, 0);
}

/**
 * Each existential condition of the level moved to its host, in the order
 * written; path conditions stay where they are (jinaga-spec's `rehost`).
 */
function rehost(matches: Match[]): Match[] {
    const conditions = matches.flatMap(match => match.conditions.filter(isExistentialCondition));
    return matches.map((match, index) => ({
        unknown: match.unknown,
        conditions: [
            ...match.conditions.filter(isPathCondition),
            ...conditions.filter(condition => hostOf(matches, condition) === index)
        ]
    }));
}

/** A level placed, and the level of every existential condition in it (jinaga-spec's `placeLevel`). */
function placeLevel(matches: Match[]): Match[] {
    return rehost(matches.map(match => ({
        unknown: match.unknown,
        conditions: match.conditions.map(condition => isPathCondition(condition)
            ? condition
            : { ...condition, matches: placeLevel(condition.matches) })
    })));
}

function placeProjection(projection: Projection): Projection {
    if (projection.type !== "composite") {
        return projection;
    }
    return {
        type: "composite",
        components: projection.components.map(component => component.type === "specification"
            ? { ...component, matches: placeLevel(component.matches), projection: placeProjection(component.projection) }
            : component)
    };
}

/**
 * Every existential condition at every level moved to the last match of its
 * level that it names, or to the first if it names none (jinaga-spec's
 * `Specification.place`). A condition never leaves its level: moving one out
 * of an existential condition or out of a child specification would change
 * what it means.
 */
export function place(specification: Specification): Specification {
    return {
        given: specification.given,
        matches: placeLevel(specification.matches),
        projection: placeProjection(specification.projection)
    };
}

const sameLabel = (a: Label | undefined, b: Label) => a !== undefined && a.name === b.name && a.type === b.type;

/**
 * The given a top-level condition goes onto, if any (jinaga-spec's
 * `givenHost`): an existential condition that names none of the top-level
 * matches goes onto the first given that both the matches' path conditions
 * and the condition's own path conditions name. A gate on a given the matches
 * do not join would make every feed that holds it a product, so with no such
 * given the condition stays where it is.
 */
function givenHost(specification: Specification, condition: Condition): Label | undefined {
    if (isPathCondition(condition)) {
        return undefined;
    }
    const named = freeLabels(condition);
    if (specification.matches.some(match => named.includes(match.unknown.name))) {
        return undefined;
    }
    const joined = usedGivens(specification.given, specification.matches.map(paths));
    return usedGivens(joined, condition.matches.map(paths))[0]?.label;
}

function paths(match: Match): Match {
    return { unknown: match.unknown, conditions: match.conditions.filter(isPathCondition) };
}

/**
 * Each top-level condition that `givenHost` places onto a given moved onto a
 * gate bound to that given, `x: T [x = g, ...conditions]`, one gate for each
 * such given, in the givens' order, before the matches (jinaga-spec's
 * `Specification.liftGivens`). The later matches name the gate wherever they
 * named its given, so a match that reaches the given reaches it through the
 * gate, and the gate's conditions guard it and everything it reaches. The
 * moved conditions and the projection still name the given. Each gate takes
 * the first of `given`, `given2`, ... that the specification does not name.
 */
function liftGivens(specification: Specification): Specification {
    const host = (condition: Condition) => givenHost(specification, condition);
    const lifted = specification.matches.flatMap(match => match.conditions.filter(condition => host(condition) !== undefined));
    const onto = specification.given.filter(given => lifted.some(condition => sameLabel(host(condition), given.label)));
    if (onto.length === 0) {
        return specification;
    }
    const labels = freshLabels([
        ...specification.given.map(given => given.label.name),
        ...labelsInMatches(specification.matches),
        ...labelsInProjection(specification.projection)
    ], onto.length);
    const gates: Match[] = onto.map((given, index) => ({
        unknown: { name: labels[index], type: given.label.type },
        conditions: [
            { type: "path", rolesLeft: [], labelRight: given.label.name, rolesRight: [] } as PathCondition,
            ...lifted.filter(condition => sameLabel(host(condition), given.label))
        ]
    }));
    const kept = specification.matches.map(match => ({
        unknown: match.unknown,
        conditions: match.conditions.filter(condition => host(condition) === undefined)
    }));
    const gateOf = (label: string) => {
        const index = onto.findIndex(given => given.label.name === label);
        return index < 0 ? label : labels[index];
    };
    return {
        ...specification,
        matches: [...gates, ...relabelMatches(gateOf, kept)]
    };
}

/**
 * The form a specification's feeds are cut from: its conditions on givens
 * moved onto a gate (`reduceGivenConditions`), then every condition placed
 * where what it reads is bound, the top-level ones that read only givens onto
 * gates bound to those givens (jinaga-spec's `Specification.placeGivens`).
 *
 * A specification with no conditions on its givens, whose every condition
 * names a match of its level and is written on the last match it names, comes
 * back with each condition on the match it was written on, so its feeds are
 * unchanged.
 */
export function placeGivens(specification: Specification): Specification {
    return liftGivens(place(reduceGivenConditions(specification)));
}

/**
 * The gate matches placement adds to a specification, each with the given it
 * stands for. A gate is bound to its given, or to another gate, which stands
 * for the same given. A message about the placed form reads a gate as its
 * given, since the gate is a label the author never wrote.
 */
export function gatesOf(specification: Specification): Map<string, Label> {
    const written = new Set([
        ...specification.given.map(given => given.label.name),
        ...labelsInMatches(specification.given.flatMap(given => given.conditions).flatMap(condition => condition.matches)),
        ...labelsInMatches(specification.matches),
        ...labelsInProjection(specification.projection)
    ]);
    const boundTo = new Map<string, string>();
    for (const match of placeGivens(specification).matches) {
        const first = match.conditions[0];
        if (!written.has(match.unknown.name) && first !== undefined && isPathCondition(first)) {
            boundTo.set(match.unknown.name, first.labelRight);
        }
    }
    const gates = new Map<string, Label>();
    for (const gate of boundTo.keys()) {
        let label = gate;
        while (boundTo.has(label)) {
            label = boundTo.get(label)!;
        }
        const given = specification.given.find(g => g.label.name === label);
        if (given) {
            gates.set(gate, given.label);
        }
    }
    return gates;
}
