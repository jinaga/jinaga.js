import { Match, Projection, Specification, WellFormedSpecification, isPathCondition, reservedLabelPrefix } from "./specification";

/**
 * A match must begin with a path condition. That is the condition that roots the
 * match: it names the label the unknown is reached from. Whether that label is
 * actually in scope is a question about the surrounding specification, not about
 * this match, and is checked where the scope is known --
 * `SpecificationParser.parsePathCondition` while it reads the text, and
 * `SpecificationRunner` when it runs.
 *
 * Rooting is not a stylistic rule. Jinaga reaches facts only by walking edges out
 * of the facts it was given -- `SpecificationRunner.executeMatch` starts a match
 * by following its first path condition, and `skeletonOfSpecification` registers
 * the unknown while it walks one. Neither has an "all facts of this type"
 * operation to fall back on. An existential condition only filters the candidates
 * a path condition produced, so a match that has none names no candidates at all.
 *
 * @param match The match to inspect.
 * @returns A description of the defect, or null if the match is rooted.
 */
export function matchStructureError(match: Match): string | null {
    if (match.conditions.length === 0) {
        return `The match for '${match.unknown.name}' has no conditions. ` +
            `A match must be joined to a given or a prior label by a path condition.`;
    }
    if (!isPathCondition(match.conditions[0])) {
        if (match.conditions.some(isPathCondition)) {
            return `The match for '${match.unknown.name}' begins with an existential condition. ` +
                `A match must begin with a path condition that joins it to a given or a prior label.`;
        }
        return `The match for '${match.unknown.name}' has no path condition. ` +
            `An existential condition can only filter a match, so it cannot be the only condition. ` +
            `Join '${match.unknown.name}' to a given or a prior label with a path condition.`;
    }
    return null;
}

/**
 * Collect the unrooted matches of a specification -- in its matches, in the
 * matches nested in existential conditions, in the conditions on its givens, and
 * in the matches of its projections.
 *
 * Use this at an authoring boundary -- wherever a specification is accepted from
 * outside and stored -- so that a defect is reported where it was written rather
 * than much later, from deep inside feed generation. It answers one question,
 * not every question: `detectDisconnectedSpecification` covers connectedness,
 * which no single match can decide.
 *
 * This is stricter than jinaga-spec's `isRootedDeep`, which {@link
 * rootedErrors} reports: a match written `[!E { ... } path]` has a path
 * condition, so `isRootedDeep` accepts it (vector
 * `context-chain/path-after-existential`), and this refuses it. Refusing it
 * at an authoring boundary is right, because the text reads as though the
 * condition filtered facts the match had not yet named. Refusing it where
 * RR-1 is decided is not, so {@link boundErrors} reads `rootedErrors`
 * instead.
 *
 * @param specification The specification to validate.
 * @returns One message per unrooted match, or an empty array if every match is rooted.
 */
export function validateSpecification(specification: Specification): string[] {
    const errors: string[] = [];
    for (const given of specification.given) {
        for (const condition of given.conditions) {
            validateMatches(condition.matches, errors);
        }
    }
    validateMatches(specification.matches, errors);
    validateProjection(specification.projection, errors);
    return errors;
}

/**
 * Validate a specification with {@link validateSpecification}, throwing if any of
 * its matches is unrooted.
 *
 * @param specification The specification to validate.
 * @param description Names the specification in the error message.
 */
export function validateSpecificationOrThrow(specification: Specification, description: string): void {
    throwIfInvalid(validateSpecification(specification), description);
}

/**
 * Report where a specification names a label that is not in scope, declares a
 * label that already is, declares one reserved for the split, or projects a
 * label it does not declare.
 *
 * A match sees the givens, the matches before it, and, inside its own
 * existential conditions, its own unknown. A child specification in the
 * projection sees all of that and the matches of every specification that
 * encloses it. Scope is lexical, so sibling existential conditions, and sibling
 * child specifications, may reuse a name. `SpecificationParser` enforces every
 * one of these but the reserved prefix while it reads text. This checks
 * specifications from any source, including ones no parser produced.
 *
 * @param specification The specification to check.
 * @returns One message per defect, or an empty array if the specification is well formed.
 */
export function wellFormedErrors(specification: Specification): string[] {
    const errors: string[] = [];
    const givens = specification.given.map(g => g.label.name);
    givens.forEach(name => checkNotReserved(name, errors));
    checkSpecification(givens, specification.matches, specification.projection, errors);
    return errors;
}

/**
 * Report a match that has no path condition anywhere in its conditions --
 * in the specification's matches, in the matches of every existential
 * condition at any depth, and in the matches of every child specification
 * of its projection.
 *
 * This is jinaga-spec's `isRootedDeep` (`JinagaSpec/Feeds.lean`,
 * `isRootedDeep_iff`), a clause of `Proof.bound` (RR-1) and of a rule's
 * check at policy load (`Rule.check`). {@link boundErrors} reads it as that
 * clause.
 *
 * Rooting is what lets a feed reach facts at all: Jinaga walks edges out of
 * the facts it was given, and an existential condition only filters the
 * candidates a path condition produced, so a match with no path condition
 * names no candidates.
 *
 * Where a match has one, this does not ask where it is written. {@link
 * validateSpecification} does, and is the check an authoring boundary wants;
 * this is the check RR-1 wants, so that a read jinaga-spec calls bound is
 * not refused here. Lean's `Specification` has no conditions on its givens,
 * and neither does this: `boundErrors` refuses a proof that has them, and
 * `validateSpecification` reports an unrooted match inside one.
 *
 * @param specification The specification to check.
 * @returns One message per unrooted match, or an empty array if every match has a path condition.
 */
export function rootedErrors(specification: Specification): string[] {
    const errors: string[] = [];
    rootedMatches(specification.matches, errors);
    rootedProjection(specification.projection, errors);
    return errors;
}

function rootedMatches(matches: Match[], errors: string[]) {
    for (const match of matches) {
        if (!match.conditions.some(isPathCondition)) {
            errors.push(`The match for '${match.unknown.name}' has no path condition. ` +
                `An existential condition can only filter a match, so it cannot be the only condition. ` +
                `Join '${match.unknown.name}' to a given or a prior label with a path condition.`);
        }
        for (const condition of match.conditions) {
            if (!isPathCondition(condition)) {
                rootedMatches(condition.matches, errors);
            }
        }
    }
}

function rootedProjection(projection: Projection, errors: string[]) {
    if (projection.type === "composite") {
        for (const component of projection.components) {
            if (component.type === "specification") {
                rootedMatches(component.matches, errors);
                rootedProjection(component.projection, errors);
            }
        }
    }
}

/**
 * Report a name that more than one given declares
 * (jinaga-spec's `Specification.givensNamedOnce`).
 *
 * This is not part of {@link wellFormedErrors}: such a specification is well
 * formed, and jinaga-spec's well-formedness vector `given-named-twice` says so.
 * jinaga-spec requires a replicator to refuse it when a reader's
 * specification is accepted for a read or a feed: with two givens of one name,
 * which fact a match joined to that name starts from depends on how the givens
 * are bound, so no distribution rule's guarantee about what it shares holds
 * for that read. Call it wherever a specification that has not been parsed
 * enters, such as a replicator receiving one as JSON.
 *
 * Within this library, `SpecificationParser` refuses a duplicate given as it
 * reads, `DistributionRules` refuses a rule or user specification built with
 * one, and the fluent API names its givens `p1`, `p2`, ... and cannot produce
 * one. `wellFormedErrors` and `assertWellFormed` do not check it.
 *
 * Only the top-level givens are checked. A child specification declares no
 * givens, and a label it declares that is already in scope is reported by
 * {@link wellFormedErrors}.
 *
 * @param specification The specification to check.
 * @returns One message per name declared more than once, or an empty array.
 */
export function givenNameErrors(specification: Specification): string[] {
    const names = specification.given.map(g => g.label.name);
    const repeated = new Set(names.filter((name, i) => names.indexOf(name) !== i));
    return [...repeated].map(name => `The name '${name}' has already been used.`);
}

/**
 * Check matches and the projection that follows them. A child specification in
 * the projection goes on from its parent: its matches see `scope` and the
 * parent's matches, and its projection sees those and its own.
 */
function checkSpecification(scope: string[], matches: Match[], projection: Projection, errors: string[]) {
    checkScope(scope, matches, errors);
    const declared = scope.concat(matches.map(m => m.unknown.name));
    for (const label of projectedLabels(projection)) {
        if (!declared.includes(label)) {
            errors.push(`The projection names the label '${label}', which has not been defined.`);
        }
    }
    if (projection.type === "composite") {
        for (const component of projection.components) {
            if (component.type === "specification") {
                checkSpecification(declared, component.matches, component.projection, errors);
            }
        }
    }
}

/**
 * Check a specification, and vouch for it: the result is the type that
 * functions relying on a well-formed specification take. Do this once, where a
 * specification enters the library.
 *
 * @param specification The specification to check.
 * @param description Names the specification in the error message.
 */
export function assertWellFormed(specification: Specification, description: string): WellFormedSpecification {
    throwIfInvalid(validateSpecification(specification).concat(wellFormedErrors(specification)), description);
    return specification as WellFormedSpecification;
}

function throwIfInvalid(errors: string[], description: string) {
    if (errors.length > 0) {
        throw new Error(`${description} is not valid. ${errors.join(" ")}`);
    }
}

function checkNotReserved(name: string, errors: string[]) {
    if (name.startsWith(reservedLabelPrefix)) {
        errors.push(`The name '${name}' is reserved: labels that begin with '${reservedLabelPrefix}' belong to the split.`);
    }
}

function checkScope(scope: string[], matches: Match[], errors: string[]) {
    for (const match of matches) {
        const name = match.unknown.name;
        if (scope.includes(name)) {
            errors.push(`The name '${name}' has already been used.`);
        }
        checkNotReserved(name, errors);
        for (const condition of match.conditions) {
            if (condition.type === "path") {
                if (!scope.includes(condition.labelRight)) {
                    errors.push(`The label '${condition.labelRight}' has not been defined.`);
                }
            }
            else {
                checkScope([name, ...scope], condition.matches, errors);
            }
        }
        scope = [name, ...scope];
    }
}

function projectedLabels(projection: Projection): string[] {
    return projection.type === "composite"
        ? projection.components.flatMap(c => c.type === "specification" ? [] : [c.label])
        : [projection.label];
}

function validateMatches(matches: Match[], errors: string[]) {
    for (const match of matches) {
        const error = matchStructureError(match);
        if (error) {
            errors.push(error);
        }
        for (const condition of match.conditions) {
            if (!isPathCondition(condition)) {
                validateMatches(condition.matches, errors);
            }
        }
    }
}

function validateProjection(projection: Projection, errors: string[]) {
    if (projection.type === "composite") {
        for (const component of projection.components) {
            if (component.type === "specification") {
                validateMatches(component.matches, errors);
                validateProjection(component.projection, errors);
            }
        }
    }
}
