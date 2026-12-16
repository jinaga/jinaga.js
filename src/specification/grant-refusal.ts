import { feedForm } from "./feeds";
import { Grant, beforeIn, grantContext, grantInsideCondition, grantWrittenAfter, needed, paths, reach } from "./grants";
import { Invalid } from "./invalid";
import { Condition, ExistentialCondition, Match, Projection, Specification } from "./specification";
import { freeLabels } from "./inverse-candidates";
import { validateSpecification, wellFormedErrors } from "./specification-validation";
import { detectDisconnectedSpecification, writtenLabels } from "./UnionFind";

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

/** Whether the specification is well formed, rooted and connected, as a read must be before its grants are checked. */
function isReadable(specification: Specification): boolean {
    if (wellFormedErrors(specification).length > 0 || validateSpecification(specification).length > 0) {
        return false;
    }
    try {
        detectDisconnectedSpecification(specification);
        return true;
    }
    catch {
        return false;
    }
}

/**
 * The specification with the first list of matches, as written, that `change`
 * rewrites replaced: the top-level matches, those of each condition at any
 * depth, and those of each child specification. Undefined if `change`
 * rewrites none.
 */
function rewriteList(specification: Specification, change: (matches: Match[]) => Match[] | undefined): Specification | undefined {
    const inMatches = (matches: Match[]): Match[] | undefined => {
        const changed = change(matches);
        if (changed) {
            return changed;
        }
        for (let i = 0; i < matches.length; i++) {
            const conditions = matches[i].conditions;
            for (let j = 0; j < conditions.length; j++) {
                const condition = conditions[j];
                if (condition.type !== "existential") {
                    continue;
                }
                const inner = inMatches(condition.matches);
                if (inner) {
                    const rewritten: Condition[] = conditions.map((c, k) => k === j ? { ...condition, matches: inner } : c);
                    return matches.map((m, k) => k === i ? { ...m, conditions: rewritten } : m);
                }
            }
        }
        return undefined;
    };
    const inProjection = (projection: Projection): Projection | undefined => {
        if (projection.type !== "composite") {
            return undefined;
        }
        for (let i = 0; i < projection.components.length; i++) {
            const component = projection.components[i];
            if (component.type !== "specification") {
                continue;
            }
            const matches = inMatches(component.matches);
            const replaced = matches ? { ...component, matches } :
                (() => { const inner = inProjection(component.projection); return inner ? { ...component, projection: inner } : undefined; })();
            if (replaced) {
                return { ...projection, components: projection.components.map((c, k) => k === i ? replaced : c) };
            }
        }
        return undefined;
    };
    const matches = inMatches(specification.matches);
    if (matches) {
        return { ...specification, matches };
    }
    const projection = inProjection(specification.projection);
    return projection ? { ...specification, projection } : undefined;
}

/** Every list of matches as written, in the order `rewriteList` visits them. */
function writtenLists(specification: Specification): Match[][] {
    const lists: Match[][] = [];
    rewriteList(specification, matches => { lists.push(matches); return undefined; });
    return lists;
}

const indexOf = (matches: Match[], label: string) => matches.findIndex(m => m.unknown.name === label);

/**
 * The negative conditions of the list `matches` that placement checks with
 * the match `host`, written on another match of the list: each names `host`,
 * and no match of the list after it.
 */
function conditionsReadingHost(matches: Match[], host: string): { holder: string; condition: ExistentialCondition }[] {
    const hostIndex = indexOf(matches, host);
    const later = matches.slice(hostIndex + 1).map(m => m.unknown.name);
    return matches.flatMap(m => m.unknown.name === host ? [] : m.conditions.flatMap(condition => {
        if (condition.type !== "existential" || condition.exists) {
            return [];
        }
        const named = freeLabels(condition);
        return named.includes(host) && !named.some(label => later.includes(label)) ? [{ holder: m.unknown.name, condition }] : [];
    }));
}

/** The matches that move with `grant` to just before `host`: those it needs after `host`, then itself. */
function movingWith(matches: Match[], host: string, grant: string): Match[] {
    const hostIndex = indexOf(matches, host);
    const grantIndex = indexOf(matches, grant);
    return [...needed(matches[grantIndex], matches.slice(0, grantIndex)).filter(m => matches.indexOf(m) > hostIndex), matches[grantIndex]];
}

/** Write `grant`, and the matches it needs that come after `host`, just before `host`. */
function grantBefore(matches: Match[], host: string, grant: string): Match[] | undefined {
    const hostIndex = indexOf(matches, host);
    const grantIndex = indexOf(matches, grant);
    if (hostIndex < 0 || grantIndex <= hostIndex) {
        return undefined;
    }
    const moving = movingWith(matches, host, grant);
    const rest = matches.filter(m => !moving.includes(m));
    const at = indexOf(rest, host);
    return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

/** Move the negative conditions that read `host`, written on other matches, onto `host`. */
function conditionsOntoHost(matches: Match[], host: string): Match[] | undefined {
    const moved = conditionsReadingHost(matches, host).map(r => r.condition);
    if (moved.length === 0) {
        return undefined;
    }
    return matches.map(m => m.unknown.name === host
        ? { ...m, conditions: [...m.conditions, ...moved] }
        : { ...m, conditions: m.conditions.filter(c => !moved.includes(c as ExistentialCondition)) });
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const conditionName = (condition: ExistentialCondition) => `the negative condition that matches '${condition.matches[0]?.unknown.name}'`;

function describeGrantAfter(specification: Specification, form: Specification, found: Grant): string {
    const name = writtenName(specification, form);
    const grant = name(found.grant.unknown.name);
    const host = name(found.host.unknown.name);
    const givens = givensOnlyGrantReaches(form, found);
    const intro = `Grant written after what it grants. The match '${host}' is granted by '${grant}', written after it: ` +
        `'${grant}' joins ${givensNamed(givens)}, which '${host}' does not reach, so it decides who may see '${host}'. `;

    // Where the negative conditions checked with the host are written. Placement
    // checks a condition with the last match it reads, wherever it is written.
    const list = writtenLists(specification).find(matches => indexOf(matches, host) >= 0 && indexOf(matches, grant) >= 0);
    const elsewhere = list ? conditionsReadingHost(list, host) : [];
    const own = list ? list[indexOf(list, host)].conditions.some(c => c.type === "existential" && !c.exists) : true;
    const holders = [...new Set(elsewhere.map(r => r.holder))];
    const conditions = elsewhere.length === 0 || own
        ? `'${host}' has a negative condition${elsewhere.length === 0 ? "" : `, and ${elsewhere.map(r => conditionName(r.condition)).join(" and ")} reads '${host}' and is written on ${quoted(holders)}`}`
        : `${capitalized(elsewhere.map(r => conditionName(r.condition)).join(" and "))} reads '${host}' and is written on ${quoted(holders)}, so it is checked with '${host}'`;
    const why = `${conditions}. The feed that carries the facts of such a condition is cut before it reaches '${grant}', ` +
        `so it would send them to readers '${grant}' does not admit. `;

    // Offer a rewrite only when the rewritten specification is accepted, or
    // when what it still refuses elsewhere has an offered rewrite in turn.
    const offer = (rewritten: Specification | undefined, advice: string) => {
        if (!rewritten || !isReadable(rewritten)) {
            return undefined;
        }
        const resolved = resolvesBy(rewritten, 3);
        return resolved === undefined ? undefined
            : intro + why + advice + (resolved ? "" : " Then change what the refusal of the rewritten specification names.");
    };
    const reorder = list ? grantBefore(list, host, grant) : undefined;
    const needs = reorder ? movingWith(list!, host, grant).slice(0, -1).map(m => m.unknown.name) : [];
    const what = needs.length === 0
        ? `'${grant}'`
        : `'${grant}', and the ${needs.length === 1 ? "match" : "matches"} it needs, ${quoted(needs)},`;
    const placedFirst = elsewhere.map(r => conditionName(r.condition)).join(" and ");
    return offer(rewritten(specification, list, reorder),
            `Write ${what} before '${host}'. The two orders have the same results.`) ??
        offer(rewritten(specification, list, list && conditionsOntoHost(list, host) && grantBefore(conditionsOntoHost(list, host)!, host, grant)),
            `Write ${placedFirst} on '${host}', where it is checked, and then write ${what} before '${host}'. Both changes keep the results.`) ??
        intro + why +
        `A grant must be written before what it grants. No order of these matches does that and is accepted, ` +
        `so read what '${grant}' decides in a specification of its own, or restate the read so that '${grant}' comes before '${host}'.`;
}

/** The specification with the written list `list` replaced by `matches`. */
function rewritten(specification: Specification, list: Match[] | undefined, matches: Match[] | undefined): Specification | undefined {
    return list && matches ? rewriteList(specification, m => m === list ? matches : undefined) : undefined;
}

/**
 * Whether the specification is accepted (true), or is refused only for a
 * grant written after what it grants that an offered rewrite resolves in
 * turn, within `depth` rewrites (false); undefined when neither.
 */
function resolvesBy(specification: Specification, depth: number): boolean | undefined {
    const form = feedForm(specification);
    const after = grantWrittenAfter(form);
    if (after === undefined) {
        return grantInsideCondition(form) === undefined ? true : undefined;
    }
    if (depth === 0) {
        return undefined;
    }
    const name = writtenName(specification, form);
    const host = name(after.host.unknown.name);
    const grant = name(after.grant.unknown.name);
    const list = writtenLists(specification).find(matches => indexOf(matches, host) >= 0 && indexOf(matches, grant) >= 0);
    if (!list) {
        return undefined;
    }
    const onto = conditionsOntoHost(list, host);
    for (const candidate of [grantBefore(list, host, grant), onto && grantBefore(onto, host, grant)]) {
        const next = rewritten(specification, list, candidate);
        if (next && isReadable(next) && resolvesBy(next, depth - 1) !== undefined) {
            return false;
        }
    }
    return undefined;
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
    // Offer the rewrite only when the rewritten specification is accepted, or
    // what it still refuses has an offered rewrite in turn.
    const list = writtenLists(specification).find(matches => indexOf(matches, host) >= 0);
    const out = rewritten(specification, list, list && grantOutOf(list, host, grant));
    const resolved = out && isReadable(out) ? resolvesBy(out, 3) : undefined;
    const advice = resolved === undefined
        ? `A grant must be written as a match of its own, outside the conditions of what it grants. ` +
          `Taking '${grant}' out of the condition as it is written is not accepted here, ` +
          `so read what '${grant}' decides in a specification of its own, or restate the read so that '${grant}' is a match of its own.`
        : `Write '${grant}' as a match of its own, not inside a condition. ` +
          `Written so, the read returns one result for each '${grant}' it matches, not one for each '${host}': ` +
          `a '${host}' with two of them is returned twice.` +
          (resolved ? "" : " Then change what the refusal of the rewritten specification names.");
    return `Grant written inside a condition. The match '${grant}', inside a condition of '${host}', grants '${host}' access: ` +
        `it joins ${givensNamed(givens)}, which '${host}' does not reach. ` +
        `'${grant}' has a negative condition, and '${host}' has another outside '${grant}'. ` +
        `The feeds of each of these negative conditions would have to carry the facts of the other, ` +
        `so a replica could neither send nor withhold them consistently. ` +
        advice;
}

/**
 * Take `grant` out of the positive conditions of `host`, at any depth, and
 * write it as a match of its own just after `host`. A condition left with no
 * matches is dropped.
 */
function grantOutOf(matches: Match[], host: string, grant: string): Match[] | undefined {
    const hostIndex = indexOf(matches, host);
    if (hostIndex < 0) {
        return undefined;
    }
    let taken: Match | undefined;
    const without = (m: Match): Match => ({
        ...m,
        conditions: m.conditions.flatMap((c): Condition[] => {
            if (c.type !== "existential" || !c.exists || taken) {
                return [c];
            }
            const found = c.matches.find(x => x.unknown.name === grant);
            if (found) {
                taken = found;
                const rest = c.matches.filter(x => x !== found);
                return rest.length === 0 ? [] : [{ ...c, matches: rest }];
            }
            return [{ ...c, matches: c.matches.map(without) }];
        })
    });
    const host2 = without(matches[hostIndex]);
    if (!taken) {
        return undefined;
    }
    return [...matches.slice(0, hostIndex), host2, taken, ...matches.slice(hostIndex + 1)];
}
