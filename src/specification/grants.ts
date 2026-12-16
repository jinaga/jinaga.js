import { freeLabels } from "./inverse-candidates";
import { Match, PathCondition, Projection, Specification, isPathCondition } from "./specification";

/**
 * Levels, the matches a match needs, and the grants of a match, ported from
 * jinaga-spec (`JinagaSpec/Feeds.lean`, `JinagaSpec/GrantCheck.lean`) and its
 * TypeScript reference port (`ports/typescript/feed-builder.ts`,
 * `ports/typescript/grant.ts`).
 *
 * A grant of a match is another match of the same level that joins a given
 * the match and the matches it needs do not reach, and that does not need
 * the match. A gate, a match bound to a given by a bare path, counts as its
 * given. The feeds jinaga-spec proves to withhold what a reader may not see
 * carry, with each excluding feed of a match, the grants of that match. They
 * can do so only when each grant is written before what it grants, and none
 * is written inside a positive condition of the match it grants, at every
 * level the feeds are cut at. The two checks here decide those writings on
 * the form feeds are cut from (`feedForm`, ./feeds.ts).
 *
 * These definitions read a level the way that feed cut does, so a port of
 * the cut can reuse them.
 */

/** The negative conditions of a match, each as its list of matches. */
export const negatives = (match: Match): Match[][] =>
    match.conditions.flatMap(c => c.type === "existential" && !c.exists ? [c.matches] : []);

/**
 * Join every positive condition's matches into the level, right after the
 * match that holds it (`flatten`). What remains on each match is its path
 * conditions and its negative conditions.
 */
export function flatten(matches: Match[]): Match[] {
    return matches.flatMap(m => [
        { unknown: m.unknown, conditions: m.conditions.filter(c => isPathCondition(c) || !c.exists) },
        ...flatten(m.conditions.flatMap(c => c.type === "existential" && c.exists ? c.matches : []))
    ]);
}

/** The match with only its path conditions. */
export const paths = (match: Match): Match =>
    ({ unknown: match.unknown, conditions: match.conditions.filter(isPathCondition) });

/** A level as a feed continues with it: its matches, positive conditions joined, path conditions only (`level`). */
export const level = (matches: Match[]): Match[] => flatten(matches).map(paths);

/** The negative conditions of a level, with its positive conditions joined (`negativesOf`). */
export const negativesOf = (matches: Match[]): Match[][] => flatten(matches).flatMap(negatives);

/** The match names the other's label in one of its conditions, so it is written after it (`Match.needs`). */
const needs = (match: Match, other: Match): boolean =>
    match.conditions.some(c => freeLabels(c).includes(other.unknown.name));

/**
 * The matches of `before` that `match` needs, directly or through others of
 * them, in their order (`needed`). A match names only matches before it, so
 * one pass from the last decides each.
 */
export const needed = (match: Match, before: Match[]): Match[] =>
    before.reduceRight<Match[]>((acc, h) => [match, ...acc].some(x => needs(x, h)) ? [h, ...acc] : acc, []);

/** The matches of the level written before `match` (`beforeIn`). */
export const beforeIn = (matches: Match[], match: Match): Match[] => {
    const index = matches.findIndex(x => x.unknown.name === match.unknown.name);
    return index < 0 ? matches : matches.slice(0, index);
};

/** The givens of a form, and each gate with the given it stands for (`GrantCtx`). */
export interface GrantContext {
    givens: string[];
    gates: Map<string, string>;
}

/** The child specifications of a projection, each as its matches and projection. */
const children = (projection: Projection): { matches: Match[]; projection: Projection }[] =>
    projection.type === "composite"
        ? projection.components.flatMap(c => c.type === "specification" ? [{ matches: c.matches, projection: c.projection }] : [])
        : [];

/** Every match of the list, each followed by those of its conditions at any depth (`deepMatches`). */
const deepMatches = (matches: Match[]): Match[] =>
    matches.flatMap(m => [m, ...m.conditions.flatMap(c => c.type === "existential" ? deepMatches(c.matches) : [])]);

/** The matches of every child specification at every depth. */
const childMatches = (projection: Projection): Match[] =>
    children(projection).flatMap(c => [...c.matches, ...childMatches(c.projection)]);

/**
 * The givens of `specification`, and its gates, read from every match at
 * every depth (`Specification.grantCtx`). A gate is a match whose only path
 * condition binds it to a given with no roles, or to an earlier gate, which
 * stands for the same given. The form is renamed apart, so a gate's label
 * names it alone.
 */
export function grantContext(specification: Specification): GrantContext {
    const givens = specification.given.map(g => g.label.name);
    const gates = new Map<string, string>();
    for (const match of deepMatches([...specification.matches, ...childMatches(specification.projection)])) {
        const pathConditions = match.conditions.filter(isPathCondition);
        if (pathConditions.length !== 1) {
            continue;
        }
        const pc = pathConditions[0];
        if (pc.rolesLeft.length !== 0 || pc.rolesRight.length !== 0) {
            continue;
        }
        const given = givens.includes(pc.labelRight) ? pc.labelRight : gates.get(pc.labelRight);
        if (given !== undefined && !gates.has(match.unknown.name)) {
            gates.set(match.unknown.name, given);
        }
    }
    return { givens, gates };
}

/** The givens the path conditions of `matches` join, a gate counting as its given (`GrantCtx.reach`). */
export const reach = (context: GrantContext, matches: Match[]): string[] =>
    level(matches).flatMap(m => m.conditions).flatMap(c => {
        const pc = c as PathCondition;
        if (context.givens.includes(pc.labelRight)) {
            return [pc.labelRight];
        }
        const given = context.gates.get(pc.labelRight);
        return given === undefined ? [] : [given];
    });

/**
 * `grant` joins a given that `match` and the matches it needs do not reach,
 * and does not need `match` (`GrantCtx.joinsOther`).
 */
const joinsOther = (context: GrantContext, matches: Match[], match: Match, grant: Match): boolean => {
    const reached = reach(context, [...needed(match, beforeIn(matches, match)), match]);
    return reach(context, [grant]).some(g => !reached.includes(g)) &&
        !needed(grant, beforeIn(matches, grant)).some(x => x.unknown.name === match.unknown.name);
};

/**
 * The grants of `match` in its level (`GrantCtx.grants`): the other matches,
 * apart from those it needs, that join a given it does not reach. Of two
 * matches that each join a given the other does not, the one written first is
 * the grant.
 */
export function grants(context: GrantContext, matches: Match[], match: Match): Match[] {
    const neededNames = needed(match, beforeIn(matches, match)).map(x => x.unknown.name);
    const before = beforeIn(matches, match);
    return matches.filter(p => p.unknown.name !== match.unknown.name &&
        !neededNames.includes(p.unknown.name) &&
        joinsOther(context, matches, match, p) &&
        (!joinsOther(context, matches, p, match) || before.some(x => x.unknown.name === p.unknown.name)));
}

/** The match lists of the child specifications of a projection, at every depth (`Projection.childLevels`). */
const childLevels = (projection: Projection): Match[][] =>
    children(projection).flatMap(c => [c.matches, ...childLevels(c.projection)]);

/**
 * The levels the feeds are cut at below the level `matches`
 * (`restorationLevels`): each negative condition of a negative condition of
 * one of its matches, which a restoring feed walks, and the levels below that
 * one, at every depth.
 */
const restorationLevels = (matches: Match[]): Match[][] =>
    matches.flatMap(m => negativesOf([m]).flatMap(ns => negativesOf(ns).flatMap(inner => [inner, ...restorationLevels(inner)])));

/**
 * The levels of `specification` the feeds are cut at
 * (`Specification.grantLevels`): its matches, each child specification's at
 * every depth, and the restorations below each.
 */
export const grantLevels = (specification: Specification): Match[][] =>
    [specification.matches, ...childLevels(specification.projection)].flatMap(L => [L, ...restorationLevels(L)]);

/** A grant, the match it grants access to, and the level that holds the match. */
export interface Grant {
    grant: Match;
    host: Match;
    level: Match[];
}

/**
 * The first grant written after the match it grants
 * (`Specification.isGrantsBefore` fails exactly when there is one). Only a
 * match with a negative condition is checked: only an excluding feed carries
 * grants.
 */
export function grantWrittenAfter(specification: Specification): Grant | undefined {
    const context = grantContext(specification);
    for (const L of grantLevels(specification)) {
        for (const host of L) {
            if (negativesOf([host]).length === 0) {
                continue;
            }
            const before = beforeIn(L, host);
            const grant = grants(context, L, host).find(p => !before.some(x => x.unknown.name === p.unknown.name));
            if (grant) {
                return { grant, host, level: L };
            }
        }
    }
    return undefined;
}

/**
 * The matches inside the positive conditions of `host` that grant it access
 * (`GrantCtx.innerGrants`): each joins a given that the host's own paths and
 * the matches it needs do not reach, and has negative conditions of its own.
 */
const innerGrants = (context: GrantContext, matches: Match[], host: Match): Match[] => {
    const reached = reach(context, [...needed(host, beforeIn(matches, host)), paths(host)]);
    return flatten([host]).slice(1).filter(p =>
        negatives(p).length > 0 && reach(context, [paths(p)]).some(g => !reached.includes(g)));
};

/**
 * The first grant written inside a positive condition of a match that has a
 * negative condition outside that grant (`Specification.isGrantsOutside`
 * fails exactly when there is one). Only the grant's own negative conditions,
 * and those of matches inside it, may share the match with it.
 */
export function grantInsideCondition(specification: Specification): Grant | undefined {
    const context = grantContext(specification);
    for (const L of grantLevels(specification)) {
        for (const host of L) {
            const grant = innerGrants(context, L, host).find(p => negativesOf([host]).length !== negativesOf([p]).length);
            if (grant) {
                return { grant, host, level: L };
            }
        }
    }
    return undefined;
}

/** Each grant is written before what it grants, at every level (`Specification.isGrantsBefore`). */
export const isGrantsBefore = (specification: Specification): boolean => grantWrittenAfter(specification) === undefined;

/** No grant is written as a positive condition on its host, at every level (`Specification.isGrantsOutside`). */
export const isGrantsOutside = (specification: Specification): boolean => grantInsideCondition(specification) === undefined;
