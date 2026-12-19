import { feedForm } from "./feeds";
import { Grant, beforeIn, grantContext, grantInsideCondition, grantWrittenAfter, needed, negativesOf, paths, reach } from "./grants";
import { relabelMatches } from "./inverse-candidates";
import { Invalid } from "./invalid";
import { Condition, Match, Projection, Specification } from "./specification";
import { validateSpecification, wellFormedErrors } from "./specification-validation";
import { detectDisconnectedSpecification } from "./UnionFind";

export class MisplacedGrantError extends Invalid {
    constructor(
        message: string,
        /**
         * Which of the two writings below the specification breaks. A
         * distribution rule reports it, because jinaga-spec's loader
         * distinguishes the two (`RuleRefusal.grantAfter` and `.grantInside`,
         * `JinagaSpec/Content.lean`).
         */
        public readonly refusal: "grantAfter" | "grantInside"
    ) {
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
    const refusal = misplacedGrantRefusal(specification);
    if (refusal) {
        throw new MisplacedGrantError(refusal.message, refusal.clause);
    }
}

/**
 * Which of the two writings above a specification breaks, and the refusal that
 * names it, or null if it breaks neither. {@link detectMisplacedGrants} throws
 * it as a {@link MisplacedGrantError} carrying the clause.
 */
export function misplacedGrantRefusal(specification: Specification): { clause: "grantAfter" | "grantInside"; message: string } | null {
    const form = feedForm(specification);
    const clause = grantWrittenAfter(form) !== undefined ? "grantAfter" as const
        : grantInsideCondition(form) !== undefined ? "grantInside" as const
        : undefined;
    return clause === undefined ? null : { clause, message: describeRefusal(specification) };
}

/*
 * The refusal is described on a copy of the specification in which every
 * match declares a label of its own: the label as written, then `#` and a
 * number. Placement and renaming keep a match's label, so the grant and the
 * match it grants, found on the feed form of that copy, are each one match as
 * written, wherever sibling child specifications or conditions reuse a name.
 * A rewrite is built on the copy and then read back with the labels as
 * written, which is the text the refusal advises.
 */

interface Tagged {
    specification: Specification;
    /** The label each match of the copy was written with. */
    written: Map<string, string>;
}

function tagged(specification: Specification): Tagged {
    const written = new Map<string, string>();
    const tag = (name: string) => {
        const label = `${name}#${written.size + 1}`;
        written.set(label, name);
        return label;
    };
    const inMatches = (matches: Match[], scope: Map<string, string>): { matches: Match[]; scope: Map<string, string> } => {
        const result = matches.map(match => {
            const label = tag(match.unknown.name);
            const inner = new Map(scope).set(match.unknown.name, label);
            const conditions = match.conditions.map((condition): Condition => condition.type === "path"
                ? { ...condition, labelRight: scope.get(condition.labelRight) ?? condition.labelRight }
                : { ...condition, matches: inMatches(condition.matches, inner).matches });
            scope = inner;
            return { unknown: { ...match.unknown, name: label }, conditions };
        });
        return { matches: result, scope };
    };
    const inProjection = (projection: Projection, scope: Map<string, string>): Projection => {
        if (projection.type !== "composite") {
            return { ...projection, label: scope.get(projection.label) ?? projection.label };
        }
        return {
            ...projection,
            components: projection.components.map(component => {
                if (component.type !== "specification") {
                    return { ...component, label: scope.get(component.label) ?? component.label };
                }
                const child = inMatches(component.matches, scope);
                return { ...component, matches: child.matches, projection: inProjection(component.projection, child.scope) };
            })
        };
    };
    const scope = new Map(specification.given.map(given => [given.label.name, given.label.name]));
    const given = specification.given.map(g => ({
        ...g,
        conditions: g.conditions.map(condition => ({ ...condition, matches: inMatches(condition.matches, scope).matches }))
    }));
    const top = inMatches(specification.matches, scope);
    return { specification: { given, matches: top.matches, projection: inProjection(specification.projection, top.scope) }, written };
}

function relabeled(specification: Specification, f: (label: string) => string): Specification {
    const inProjection = (projection: Projection): Projection => projection.type !== "composite"
        ? { ...projection, label: f(projection.label) }
        : {
            ...projection,
            components: projection.components.map(component => component.type === "specification"
                ? { ...component, matches: relabelMatches(f, component.matches), projection: inProjection(component.projection) }
                : { ...component, label: f(component.label) })
        };
    return {
        given: specification.given.map(g => ({
            ...g,
            conditions: g.conditions.map(condition => ({ ...condition, matches: relabelMatches(f, condition.matches) }))
        })),
        matches: relabelMatches(f, specification.matches),
        projection: inProjection(specification.projection)
    };
}

/** Whether `b` has the shape of `a` and each of its labels names the match the same place in `a` names. */
function sameBindings(a: Specification, b: Specification): boolean {
    const of = new Map<string, string>();
    const names = (x: string, y: string) => (of.get(y) ?? y) === x;
    const matches = (xs: Match[], ys: Match[]): boolean => xs.length === ys.length && xs.every((x, i) => {
        const y = ys[i];
        of.set(y.unknown.name, x.unknown.name);
        return x.conditions.length === y.conditions.length && x.conditions.every((c, j) => {
            const d = y.conditions[j];
            return c.type === "path"
                ? d.type === "path" && names(c.labelRight, d.labelRight)
                : d.type === "existential" && matches(c.matches, d.matches);
        });
    });
    const projections = (p: Projection, q: Projection): boolean => {
        if (p.type !== "composite" || q.type !== "composite") {
            return p.type !== "composite" && q.type !== "composite" && names(p.label, q.label);
        }
        return p.components.length === q.components.length && p.components.every((c, i) => {
            const d = q.components[i];
            return c.type === "specification"
                ? d.type === "specification" && matches(c.matches, d.matches) && projections(c.projection, d.projection)
                : d.type !== "specification" && names(c.label, d.label);
        });
    };
    return a.given.every((g, i) => g.conditions.every((c, j) => matches(c.matches, b.given[i].conditions[j].matches))) &&
        matches(a.matches, b.matches) && projections(a.projection, b.projection);
}

/** Where a match is written: its list of matches, the matches whose conditions hold it, outermost first, and the given whose condition holds it, if any. */
interface Site {
    list: Match[];
    match: Match;
    holders: Match[];
    given?: string;
}

function sitesOf(specification: Specification): Map<string, Site> {
    const sites = new Map<string, Site>();
    const visit = (list: Match[], holders: Match[], given?: string) => list.forEach(match => {
        sites.set(match.unknown.name, { list, match, holders, given });
        match.conditions.forEach(condition => {
            if (condition.type === "existential") {
                visit(condition.matches, [...holders, match], given);
            }
        });
    });
    specification.given.forEach(g => g.conditions.forEach(condition => visit(condition.matches, [], g.label.name)));
    visit(specification.matches, []);
    const children = (projection: Projection) => {
        if (projection.type === "composite") {
            projection.components.forEach(component => {
                if (component.type === "specification") {
                    visit(component.matches, []);
                    children(component.projection);
                }
            });
        }
    };
    children(specification.projection);
    return sites;
}

/** A specification described for a refusal: its copy, the copy's feed form, and where each match of the copy is written. */
interface Described {
    tagged: Tagged;
    form: Specification;
    sites: Map<string, Site>;
    /** A label of the form as written; a gate, which the author did not write, as the given it stands for. */
    name: (label: string) => string;
}

function described(specification: Specification): Described {
    const copy = tagged(specification);
    const form = feedForm(copy.specification);
    // A gate the author did not write is one placement adds, at the top level.
    const context = grantContext(form);
    return {
        tagged: copy,
        form,
        sites: sitesOf(copy.specification),
        name: label => copy.written.get(label) ?? context.gates.get(label) ?? label
    };
}

/** A condition the feeds check with a match, and where it is written. */
interface Checked {
    first: string;
    holder?: Match;
    given?: string;
    exists?: boolean;
}

/**
 * The negative conditions the feeds check with `match` of the form: its own
 * and those of the matches inside its positive conditions, each wherever
 * placement moved it from.
 */
function checkedWith(d: Described, match: Match): Checked[] {
    return negativesOf([match]).flatMap(matches => {
        const site = matches.length === 0 ? undefined : d.sites.get(matches[0].unknown.name);
        return site ? [{ first: matches[0].unknown.name, holder: site.holders[site.holders.length - 1], given: site.given }] : [];
    });
}

/** The conditions placement puts on `match` of the form, each wherever it is written. */
function placedOn(d: Described, match: Match): Checked[] {
    return match.conditions.flatMap(condition => {
        const site = condition.type === "existential" && condition.matches.length > 0 ? d.sites.get(condition.matches[0].unknown.name) : undefined;
        return site && condition.type === "existential"
            ? [{ first: condition.matches[0].unknown.name, holder: site.holders[site.holders.length - 1], given: site.given, exists: condition.exists }]
            : [];
    });
}

const quoted = (labels: string[]) => labels.map(label => `'${label}'`).join(" and ");
const givensNamed = (givens: string[]) => `${givens.length === 1 ? "the given" : "the givens"} ${quoted(givens)}`;
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const conditionName = (d: Described, checked: Checked) => `the ${checked.exists ? "" : "negative "}condition that matches '${d.name(checked.first)}'`;

/** Where a checked condition is written, as a phrase: on a given, on a match, or on a match inside a condition of `host`. */
function writtenOn(d: Described, checked: Checked, host?: Match): string {
    if (!checked.holder) {
        return `the given '${checked.given}'`;
    }
    const inside = host && d.sites.get(checked.holder.unknown.name)?.holders.includes(host);
    return `'${d.name(checked.holder.unknown.name)}'${inside ? `, inside a condition of '${d.name(host!.unknown.name)}'` : ""}`;
}

const MOST_ORDERED = 6;
const DEPTH = 3;
const CHECKS = 2000;

interface Budget {
    left: number;
}

/**
 * The rewrite of the copy as the author would write it, with the labels as
 * written, if a reader may write it: well formed, each label naming the match
 * it names in the rewrite rather than another of the same name that the move
 * brings into scope, rooted and connected. Otherwise, why not.
 */
function readable(rewrite: Specification, written: Map<string, string>): Specification | string {
    const specification = relabeled(rewrite, label => written.get(label) ?? label);
    if (wellFormedErrors(specification).length > 0 || validateSpecification(specification).length > 0) {
        return "the read would then not be well formed";
    }
    if (!sameBindings(rewrite, tagged(specification).specification)) {
        return "a label would then name another match of the same name";
    }
    try {
        detectDisconnectedSpecification(specification);
    }
    catch {
        return "the read would then be disconnected";
    }
    return specification;
}

/**
 * The rewrites that resolve every refusal of a well-formed specification, one
 * phrase each, at most `depth` of them: none if it is accepted, undefined if
 * none are found within the depth and the budget.
 */
function within(specification: Specification, depth: number, budget: Budget): string[] | undefined {
    const d = described(specification);
    const refusal = refusalOf(d);
    if (!refusal) {
        return [];
    }
    if (depth === 0) {
        return undefined;
    }
    for (const rewrite of rewritesOf(d, refusal)) {
        if (--budget.left < 0) {
            return undefined;
        }
        const next = readable(rewrite.specification, d.tagged.written);
        if (typeof next === "string") {
            continue;
        }
        const rest = within(next, depth - 1, budget);
        if (rest) {
            return [rewrite.step, ...rest];
        }
    }
    return undefined;
}

/** What a rewrite the refusal tried came to. */
interface Tried {
    rewrite: Rewrite;
    failure: string;
}

/**
 * The first of the rewrites that is accepted, or failing that, the first
 * that the fewest further rewrites resolve, with those further rewrites.
 * Following the refusal of each rewritten read in turn then reaches an
 * accepted read in as many steps. Otherwise, why each rewrite is not
 * accepted, and whether every rewrite was checked.
 */
function shortest(d: Described, refusal: Refusal): { rewrite: Rewrite; steps: string[] } | { tried: Tried[]; checked: boolean } {
    const budget = { left: CHECKS };
    const rewrites = [...rewritesOf(d, refusal)].map(rewrite => ({ rewrite, next: readable(rewrite.specification, d.tagged.written) }));
    let checked = false;
    for (let depth = 0; depth <= DEPTH; depth++) {
        for (const { rewrite, next } of rewrites) {
            if (typeof next === "string") {
                continue;
            }
            if (--budget.left < 0) {
                return { tried: triedOf(rewrites), checked };
            }
            const steps = within(next, depth, budget);
            if (steps) {
                return { rewrite, steps };
            }
        }
        checked = true;
    }
    return { tried: triedOf(rewrites), checked };
}

const triedOf = (rewrites: { rewrite: Rewrite; next: Specification | string }[]): Tried[] => rewrites.map(({ rewrite, next }) =>
    ({ rewrite, failure: typeof next === "string" ? next : "the read would still write a grant where its feeds cannot carry it" }));

interface Refusal {
    kind: "after" | "inside";
    found: Grant;
}

function refusalOf(d: Described): Refusal | undefined {
    const after = grantWrittenAfter(d.form);
    if (after) {
        return { kind: "after", found: after };
    }
    const inside = grantInsideCondition(d.form);
    return inside ? { kind: "inside", found: inside } : undefined;
}

interface Rewrite {
    kind: "reorder" | "onto" | "order" | "out";
    specification: Specification;
    /** The rewrite as a phrase, for a refusal the rewrite of another resolves in turn. */
    step: string;
    /** The rewrite as the refusal offers it, with what it keeps. */
    advice: string;
}

/** The specification with one list of matches, as written, replaced. */
function replaced(specification: Specification, list: Match[], matches: Match[]): Specification {
    const inMatches = (ms: Match[]): Match[] => ms === list ? matches : ms.map(m => ({
        ...m,
        conditions: m.conditions.map((c): Condition => c.type === "existential" ? { ...c, matches: inMatches(c.matches) } : c)
    }));
    const inProjection = (projection: Projection): Projection => projection.type !== "composite" ? projection : {
        ...projection,
        components: projection.components.map(component => component.type === "specification"
            ? { ...component, matches: inMatches(component.matches), projection: inProjection(component.projection) }
            : component)
    };
    return {
        given: specification.given.map(g => ({ ...g, conditions: g.conditions.map(c => ({ ...c, matches: inMatches(c.matches) })) })),
        matches: inMatches(specification.matches),
        projection: inProjection(specification.projection)
    };
}

/**
 * The matches of one written list that are, or hold in their conditions, the
 * matches `a` and `b`. Undefined when one holds the other.
 */
function inOneList(d: Described, a: string, b: string): { list: Match[]; a: Match; b: Match } | undefined {
    const outward = (label: string) => {
        const site = d.sites.get(label);
        return site ? [site.match, ...[...site.holders].reverse()].map(match => ({ list: d.sites.get(match.unknown.name)!.list, match })) : [];
    };
    const bs = outward(b);
    for (const x of outward(a)) {
        const y = bs.find(y => y.list === x.list);
        if (y) {
            return x.match === y.match ? undefined : { list: x.list, a: x.match, b: y.match };
        }
    }
    return undefined;
}

/** The list with the match at `grant`, and those it needs written after `host`, moved to just before `host`. */
function grantBefore(list: Match[], host: number, grant: number): Match[] | undefined {
    if (host < 0 || grant <= host) {
        return undefined;
    }
    const moving = [...needed(list[grant], list.slice(0, grant)).filter(m => list.indexOf(m) > host), list[grant]];
    const rest = list.filter(m => !moving.includes(m));
    const at = rest.indexOf(list[host]);
    return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

function* permutations(n: number): Generator<number[]> {
    if (n === 0) {
        yield [];
        return;
    }
    for (const rest of permutations(n - 1)) {
        for (let at = rest.length; at >= 0; at--) {
            yield [...rest.slice(0, at), n - 1, ...rest.slice(at)];
        }
    }
}

/** How a match is named in advice: as written, and as holding `inner` when it holds it in a condition. */
function matchRef(d: Described, match: Match, inner: Match): string {
    const name = `'${d.name(match.unknown.name)}'`;
    return match === inner ? name : `${name}, which holds '${d.name(inner.unknown.name)}' in a condition,`;
}

/**
 * The rewrites a refusal may offer, in the order it tries them. For a grant
 * written after what it grants: the grant moved before it, the conditions
 * placement checks with it moved onto it first, and each order of the list
 * of matches that holds both, as written and with the conditions moved. For
 * a grant written inside a condition: the grant written as a match of its
 * own.
 *
 * A list of matches is read as the conjunction of its matches and their
 * conditions. Written in another order, or with a condition on another match
 * of the list, it reads the same results, provided it is still well formed
 * and each label names the match it named; `readable` checks both before a
 * rewrite is offered. A grant taken out of a condition is a match of its
 * own, so the read returns a result for each of its facts, which the advice
 * says.
 */
function* rewritesOf(d: Described, refusal: Refusal): Generator<Rewrite> {
    const host = refusal.found.host;
    const grant = refusal.found.grant;
    const site = d.sites.get(host.unknown.name);
    if (!site) {
        // A gate: a condition that reads only givens, which every order checks first.
        return;
    }
    if (refusal.kind === "inside") {
        yield* outOfCondition(d, site, grant);
        return;
    }
    const one = inOneList(d, host.unknown.name, grant.unknown.name);
    if (!one) {
        return;
    }
    const list = one.list;
    const h = list.indexOf(one.a);
    const g = list.indexOf(one.b);
    const hostRef = matchRef(d, one.a, site.match).replace(/,$/, "");
    const moved = (matches: Match[], at: number) => {
        const needs = needed(matches[at], matches.slice(0, at)).filter(m => matches.indexOf(m) > h).map(m => d.name(m.unknown.name));
        const grantRef = matchRef(d, one.b, d.sites.get(grant.unknown.name)!.match);
        return needs.length === 0 ? grantRef
            : `${grantRef.replace(/,$/, "")}, and the ${needs.length === 1 ? "match" : "matches"} it needs, ${quoted(needs)},`;
    };
    const reorder = grantBefore(list, h, g);
    if (reorder) {
        const what = moved(list, g);
        yield {
            kind: "reorder",
            specification: replaced(d.tagged.specification, list, reorder),
            step: `write ${what} before ${hostRef}`,
            advice: `Write ${what} before ${hostRef}. Reordering the matches keeps the results.`
        };
    }
    // The conditions placement puts on the host that are written on another
    // match of its list: written on the host instead, the order that writes
    // the grant first may be accepted.
    const elsewhere = one.a === site.match
        ? placedOn(d, host).filter(c => c.holder && c.holder !== one.a && list.includes(c.holder))
        : [];
    const orders = function* (matches: Match[], skip: string) {
        if (matches.length > MOST_ORDERED) {
            return;
        }
        for (const order of permutations(matches.length)) {
            if (order.indexOf(g) < order.indexOf(h) && order.join() !== skip) {
                yield { order: order.map(i => matches[i]), names: order.map(i => `'${d.name(matches[i].unknown.name)}'`).join(", ") };
            }
        }
    };
    const placed = function* () {
        if (elsewhere.length === 0) {
            return;
        }
        const conditions = elsewhere.map(c => c.holder!.conditions.find(x => x.type === "existential" && x.matches[0]?.unknown.name === c.first)!);
        const onto = list.map(m => m === one.a
            ? { ...m, conditions: [...m.conditions, ...conditions] }
            : { ...m, conditions: m.conditions.filter(c => !conditions.includes(c)) });
        const names = elsewhere.map(c => conditionName(d, c)).join(" and ");
        const first = `Write ${names} on ${hostRef}, where ${elsewhere.length === 1 ? "it is" : "they are"} checked, and then write`;
        const keeps = `Moving a condition to another match of its list, and reordering the matches, keeps the results.`;
        const then = grantBefore(onto, h, g);
        if (then) {
            const what = moved(onto, g);
            yield {
                kind: "onto" as const,
                specification: replaced(d.tagged.specification, list, then),
                step: `write ${names} on ${hostRef}, and then ${what} before ${hostRef}`,
                advice: `${first} ${what} before ${hostRef}. ${keeps}`
            };
        }
        for (const { order, names: ordered } of orders(onto, then ? then.map(m => onto.indexOf(m)).join() : "")) {
            yield {
                kind: "onto" as const,
                specification: replaced(d.tagged.specification, list, order),
                step: `write ${names} on ${hostRef}, and then ${hostRef} and the matches beside it in the order ${ordered}`,
                advice: `${first} ${hostRef} and the matches beside it in the order ${ordered}. ${keeps}`
            };
        }
    };
    const then = elsewhere.length > 0 ? placed() : undefined;
    // The moved conditions first with the grant moved, then each order of the
    // matches as written, then each order with the conditions moved.
    if (then) {
        const next = then.next();
        if (!next.done) {
            yield next.value;
        }
    }
    for (const { order, names } of orders(list, reorder ? reorder.map(m => list.indexOf(m)).join() : "")) {
        yield {
            kind: "order",
            specification: replaced(d.tagged.specification, list, order),
            step: `write ${hostRef} and the matches beside it in the order ${names}`,
            advice: `Write ${hostRef} and the matches beside it in the order ${names}. Reordering the matches keeps the results.`
        };
    }
    if (then) {
        yield* then;
    }
}

/**
 * The grant taken out of the positive conditions of the host, at any depth,
 * and written as a match of its own: just after the host, just before it, or
 * last in the host's list. A condition left with no matches is dropped.
 */
function* outOfCondition(d: Described, site: Site, grant: Match): Generator<Rewrite> {
    const list = site.list;
    let taken: Match | undefined;
    const without = (m: Match): Match => ({
        ...m,
        conditions: m.conditions.flatMap((c): Condition[] => {
            if (c.type !== "existential" || !c.exists || taken) {
                return [c];
            }
            const found = c.matches.find(x => x.unknown.name === grant.unknown.name);
            if (found) {
                taken = found;
                const rest = c.matches.filter(x => x !== found);
                return rest.length === 0 ? [] : [{ ...c, matches: rest }];
            }
            return [{ ...c, matches: c.matches.map(without) }];
        })
    });
    const at = list.indexOf(site.match);
    const host = without(site.match);
    if (!taken) {
        return;
    }
    const g = d.name(grant.unknown.name);
    const h = d.name(site.match.unknown.name);
    const caveat = `Written so, the read returns one result for each '${g}' it matches, not one for each '${h}', ` +
        `so '${h}' is returned once for each '${g}'.`;
    const hosted = [...list.slice(0, at), host, ...list.slice(at + 1)];
    const positions: [number, string][] = [
        [at + 1, `after '${h}'`],
        [at, `before '${h}'`],
        ...(at === list.length - 1 ? [] : [[list.length, `after '${d.name(list[list.length - 1].unknown.name)}'`] as [number, string]])
    ];
    for (const [index, where] of positions) {
        yield {
            kind: "out",
            specification: replaced(d.tagged.specification, list, [...hosted.slice(0, index), taken, ...hosted.slice(index)]),
            step: `write '${g}' as a match of its own, ${where}`,
            advice: `Write '${g}' as a match of its own, ${where}, not inside a condition. ${caveat}`
        };
    }
}

const chained = (steps: string[]) => steps.length === 0 ? "" :
    ` The read so rewritten is refused for another grant, which a further rewrite resolves: ${steps.join("; then ")}.`;

function describeRefusal(specification: Specification): string {
    const d = described(specification);
    const refusal = refusalOf(d);
    if (!refusal) {
        // The copy is the specification with its labels renamed apart, which
        // the feed form does anyway, so it is refused alike.
        return "Grant written where its feeds cannot carry it.";
    }
    return refusal.kind === "after" ? describeGrantAfter(d, refusal) : describeGrantInside(d, refusal);
}

/** The givens the grant joins that the host and the matches it needs do not reach. */
function givensOnlyGrantReaches({ grant, host, level: L, context }: Grant): string[] {
    const reached = reach(context, [...needed(host, beforeIn(L, host)), host]);
    return [...new Set(reach(context, [grant]).filter(given => !reached.includes(given)))];
}

function describeGrantAfter(d: Described, refusal: Refusal): string {
    const found = refusal.found;
    const grant = d.name(found.grant.unknown.name);
    const givens = givensOnlyGrantReaches(found);
    const checked = checkedWith(d, found.host);
    const site = d.sites.get(found.host.unknown.name);
    const cut = `The feed that carries the facts of such a condition is cut before it reaches '${grant}', ` +
        `so it would send them to readers '${grant}' does not admit.`;
    if (!site) {
        // A gate: the conditions on it read only givens, so placement checks
        // them on a given, ahead of every match the author wrote, and no
        // order of the matches moves a grant before them.
        const negative = found.host.conditions.filter(c => c.type === "existential" && (!c.exists || negativesOf(c.matches).length > 0));
        const where = placedOn(d, { ...found.host, conditions: negative })
            .map(c => `${capitalized(conditionName(d, c))} is written on ${writtenOn(d, c)} and reads only givens.`).join(" ");
        return `Grant written after what it grants. ${where} A condition that reads only givens is checked before every match. ` +
            `'${grant}' joins ${givensNamed(givens)}, which such a condition does not reach, so it decides who may see the facts of the condition. ` +
            `${cut} No order of the matches writes '${grant}' before a condition that reads only givens, ` +
            `so read what that condition decides in a specification of its own, or restate it so that it reads a match written after '${grant}'.`;
    }
    const host = d.name(found.host.unknown.name);
    const intro = `Grant written after what it grants. The match '${host}' is granted by '${grant}', written after it: ` +
        `'${grant}' joins ${givensNamed(givens)}, which '${host}' does not reach, so it decides who may see '${host}'. `;
    const own = checked.some(c => c.holder === site.match);
    const others = checked.filter(c => c.holder !== site.match);
    const where = [
        ...(own ? [`'${host}' has a negative condition.`] : []),
        ...others.map(c => `${capitalized(conditionName(d, c))} is written on ${writtenOn(d, c, site.match)}, and is checked with '${host}'.`)
    ].join(" ");
    const why = `${where} ${cut} `;

    const result = shortest(d, refusal);
    if ("steps" in result) {
        return intro + why + result.rewrite.advice + chained(result.steps);
    }
    // Say only what was checked.
    const one = inOneList(d, found.host.unknown.name, found.grant.unknown.name);
    const tried: string[] = [];
    const reorder = result.tried.find(t => t.rewrite.kind === "reorder");
    if (result.checked && reorder) {
        tried.push(`${capitalized(reorder.rewrite.step.replace(/^write/, "writing"))} is not accepted, because ${reorder.failure}.`);
    }
    if (result.checked && result.tried.some(t => t.rewrite.kind === "onto")) {
        tried.push(`Nor is writing the conditions checked with '${host}' on it first, and then ${one && one.list.length <= MOST_ORDERED ? "the matches beside it in any order that writes" : "writing"} '${grant}' before it.`);
    }
    if (result.checked && one && result.tried.some(t => t.rewrite.kind === "order")) {
        tried.push(`No other order of the ${one.list.length} matches beside '${d.name(one.a.unknown.name)}' that writes '${d.name(one.b.unknown.name)}' first is accepted.`);
    }
    return intro + why + `A grant must be written before what it grants. ${tried.join(" ")}${tried.length ? " " : ""}` +
        `Read what '${grant}' decides in a specification of its own.`;
}

function describeGrantInside(d: Described, refusal: Refusal): string {
    const found = refusal.found;
    const L = found.level;
    const grant = d.name(found.grant.unknown.name);
    const site = d.sites.get(found.host.unknown.name);
    const host = site ? `'${d.name(found.host.unknown.name)}'` : `the given '${d.name(found.host.unknown.name)}'`;
    // As `grantInsideCondition` reads them: the grant's own paths, against the
    // host's own paths and the matches the host needs.
    const reached = reach(found.context, [...needed(found.host, beforeIn(L, found.host)), paths(found.host)]);
    const givens = [...new Set(reach(found.context, [paths(found.grant)]).filter(given => !reached.includes(given)))];
    // The host's negative conditions outside the grant, where they are written.
    const ofGrant = new Set(checkedWith(d, found.grant).map(c => c.first));
    const outside = checkedWith(d, found.host).filter(c => !ofGrant.has(c.first));
    const own = site !== undefined && outside.some(c => c.holder === site.match);
    const where = [
        ...(own ? [`${host} has another outside '${grant}'`] : []),
        ...outside.filter(c => !site || c.holder !== site.match)
            .map(c => `${conditionName(d, c)}, written on ${writtenOn(d, c, site?.match)}, is checked with ${host}`)
    ].join(", and ");
    const intro = `Grant written inside a condition. The match '${grant}', inside a condition of ${host}, grants ${host} access: ` +
        `it joins ${givensNamed(givens)}, which ${host} does not reach. ` +
        `'${grant}' has a negative condition, and ${where}. ` +
        `The feeds of each of these negative conditions would have to carry the facts of the other, ` +
        `so a replica could neither send nor withhold them consistently. `;

    const result = shortest(d, refusal);
    if ("steps" in result) {
        return intro + result.rewrite.advice + chained(result.steps);
    }
    const failure = result.checked ? result.tried.find(t => t.rewrite.step.endsWith(`after ${host}`))?.failure : undefined;
    return intro + `A grant must be written as a match of its own, outside the conditions of what it grants. ` +
        (failure ? `Writing '${grant}' as a match of its own after ${host} is not accepted, because ${failure}. ` : "") +
        `Read what '${grant}' decides in a specification of its own.`;
}

