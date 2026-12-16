import { canon, levelForm } from "../distribution/canonical-form";
import { Key, keyEq } from "../distribution/canonical-label";
import { Condition, ExistentialCondition, Label, Match, PathCondition, Projection, Specification } from "./specification";

/**
 * The specification with its repeated conditions collapsed, at every depth of
 * condition and in every child specification of the projection.
 *
 * A condition written twice on one match means what it means written once, so
 * the two writings must be cut into the same feeds. Otherwise a rule written
 * with a repeat would share different reads from the rule written once, and a
 * read written with a repeat would be refused by a rule that shares what it
 * reads. Each match keeps the first of its conditions of each key. A path
 * condition is its own key. An existential condition is keyed by the canonical
 * key of its form inside the labels in scope, so two existential conditions
 * share a key exactly when they differ only by the names of the labels they
 * declare and the order in which their matches and conditions are written.
 * Conditions are collapsed innermost first: an existential condition's own
 * matches are collapsed before it is keyed, so a repeat nested inside it does
 * not keep it apart from a condition that writes it once.
 *
 * The labels must be distinct in every descendant (`withDistinctLabels`), so
 * that a label in scope names one fact. The collapsed specification then reads
 * the same results as the one written.
 *
 * Ports `Specification.collapse` from jinaga-spec's Established.lean
 * (`collapseSpecification` in its TypeScript port).
 */
export function collapseRepeatedConditions(specification: Specification): Specification {
    const givens = specification.given.map(given => given.label);
    return {
        ...specification,
        matches: collapseMatches(givens, specification.matches),
        projection: collapseProjection(scopeLabels(givens, specification.matches), specification.projection)
    };
}

/**
 * The matches, inside the labels in scope before them, each keeping the first
 * of its conditions of each key. A match's own unknown comes into scope for its
 * conditions and for the matches after it, ahead of the labels already in
 * scope. Ports `collapseMatches`.
 */
function collapseMatches(scope: Label[], matches: Match[]): Match[] {
    return matches.map(match => {
        scope = [match.unknown, ...scope];
        const inner = scope;
        const conditions = match.conditions.map(condition => collapseCondition(inner, condition));
        return { ...match, conditions: firstOfEachKey(inner, conditions) };
    });
}

/** An existential condition with its own matches collapsed; a path condition as written. Ports `collapseEach`. */
function collapseCondition(scope: Label[], condition: Condition): Condition {
    return condition.type === "path"
        ? condition
        : { ...condition, matches: collapseMatches(scope, condition.matches) };
}

/**
 * The conditions of one match, each but those whose key an earlier one shares.
 *
 * Two conditions share a key only if both are path conditions or both are
 * existential, so the canonical key of an existential condition is computed
 * only when the match has another existential condition it could repeat.
 */
function firstOfEachKey(scope: Label[], conditions: Condition[]): Condition[] {
    const paths: PathCondition[] = [];
    const existentials = conditions.filter(condition => condition.type === "existential").length;
    const keys: Key[] = [];
    const kept: Condition[] = [];
    for (const condition of conditions) {
        if (condition.type === "path") {
            if (paths.some(seen => pathConditionsEqual(seen, condition))) {
                continue;
            }
            paths.push(condition);
        }
        else if (existentials > 1) {
            const key = existentialKey(scope, condition);
            if (keys.some(seen => keyEq(seen, key))) {
                continue;
            }
            keys.push(key);
        }
        kept.push(condition);
    }
    return kept;
}

/**
 * The canonical key of an existential condition's form inside the labels in
 * scope, the nearest first. Ports the existential case of `repeatKey`.
 */
function existentialKey(scope: Label[], condition: ExistentialCondition): Key {
    return canon(scope.map(label => label.name), levelForm(condition.exists, name => name, scope, condition.matches))[1];
}

function pathConditionsEqual(a: PathCondition, b: PathCondition): boolean {
    return a.labelRight === b.labelRight &&
        rolesEqual(a.rolesLeft, b.rolesLeft) &&
        rolesEqual(a.rolesRight, b.rolesRight);
}

function rolesEqual(a: PathCondition["rolesLeft"], b: PathCondition["rolesLeft"]): boolean {
    return a.length === b.length &&
        a.every((role, index) => role.name === b[index].name && role.predecessorType === b[index].predecessorType);
}

/** The labels in scope after the matches: the unknown of each, the last first, before those in scope already. Ports `scopeLabels`. */
function scopeLabels(scope: Label[], matches: Match[]): Label[] {
    return matches.reduce((labels, match) => [match.unknown, ...labels], scope);
}

/** The projection, inside the labels in scope, with each child specification's matches collapsed. Ports `collapseProjection`. */
function collapseProjection(scope: Label[], projection: Projection): Projection {
    if (projection.type !== "composite") {
        return projection;
    }
    return {
        ...projection,
        components: projection.components.map(component => component.type !== "specification" ? component : {
            ...component,
            matches: collapseMatches(scope, component.matches),
            projection: collapseProjection(scopeLabels(scope, component.matches), component.projection)
        })
    };
}
