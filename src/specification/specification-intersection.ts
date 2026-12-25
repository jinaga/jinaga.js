import { User } from "../model/user";
import {
    Condition,
    ExistentialCondition,
    Match,
    NamedComponentProjection,
    Projection,
    Specification,
    SpecificationGiven
} from "./specification";
import { Invalid } from "./specification-parser";

/**
 * Rename labels in a specification according to a mapping.
 *
 * The transformation is "alpha" in the lambda-calculus sense — it preserves
 * meaning by renaming bound names consistently. Used by intersection to avoid
 * label collisions when merging a distribution rule's user spec into the
 * caller's spec.
 */
export function alphaTransform(spec: Specification, mapping: Record<string, string>): Specification {
    if (spec === null || spec === undefined) {
        throw new Invalid("Specification is required");
    }
    if (mapping === null || mapping === undefined) {
        throw new Invalid("Mapping is required");
    }

    const allLabels = new Set<string>();
    function collectLabels(spec: Specification) {
        spec.given.forEach(g => {
            allLabels.add(g.label.name);
            g.conditions.forEach(c => collectConditionLabels(c));
        });
        spec.matches.forEach(m => {
            allLabels.add(m.unknown.name);
            m.conditions.forEach(c => collectConditionLabels(c));
        });
        collectProjectionLabels(spec.projection);
    }
    function collectConditionLabels(condition: Condition) {
        if (condition.type === "path") {
            allLabels.add(condition.labelRight);
        } else if (condition.type === "existential") {
            condition.matches.forEach(m => {
                allLabels.add(m.unknown.name);
                m.conditions.forEach(c => collectConditionLabels(c));
            });
        }
    }
    function collectProjectionLabels(projection: Projection) {
        if (projection.type === "composite") {
            projection.components.forEach(c => collectComponentLabels(c));
        } else if (projection.type === "field" || projection.type === "hash" || projection.type === "fact") {
            allLabels.add(projection.label);
        }
    }
    function collectComponentLabels(component: NamedComponentProjection) {
        if (component.type === "specification") {
            component.matches.forEach(m => {
                allLabels.add(m.unknown.name);
                m.conditions.forEach(c => collectConditionLabels(c));
            });
            collectProjectionLabels(component.projection);
        } else if (component.type === "field" || component.type === "hash" || component.type === "fact") {
            allLabels.add(component.label);
        }
    }
    collectLabels(spec);

    const mappedValues = Object.values(mapping);
    const uniqueMappedValues = new Set(mappedValues);
    if (uniqueMappedValues.size !== mappedValues.length) {
        throw new Invalid("Mapping contains duplicate target names");
    }

    const mappedKeys = new Set(Object.keys(mapping));
    for (const label of allLabels) {
        if (!mappedKeys.has(label)) {
            if (uniqueMappedValues.has(label)) {
                throw new Invalid(`Mapped name '${label}' conflicts with existing unmapped label`);
            }
        }
    }

    const transformLabel = (name: string) => mapping[name] || name;

    const transformGiven = (given: SpecificationGiven): SpecificationGiven => ({
        label: { ...given.label, name: transformLabel(given.label.name) },
        conditions: given.conditions.map(transformCondition) as ExistentialCondition[]
    });

    const transformMatch = (match: Match): Match => ({
        unknown: { ...match.unknown, name: transformLabel(match.unknown.name) },
        conditions: match.conditions.map(transformCondition)
    });

    const transformCondition = (condition: Condition): Condition => {
        if (condition.type === "path") {
            return {
                ...condition,
                labelRight: transformLabel(condition.labelRight)
            };
        } else if (condition.type === "existential") {
            return {
                ...condition,
                matches: condition.matches.map(transformMatch)
            };
        }
        return condition;
    };

    const transformProjection = (projection: Projection): Projection => {
        if (projection.type === "composite") {
            return {
                ...projection,
                components: projection.components.map(transformComponent)
            };
        } else if (projection.type === "field" || projection.type === "hash" || projection.type === "fact") {
            return {
                ...projection,
                label: transformLabel(projection.label)
            };
        }
        return projection;
    };

    const transformComponent = (component: NamedComponentProjection): NamedComponentProjection => {
        if (component.type === "specification") {
            return {
                ...component,
                matches: component.matches.map(transformMatch),
                projection: transformProjection(component.projection)
            };
        } else if (component.type === "field" || component.type === "hash" || component.type === "fact") {
            return {
                ...component,
                label: transformLabel(component.label)
            };
        }
        return component;
    };

    return {
        given: spec.given.map(transformGiven),
        matches: spec.matches.map(transformMatch),
        projection: transformProjection(spec.projection)
    };
}

/**
 * Name of the synthetic given that the intersection introduces. It binds to
 * the user fact whose authorization the spec is being filtered for, so the
 * intersected spec returns empty when that user isn't authorized and fills
 * in when they are.
 */
export const DISTRIBUTION_USER_LABEL = "distributionUser";

/**
 * Every label the specification names, at any depth: its givens, the unknowns
 * of its matches and of the existential conditions nested in those and in its
 * givens' conditions, and the labels its projection names. A path condition's
 * `labelRight` always names one of those, so it contributes nothing of its
 * own.
 */
export function labelsOfSpecification(specification: Specification): Set<string> {
    const labels = new Set<string>();
    function visitMatches(matches: Match[]) {
        for (const match of matches) {
            labels.add(match.unknown.name);
            for (const condition of match.conditions) {
                if (condition.type === "existential") {
                    visitMatches(condition.matches);
                }
            }
        }
    }
    for (const given of specification.given) {
        labels.add(given.label.name);
        for (const condition of given.conditions) {
            visitMatches(condition.matches);
        }
    }
    visitMatches(specification.matches);
    collectProjection(specification.projection);
    function collectProjection(projection: Projection) {
        if (projection.type === "fact" || projection.type === "field" || projection.type === "hash") {
            labels.add(projection.label);
        } else if (projection.type === "composite") {
            for (const component of projection.components) {
                if (component.type === "fact" || component.type === "field" || component.type === "hash") {
                    labels.add(component.label);
                } else if (component.type === "specification") {
                    visitMatches(component.matches);
                    collectProjection(component.projection);
                }
            }
        }
    }
    return labels;
}

/**
 * A name derived from `preferred` that no name in `taken` holds. `preferred`
 * itself when it is free.
 */
export function unusedLabel(preferred: string, taken: Set<string>): string {
    let candidate = preferred;
    let counter = 1;
    while (taken.has(candidate)) {
        candidate = preferred + counter;
        counter++;
    }
    return candidate;
}

/**
 * The matches of a specification whose projected fact is pinned to a given,
 * and the type that given takes.
 */
export interface PinnedProjection {
    /** The specification's matches, with the projected fact pinned. */
    matches: Match[];
    /** The type of the fact the specification projects, which the pinned given takes. */
    projectedType: string;
    /**
     * An unknown of `matches` that names the pinned fact. It is the label the
     * specification projects when that is an unknown, and the synthesized
     * identity match when the specification projects a given, so a caller
     * that reads these matches can project an unknown whatever the
     * specification projects.
     */
    pinnedLabel: string;
}

/**
 * Pin the one fact a specification projects to a given it does not declare
 * itself, so that reading it with that given bound to a fact asks whether the
 * specification names *that* fact, rather than listing every fact it names.
 *
 * The projected label is either the unknown of one of the specification's own
 * matches, in which case the pin is one more path condition on that match, or
 * one of its givens, in which case it is a synthesized identity match tying
 * the two together. `reservedLabels` names labels that synthesized match may
 * not take, for a caller that merges these matches into another
 * specification.
 *
 * The given itself stays the caller's to add, named `pinnedGivenName` and
 * typed `projectedType`, because the two callers put it in different given
 * lists: the distribution engine appends it to the user query's own givens,
 * and the intersection appends it to the givens of the specification the rule
 * gates.
 */
export function pinProjectedFactToGiven(
    specification: Specification,
    pinnedGivenName: string,
    reservedLabels?: Iterable<string>
): PinnedProjection {
    if (specification.projection.type !== "fact") {
        throw new Error("The specification must have a fact projection.");
    }
    const projectedLabel = specification.projection.label;
    const pinCondition: Condition = {
        type: "path",
        labelRight: pinnedGivenName,
        rolesLeft: [],
        rolesRight: []
    };
    const projectedMatch = specification.matches.find(m => m.unknown.name === projectedLabel);
    if (projectedMatch) {
        return {
            projectedType: projectedMatch.unknown.type,
            pinnedLabel: projectedLabel,
            matches: specification.matches.map(match => match.unknown.name === projectedLabel ? {
                ...match,
                conditions: [...match.conditions, pinCondition]
            } : match)
        };
    }

    // The specification projects a given directly (e.g. `select(user => user)`).
    // Synthesize an identity match that ties that given to the pinned one.
    const projectedGiven = specification.given.find(g => g.label.name === projectedLabel);
    if (!projectedGiven) {
        throw new Error("The specification must have a match or given for the projected fact.");
    }
    const taken = new Set<string>([
        ...labelsOfSpecification(specification),
        ...(reservedLabels ?? []),
        pinnedGivenName
    ]);
    const synthesized = unusedLabel(`dist_${projectedLabel}`, taken);
    return {
        projectedType: projectedGiven.label.type,
        pinnedLabel: synthesized,
        matches: [
            ...specification.matches,
            {
                unknown: {
                    name: synthesized,
                    type: projectedGiven.label.type
                },
                conditions: [
                    {
                        type: "path",
                        labelRight: projectedLabel,
                        rolesLeft: [],
                        rolesRight: []
                    },
                    pinCondition
                ]
            }
        ]
    };
}

/**
 * Intersect a specification with a distribution rule's user specification,
 * producing a specification whose result set is gated by the rule.
 *
 * Mechanic: add a synthetic `distributionUser` given (a `Jinaga.User`), then
 * lift the rule's user-spec matches into the target spec as top-level
 * matches (alpha-renamed to avoid collisions), and the conditions it writes
 * on its givens onto the target's givens in their place. Pin the rule's projected
 * user label to `distributionUser` with an extra path condition; if the
 * rule projects a given directly, synthesize an in-spec equality match.
 *
 * Lifting into top-level matches (rather than wrapping in an existential
 * on a synthetic anchor) gives every new label a path condition into the
 * spec graph — so the connectivity check and `shakeTree` in the inverter
 * walk it the same way they walk any other spec. The inverter then
 * naturally produces inverses for the authorizing fact pattern, and a
 * subscriber sees results materialize the moment the auth fact arrives —
 * no client-side retry, no observer.loaded().catch() guard.
 *
 * For typical "share with admin" rules each (start, distributionUser) tuple
 * admits at most one authorizing path, so lifted matches don't multiply
 * the output. Specs that authorize via multiple distinct paths (e.g., user
 * is both creator and administrator) may see duplicated rows; observer-
 * level dedup is the safety net there.
 */
export function intersectSpecificationWithDistributionRule(
    specification: Specification,
    ruleSpecification: Specification,
    givenMapping?: Record<string, string>
): Specification {
    if (specification === null || specification === undefined) {
        throw new Error("Specification is required");
    }
    if (ruleSpecification === null || ruleSpecification === undefined) {
        throw new Error("Rule specification is required");
    }
    if (givenMapping !== undefined) {
        // Each of the rule's givens takes the given of the specification
        // that `givenMapping` names, whatever either is called.
        ruleSpecification = bindRuleGivens(specification, ruleSpecification, givenMapping);
    }
    if (specification.given.length !== ruleSpecification.given.length) {
        throw new Error("The number of givens in the rule specification must match the number of givens in the original specification.");
    }
    for (let i = 0; i < specification.given.length; i++) {
        const given = specification.given[i];
        const ruleGiven = ruleSpecification.given[i];
        if (given.label.type !== ruleGiven.label.type) {
            throw new Error("The givens in the rule specification must have the same types as the givens in the original specification.");
        }
    }

    const ruleProjection = ruleSpecification.projection;
    if (ruleProjection.type !== "fact") {
        throw new Error("Distribution rule specification must have a fact projection.");
    }
    const projectedLabel = ruleProjection.label;

    // The user can come from either an unknown match or directly from a given.
    const distributionUserMatch = ruleSpecification.matches.find(m => m.unknown.name === projectedLabel);
    const projectedFromGiven = ruleSpecification.given.find(g => g.label.name === projectedLabel);
    if (!distributionUserMatch && !projectedFromGiven) {
        throw new Error("Distribution rule specification must have a match or given for the projected user fact.");
    }
    const projectedType = distributionUserMatch ? distributionUserMatch.unknown.type : projectedFromGiven!.label.type;
    if (projectedType !== User.Type) {
        throw new Error("Distribution rule specification must project a user fact.");
    }

    // Collect every label name that already exists in either spec so we can
    // pick non-colliding names for the rule's unknowns. The new synthetic
    // given is also reserved.
    const originalLabels = new Set<string>();
    function collectAllLabels(spec: Specification) {
        spec.given.forEach(g => originalLabels.add(g.label.name));
        function visitMatches(matches: Match[]) {
            matches.forEach(m => {
                originalLabels.add(m.unknown.name);
                m.conditions.forEach(c => {
                    if (c.type === "existential") visitMatches(c.matches);
                });
            });
        }
        spec.given.forEach(g => g.conditions.forEach(c => visitMatches(c.matches)));
        visitMatches(spec.matches);
        if (spec.projection.type === "fact" || spec.projection.type === "field" || spec.projection.type === "hash") {
            originalLabels.add(spec.projection.label);
        } else if (spec.projection.type === "composite") {
            spec.projection.components.forEach(c => {
                if (c.type === "fact" || c.type === "field" || c.type === "hash") {
                    originalLabels.add(c.label);
                }
            });
        }
    }
    collectAllLabels(specification);
    collectAllLabels(ruleSpecification);
    originalLabels.add(DISTRIBUTION_USER_LABEL);

    // Rename every rule unknown to a non-colliding dist_-prefixed name. The
    // shared given names stay the same so the rule's path conditions still
    // reference the original givens. Walk nested existentials too: an
    // unknown introduced inside `match.conditions.matches` (e.g. a
    // `notExists(...)` revocation) is also a label the rule binds, and
    // skipping it leaves the original name in place, which can collide
    // with a caller-spec label.
    const ruleGivenNames = new Set(ruleSpecification.given.map(g => g.label.name));
    const ruleUnknowns = new Set<string>();
    function collectRuleUnknowns(matches: Match[]) {
        for (const m of matches) {
            if (!ruleGivenNames.has(m.unknown.name)) {
                ruleUnknowns.add(m.unknown.name);
            }
            for (const condition of m.conditions) {
                if (condition.type === "existential") {
                    collectRuleUnknowns(condition.matches);
                }
            }
        }
    }
    collectRuleUnknowns(ruleSpecification.matches);
    // A condition the rule writes on a given binds unknowns too.
    for (const given of ruleSpecification.given) {
        for (const condition of given.conditions) {
            collectRuleUnknowns(condition.matches);
        }
    }
    const mapping: Record<string, string> = {};
    for (const unknown of ruleUnknowns) {
        let newName = "dist_" + unknown;
        let counter = 1;
        while (originalLabels.has(newName)) {
            newName = "dist_" + unknown + counter;
            counter++;
        }
        mapping[unknown] = newName;
        originalLabels.add(newName);
    }

    const transformedRuleSpec = alphaTransform(ruleSpecification, mapping);

    // Lift the rule's matches into top-level matches with the projected
    // user pinned to the new `distributionUser` given.
    const { matches: liftedMatches } = pinProjectedFactToGiven(
        transformedRuleSpec,
        DISTRIBUTION_USER_LABEL,
        originalLabels
    );

    const distributionUserGiven: SpecificationGiven = {
        label: {
            name: DISTRIBUTION_USER_LABEL,
            type: User.Type
        },
        conditions: []
    };

    // Each given keeps its own conditions and takes those the rule writes on
    // the rule's given in its place, so the branch admits exactly the users
    // the rule's user query names when it is read directly.
    return {
        given: [
            ...specification.given.map((given, i) => {
                const ruleConditions = transformedRuleSpec.given[i].conditions;
                return ruleConditions.length === 0 ? given : {
                    label: given.label,
                    conditions: [...given.conditions, ...ruleConditions]
                };
            }),
            distributionUserGiven
        ],
        // Lifted matches go before the original spec matches so the auth
        // path is established and connected before the spec's own matches
        // produce candidates.
        matches: [...liftedMatches, ...specification.matches],
        projection: specification.projection
    };
}

/**
 * The rule's user specification with its givens bound to the
 * specification's: `givenMapping` takes the name of each of the rule's
 * givens to the name of the specification's given it takes. The result has
 * the specification's givens, in its order, each with the conditions the
 * rule writes on the givens that take it, and the rule's matches with each
 * given renamed. Its unknowns are renamed apart from every label of both, so
 * that renaming a given cannot capture one; the intersection renames them
 * again. A rule given the mapping leaves out has no fact, so it is refused.
 */
function bindRuleGivens(
    specification: Specification,
    ruleSpecification: Specification,
    givenMapping: Record<string, string>
): Specification {
    for (const ruleGiven of ruleSpecification.given) {
        const name = givenMapping[ruleGiven.label.name];
        const given = specification.given.find(g => g.label.name === name);
        if (!given) {
            throw new Error(`The rule's given '${ruleGiven.label.name}' takes no given of the specification.`);
        }
        if (given.label.type !== ruleGiven.label.type) {
            throw new Error("The givens in the rule specification must have the same types as the givens in the original specification.");
        }
    }
    const taken = new Set<string>([
        ...specification.given.map(g => g.label.name),
        ...ruleSpecification.given.map(g => g.label.name)
    ]);
    const unknowns: string[] = [];
    function collect(matches: Match[]) {
        for (const m of matches) {
            unknowns.push(m.unknown.name);
            taken.add(m.unknown.name);
            for (const c of m.conditions) {
                if (c.type === "existential") collect(c.matches);
            }
        }
    }
    collect(ruleSpecification.matches);
    for (const g of ruleSpecification.given) {
        for (const c of g.conditions) collect(c.matches);
    }
    const mapping: Record<string, string> = {};
    for (const g of ruleSpecification.given) {
        mapping[g.label.name] = givenMapping[g.label.name];
    }
    for (const unknown of unknowns) {
        if (mapping[unknown] !== undefined) continue;
        let candidate = "bound_" + unknown;
        let counter = 1;
        while (taken.has(candidate)) {
            candidate = "bound_" + unknown + counter;
            counter++;
        }
        taken.add(candidate);
        mapping[unknown] = candidate;
    }
    const renamed = alphaTransform(ruleSpecification, mapping);
    // Each condition the rule writes on a given moves, renamed, to the
    // specification's given that the rule's given takes.
    return {
        given: specification.given.map(g => ({
            label: g.label,
            conditions: renamed.given
                .filter(r => r.label.name === g.label.name)
                .flatMap(r => r.conditions)
        })),
        matches: renamed.matches,
        projection: renamed.projection
    };
}

/**
 * True if `specification` carries the synthetic `distributionUser` given —
 * i.e., it has the surface shape an intersected spec would have.
 *
 * **Not a security boundary.** The shape is trivially forgeable by a caller
 * (anyone can author a spec with a given named `distributionUser` of type
 * `Jinaga.User`), so this MUST NOT be used to bypass authorization checks.
 * Nor is there any other marker to trust: an intersected specification's
 * feeds hold facts no rule shares with the reader (jinaga-spec#93), so a
 * replicator decides each of them like any other feed. Keep this helper for
 * diagnostic/serialization purposes only.
 */
export function specificationHasIntersection(specification: Specification): boolean {
    return specification.given.some(g =>
        g.label.name === DISTRIBUTION_USER_LABEL && g.label.type === User.Type
    );
}
