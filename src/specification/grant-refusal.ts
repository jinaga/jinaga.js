import { feedForm } from "./feeds";
import { Grant, beforeIn, grantContext, grantInsideCondition, grantWrittenAfter, needed, paths, reach } from "./grants";
import { Invalid } from "./invalid";
import { Match, Projection, Specification } from "./specification";
import { writtenLabels } from "./UnionFind";

export class MisplacedGrantError extends Invalid {
    constructor(message: string) {
        super(message);
        this.name = "MisplacedGrantError";
    }
}

/**
 * Refuse a read, or the share specification of a distribution rule, that
 * writes a grant where its feeds cannot carry it.
 *
 * A grant of a match is another match of the same level that joins a given
 * the match and the matches it needs do not reach, and that does not need
 * the match: it decides which readers may see the match. When the match has
 * a negative condition, the feed that carries that condition's facts must
 * carry the grant too, or a replica sends the match's facts to readers the
 * grant would refuse. jinaga-spec proves that the feeds withhold what a
 * reader may not see only when two writings are refused, at every level the
 * feeds are cut at (`Specification.isGrantsBefore` and
 * `Specification.isGrantsOutside`, `JinagaSpec/GrantCheck.lean`):
 *
 * 1. A grant written after the match it grants. The feeds are cut in the
 *    order the matches are written, so the feed of the match's negative
 *    condition has not reached a grant written after it.
 * 2. A grant written inside a positive condition of the match it grants,
 *    beside a negative condition outside it. The feeds of the grant's
 *    negative conditions and those of the match's would each need the
 *    other, and a replica would not converge.
 *
 * Both are decided on the form the feeds are cut from (`feedForm`), and the
 * refusal names the labels as the author wrote them. A user query of a
 * distribution rule or an authorization rule is run, never cut into feeds,
 * so neither is checked.
 */
export function detectMisplacedGrants(specification: Specification): void {
    const form = feedForm(specification);
    const after = grantWrittenAfter(form);
    if (after) {
        throw new MisplacedGrantError(describeGrantAfter(specification, form, after));
    }
    const inside = grantInsideCondition(form);
    if (inside) {
        throw new MisplacedGrantError(describeGrantInside(specification, form, inside));
    }
}

/** Every label the matches declare, at any depth, with its type. */
function declaredTypes(matches: Match[], types: Map<string, string>): void {
    for (const match of matches) {
        types.set(match.unknown.name, match.unknown.type);
        for (const condition of match.conditions) {
            if (condition.type === "existential") {
                declaredTypes(condition.matches, types);
            }
        }
    }
}

function projectionTypes(projection: Projection, types: Map<string, string>): void {
    if (projection.type !== "composite") {
        return;
    }
    for (const component of projection.components) {
        if (component.type === "specification") {
            declaredTypes(component.matches, types);
            projectionTypes(component.projection, types);
        }
    }
}

/**
 * Read a label of the form as the author wrote it: a gate as the given it
 * stands for, and a label renamed apart as the label it renames.
 */
function writtenName(specification: Specification, form: Specification): (label: string) => string {
    const types = new Map<string, string>();
    form.given.forEach(given => types.set(given.label.name, given.label.type));
    declaredTypes(form.matches, types);
    projectionTypes(form.projection, types);
    return writtenLabels(specification, types).name;
}

/** The givens the grant joins that the host and the matches it needs do not reach. */
function givensOnlyGrantReaches(form: Specification, { grant, host, level: L }: Grant): string[] {
    const context = grantContext(form);
    const reached = reach(context, [...needed(host, beforeIn(L, host)), host]);
    return [...new Set(reach(context, [grant]).filter(given => !reached.includes(given)))];
}

const quoted = (labels: string[]) => labels.map(label => `'${label}'`).join(" and ");
const givensNamed = (givens: string[]) => `${givens.length === 1 ? "the given" : "the givens"} ${quoted(givens)}`;

function describeGrantAfter(specification: Specification, form: Specification, found: Grant): string {
    const name = writtenName(specification, form);
    const L = found.level;
    const grant = name(found.grant.unknown.name);
    const host = name(found.host.unknown.name);
    const givens = givensOnlyGrantReaches(form, found);
    // The grant moves with the matches it needs that are not already before the host.
    const before = beforeIn(L, found.host).map(m => m.unknown.name);
    const alsoMoved = [...new Set(needed(found.grant, beforeIn(L, found.grant))
        .filter(m => !before.includes(m.unknown.name))
        .map(m => name(m.unknown.name)))];
    const what = alsoMoved.length === 0
        ? `'${grant}'`
        : `'${grant}', and the ${alsoMoved.length === 1 ? "match" : "matches"} it needs, ${quoted(alsoMoved)},`;
    return `Grant written after what it grants. The match '${host}' is granted by '${grant}', written after it: ` +
        `'${grant}' joins ${givensNamed(givens)}, which '${host}' does not reach, so it decides who may see '${host}'. ` +
        `'${host}' has a negative condition, and the feed that carries the facts of that condition is cut before it reaches '${grant}', ` +
        `so it would send them to readers '${grant}' does not admit. ` +
        `Write ${what} before '${host}'. The two orders have the same results.`;
}

function describeGrantInside(specification: Specification, form: Specification, found: Grant): string {
    const name = writtenName(specification, form);
    const L = found.level;
    const grant = name(found.grant.unknown.name);
    const host = name(found.host.unknown.name);
    // As `grantInsideCondition` reads them: the grant's own paths, against the
    // host's own paths and the matches the host needs.
    const context = grantContext(form);
    const reached = reach(context, [...needed(found.host, beforeIn(L, found.host)), paths(found.host)]);
    const givens = [...new Set(reach(context, [paths(found.grant)]).filter(given => !reached.includes(given)))];
    return `Grant written inside a condition. The match '${grant}', inside a condition of '${host}', grants '${host}' access: ` +
        `it joins ${givensNamed(givens)}, which '${host}' does not reach. ` +
        `'${grant}' has a negative condition, and '${host}' has another outside '${grant}'. ` +
        `The feeds of each of these negative conditions would have to carry the facts of the other, ` +
        `so a replica could neither send nor withhold them consistently. ` +
        `Write '${grant}' as a match of its own, not inside a condition.`;
}
