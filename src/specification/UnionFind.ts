import { feedsOf } from "./feeds";
import { Invalid } from "./invalid";
import { freeLabels, usedGivens } from "./inverse-candidates";
import { withDistinctLabels } from "./distinct-labels";
import { gatesOf, placeGivens } from "./place-givens";
import { needed } from "./grants";
import { Condition, ExistentialCondition, Match, PathCondition, Projection, Specification, SpecificationGiven, isExistentialCondition, isPathCondition } from "./specification";

export class DisconnectedSpecificationError extends Invalid {
    constructor(message: string) {
        super(message);
        this.name = "DisconnectedSpecificationError";
    }
}

/**
 * Union-Find (Disjoint Set) data structure for efficiently managing
 * connected components of labels in a specification graph.
 *
 * This is an alternative to the graph + DFS approach that uses the equivalence
 * relation property of connected graphs. Instead of maintaining explicit
 * connections, we maintain discrete sets of connected labels and join them
 * when connections are added.
 */
class UnionFind {
    private parent: Map<string, string>;
    private rank: Map<string, number>;

    constructor() {
        this.parent = new Map();
        this.rank = new Map();
    }

    /**
     * Ensure a label exists in the data structure.
     * If it doesn't exist, initialize it as its own set.
     */
    ensureLabel(label: string): void {
        if (!this.parent.has(label)) {
            this.parent.set(label, label);
            this.rank.set(label, 0);
        }
    }

    /**
     * Find the root of the set containing the given label.
     * Uses path compression for optimization.
     */
    find(label: string): string {
        const parent = this.parent.get(label);
        if (!parent) {
            throw new Error(`Label ${label} not found in UnionFind`);
        }

        if (parent !== label) {
            // Path compression: make all nodes on the path point directly to the root
            this.parent.set(label, this.find(parent));
        }

        return this.parent.get(label)!;
    }

    /**
     * Union two sets containing the given labels.
     * Uses union by rank for optimization.
     */
    union(label1: string, label2: string): void {
        this.ensureLabel(label1);
        this.ensureLabel(label2);

        const root1 = this.find(label1);
        const root2 = this.find(label2);

        if (root1 === root2) {
            return; // Already in the same set
        }

        const rank1 = this.rank.get(root1)!;
        const rank2 = this.rank.get(root2)!;

        // Union by rank: attach smaller tree under root of larger tree
        if (rank1 < rank2) {
            this.parent.set(root1, root2);
        } else if (rank1 > rank2) {
            this.parent.set(root2, root1);
        } else {
            this.parent.set(root2, root1);
            this.rank.set(root1, rank1 + 1);
        }
    }

    /**
     * Get all connected components as separate arrays of labels.
     */
    getConnectedComponents(): string[][] {
        const components = new Map<string, string[]>();

        for (const label of this.parent.keys()) {
            const root = this.find(label);
            if (!components.has(root)) {
                components.set(root, []);
            }
            components.get(root)!.push(label);
        }

        return Array.from(components.values());
    }
}

/**
 * A match with only its path conditions, so the filter a negative condition
 * applies is dropped (`Match.paths`, `JinagaSpec/Connected.lean`).
 */
function paths(match: Match): Match {
    return { ...match, conditions: match.conditions.filter(isPathCondition) };
}

/** Every label the conditions of these matches name, at any depth. */
function referenced(matches: Match[]): string[] {
    return matches.flatMap(match => match.conditions.flatMap(condition =>
        isPathCondition(condition) ? [condition.labelRight] : referenced(condition.matches)));
}

interface Connections {
    labels: string[];
    edges: [string, string][];
    types: [string, string][];
}

/**
 * Every label these matches name, and every pair the connectivity check joins.
 *
 * A path condition joins its match's unknown to the label it names. An
 * existential condition joins its match's unknown to every label its path
 * conditions name, at any depth, because the condition is a filter on that
 * match and the labels it reads are read through it.
 */
function connections(matches: Match[]): Connections {
    const labels: string[] = [];
    const edges: [string, string][] = [];
    const types: [string, string][] = [];
    for (const match of matches) {
        const unknown = match.unknown.name;
        labels.push(unknown);
        types.push([unknown, match.unknown.type]);
        for (const condition of match.conditions) {
            if (isPathCondition(condition)) {
                labels.push(condition.labelRight);
                edges.push([unknown, condition.labelRight]);
            }
            else {
                const inner = connections(condition.matches);
                const named = referenced(condition.matches);
                labels.push(...inner.labels, ...named);
                types.push(...inner.types);
                edges.push(...inner.edges, ...named.map(label => [unknown, label] as [string, string]));
            }
        }
    }
    return { labels, edges, types };
}

/**
 * The connected components of a specification's labels, and the type of each
 * label the specification declares. One component is `isConnected`: every
 * label is joined to every other, through path conditions or through the
 * labels an existential condition names. More than one is the break, and each
 * refusal below names the labels on either side of it.
 *
 * Every caller hands this a feed, whose givens `asFeed` has already narrowed
 * to the ones its matches use. A given no match uses contributes a single row
 * to every answer, so it is no component of its own and no factor of a
 * product, and the specification is not refused for it
 * (jinaga/jinaga-spec#60).
 *
 * A condition on a given joins nothing. It filters the one row its given
 * contributes, so it adds no column to take a product over, and a feed takes
 * its givens without their conditions (`asFeed`). Counting the labels such a
 * condition names as joins would accept a specification whose two chains
 * nothing else joins, and whose feeds, walking only predecessors, leave the
 * feed clause nothing to read.
 */
function componentsOf(specification: Specification): { components: string[][]; types: Map<string, string> } {
    const unionFind = new UnionFind();
    const labels = new Set<string>();
    const types = new Map<string, string>();
    function add(connections: Connections) {
        for (const label of connections.labels) {
            labels.add(label);
        }
        for (const [label, type] of connections.types) {
            types.set(label, type);
        }
        for (const [left, right] of connections.edges) {
            unionFind.union(left, right);
        }
    }
    for (const given of specification.given) {
        labels.add(given.label.name);
        types.set(given.label.name, given.label.type);
    }
    add(connections(specification.matches));
    for (const label of labels) {
        unionFind.ensureLabel(label);
    }
    return { components: unionFind.getConnectedComponents(), types };
}

/**
 * These matches as a feed of `given`: with the givens they use, and no
 * projection (`asFeed`). A given that only a filter names is a parameter of
 * that filter, not a factor of a product, so a feed takes only the givens its
 * matches use.
 */
function asFeed(given: SpecificationGiven[], matches: Match[]): Specification {
    return {
        given: usedGivens(given, matches).map(g => ({ label: g.label, conditions: [] })),
        matches,
        projection: { type: "composite", components: [] }
    };
}

/**
 * A specification and its child specifications at every depth, each as a
 * specification of its own: the same givens, and the parent's matches followed
 * by its own (`Specification.descendants`). A child inherits its parent's
 * matches, so a child is joined to whatever its parent's matches join.
 */
function descendants(specification: Specification): Specification[] {
    const components = specification.projection.type === "composite" ? specification.projection.components : [];
    return [specification, ...components.flatMap(component => component.type !== "specification" ? [] :
        descendants({
            given: specification.given,
            matches: [...specification.matches, ...component.matches],
            projection: component.projection
        }))];
}

/**
 * Where independent parts of a specification belong. A child inherits its
 * parent's matches, so a child placed under a match is joined to that match's
 * chain and is not independent of it. Only a root with no matches of its own
 * holds parts that are.
 */
const independentParts =
    "Independent parts of a specification belong in child specifications of a root with no matches, " +
    "as in (p1, p2) { } => { a = { ... }, b = { ... } }, never in one list of matches and never under a match: " +
    "a child inherits its parent's matches, so a child placed under a match is joined to that match's chain.";

function describeSubgraphs(components: string[][], types: Map<string, string>): string {
    const descriptions = components.map((component, index) => {
        const labels = component.map(label => `'${label}:${types.get(label) || "unknown"}'`).join(", ");
        return `Subgraph ${index + 1}: [${labels}]`;
    }).join("; ");
    return `The specification contains ${components.length} disconnected subgraphs: ${descriptions}. `;
}

/**
 * Refuse a specification whose labels are not connected, or one of whose feeds
 * would be the product of two chains that nothing in that feed joins.
 *
 * This is what jinaga-spec asks of a read before it cuts its feeds
 * (`Specification.isFeedBindable`, `JinagaSpec/Content.lean`, with the checks
 * of `JinagaSpec/Connected.lean`). It has two clauses:
 *
 * 1. Each descendant of the specification placed onto its givens and renamed
 *    apart, as a feed of the givens its matches use, is connected
 *    (`isConnectedEach`). The placed form is the one the feeds are cut from:
 *    a condition on a given is a match there, joined to its given.
 * 2. Every feed `feedsOf` cuts is joined (`isJoined`): its path conditions
 *    alone, the filters of its negative conditions dropped, join its matches
 *    and the givens they use, and it passes `isConnected`, so each filter's
 *    matches are joined to the feed.
 *
 * A given no match uses contributes one row to every answer, so it is no
 * factor of a product, and nothing refuses a specification for it
 * (jinaga/jinaga-spec#60).
 *
 * Clause 2 is what says no feed is a product. A negative condition filters a
 * match, so `isConnected` counts every label a filter names as joined to that
 * match; dropping the filters is what reveals a feed that only a filter joins.
 * An excluding feed carries the match its condition is written on, the
 * matches it needs and those that grant access to it, so a condition whose
 * match is joined to the rest only through a match that is neither makes
 * that feed a product.
 */
export function detectDisconnectedSpecification(specification: Specification): void {
    const disconnection = findDisconnection(specification);
    if (disconnection) {
        throw new DisconnectedSpecificationError(describeDisconnection(specification, disconnection));
    }
}

/**
 * Refuse a specification some descendant of which is not connected, asking
 * nothing of its feeds: clause 1 above alone
 * (jinaga-spec's `isConnectedEach`, `JinagaSpec/Connected.lean`).
 *
 * This is what a distribution rule's user query is held to. It is run as
 * written and never cut into feeds (`Specification.isRunnable`,
 * `JinagaSpec/Content.lean`), so a feed of it that would be a product costs
 * nothing, and clause 2 does not apply to it.
 */
export function detectDisconnectedDescendants(specification: Specification): void {
    const disconnection = findDisconnectedDescendant(specification);
    if (disconnection) {
        throw new DisconnectedSpecificationError(describeDisconnection(specification, disconnection));
    }
}

/**
 * A feed joins the matches it holds and the givens they use, with the filters
 * of its negative conditions dropped: it is not the product of two chains
 * (jinaga-spec's `isJoined`, `JinagaSpec/Connected.lean`).
 *
 * This is clause 2 above, asked of one feed. A read is refused when any of
 * its feeds fails it, because the reader asked for every one of them. A
 * distribution rule keeps the feeds that pass and drops the rest
 * (`Rule.feeds`, `JinagaSpec/Content.lean`), because nothing asked for a
 * feed it would never establish.
 */
export function isJoined(feed: Specification): boolean {
    return componentsOf(asFeed(feed.given, feed.matches.map(paths))).components.length <= 1 &&
        componentsOf(asFeed(feed.given, feed.matches)).components.length <= 1;
}

/** Where a specification breaks: the clause that refuses it, and the labels on either side. */
type Disconnection =
    | { clause: "descendant"; index: number; components: string[][]; types: Map<string, string> }
    | { clause: "product"; joinedByFilter: boolean; components: string[][]; types: Map<string, string> }
    | { clause: "filter"; components: string[][]; types: Map<string, string> };

function findDisconnection(specification: Specification): Disconnection | undefined {
    return findDisconnectedDescendant(specification) ?? findUnjoinedFeed(specification);
}

/** Clause 1: each descendant of the placed form, as a feed of the givens its matches use, is connected. */
function findDisconnectedDescendant(specification: Specification): Disconnection | undefined {
    const specifications = descendants(withDistinctLabels(placeGivens(specification)));

    for (let index = 0; index < specifications.length; index++) {
        const descendant = specifications[index];
        const { components, types } = componentsOf(asFeed(descendant.given, descendant.matches));
        if (components.length > 1) {
            return { clause: "descendant", index, components, types };
        }
    }
    return undefined;
}

/** Clause 2: every feed is joined, so no feed is the product of two chains. */
function findUnjoinedFeed(specification: Specification): Disconnection | undefined {
    for (const feed of feedsOf(specification)) {
        const dropped = componentsOf(asFeed(feed.given, feed.matches.map(paths)));
        const whole = componentsOf(asFeed(feed.given, feed.matches));
        if (dropped.components.length > 1) {
            return { clause: "product", joinedByFilter: whole.components.length === 1, ...dropped };
        }
        if (whole.components.length > 1) {
            return { clause: "filter", ...whole };
        }
    }
    return undefined;
}

function describeDisconnection(specification: Specification, disconnection: Disconnection): string {
    // Both clauses read the placed form, renamed apart, so a component may
    // hold labels the author never wrote: gates, which stand for givens, and
    // renamed repeats. The refusal names the written labels instead.
    const written = writtenLabels(specification, disconnection.types);
    const subgraphs = describeSubgraphs(
        disconnection.components.map(component => [...new Set(component.map(label => written.name(label)))]),
        written.types);
    const chains = disconnection.components.length;
    const scope = disconnection.clause !== "descendant" ? "one feed of this specification"
        : disconnection.index === 0 ? "the specification" : "a child specification of the projection";
    if (disconnection.clause !== "filter") {
        // Placing checks a condition that reads a given and no match on a
        // gate bound to that given, so the condition can be what splits a
        // descendant or a feed. Then the condition is what to change.
        const culprits = culpritConditions(specification);
        if (culprits.length > 0) {
            return "Disconnected specification detected. " + subgraphs +
                "A condition that reads a given and no match is checked on the given itself, ahead of every match, " +
                `wherever it is written, so ${scope} would be the product of ${chains} chains. ` +
                culprits.map(culprit => adviceFor(specification, culprit)).join(" ");
        }
    }
    if (disconnection.clause === "descendant") {
        return "Disconnected specification detected. " + subgraphs +
            `Nothing joins them, so ${scope} would be the product of ${chains} chains. ` +
            `Join them with a path condition, or, if they are independent, keep them apart. ` +
            independentParts;
    }
    if (disconnection.clause === "filter") {
        return "Disconnected specification detected. " + subgraphs +
            "One feed of this specification carries a negative condition whose matches are joined to nothing. " +
            "Give each match of the condition a path condition that names a label the feed binds.";
    }
    if (disconnection.joinedByFilter) {
        return "Disconnected specification detected. " + subgraphs +
            `One feed of this specification joins them only through the filter of a negative condition, ` +
            `so that feed would be the product of ${chains} chains. ` +
            "A negative condition filters a match; it never joins two. " +
            "Move the match the condition names into the condition, so the condition filters a join. " +
            independentParts;
    }
    // The feed that carries a negative condition's facts holds the match the
    // condition is written on, the matches it names, and the matches that
    // grant access to it. A match that joins those chains, but that the
    // match holding the condition does not name, is not in that feed.
    const sides = disconnection.components.map(component => new Set(component.map(label => written.name(label))));
    return "Disconnected specification detected. " + subgraphs +
        "The feed that carries the facts a negative condition reads holds the match the condition is written on, " +
        "the matches that match names, and the matches that grant access to it: those that join a given it does not reach. " +
        `Nothing among them joins the chains above, so that feed would be the product of ${chains} chains. ` +
        joinAdvice(specification, sides);
}

/**
 * A list of matches the author wrote at the top level or in a child
 * specification, and the specification with that list replaced.
 */
interface WrittenList {
    matches: Match[];
    replace: (matches: Match[]) => Specification;
}

function writtenLists(specification: Specification): WrittenList[] {
    const inProjection = (projection: Projection, rebuild: (projection: Projection) => Specification): WrittenList[] =>
        projection.type !== "composite" ? [] : projection.components.flatMap((component, index) => {
            if (component.type !== "specification") {
                return [];
            }
            const withComponent = (changed: typeof component) => rebuild({
                ...projection,
                components: projection.components.map((c, i) => i === index ? changed : c)
            });
            return [
                { matches: component.matches, replace: (matches: Match[]) => withComponent({ ...component, matches }) },
                ...inProjection(component.projection, inner => withComponent({ ...component, projection: inner }))
            ];
        });
    return [
        { matches: specification.matches, replace: (matches: Match[]) => ({ ...specification, matches }) },
        ...inProjection(specification.projection, projection => ({ ...specification, projection }))
    ];
}

function describeRoles(roles: { name: string; predecessorType: string }[]): string {
    return roles.map(role => `->${role.name}: ${role.predecessorType}`).join("");
}

/**
 * What to do about a feed that the matches it must carry leave a product of
 * the chains in `sides`, each a set of written labels.
 *
 * A match that joins the chains is carried when the match holding the
 * condition names it. Where the holder and a joining match each have a path
 * to the same label with no roles on its right, the holder may name the
 * joining match by the same path: both reach that one fact, so the new
 * condition holds wherever the old ones do, and the results are the same.
 * That rewrite is offered only when it is accepted. A joining match written
 * after the holder, or one that names it, cannot be named by it, and the
 * refusal says so.
 */
function joinAdvice(specification: Specification, sides: Set<string>[]): string {
    const sideOf = (label: string) => sides.findIndex(side => side.has(label));
    const joins = (match: Match): boolean => {
        const touched = new Set(match.conditions.filter(isPathCondition).map(c => sideOf(c.labelRight)).filter(i => i >= 0));
        return touched.size > 1;
    };
    const blocked: string[] = [];
    const blockedHolders: string[] = [];
    for (const list of writtenLists(specification)) {
        list.matches.forEach((holder, h) => {
            if (!holder.conditions.some(c => isExistentialCondition(c) && !c.exists) || sideOf(holder.unknown.name) < 0) {
                return;
            }
            list.matches.forEach((joiner, j) => {
                // A match written before the holder can be named by it; the
                // rewrite below tries that.
                if (j <= h || !joins(joiner)) {
                    return;
                }
                const namesHolder = needed(joiner, list.matches.slice(0, j)).some(x => x.unknown.name === holder.unknown.name);
                const why = namesHolder ? `is written after '${holder.unknown.name}' and names it` : `is written after '${holder.unknown.name}'`;
                blocked.push(`'${joiner.unknown.name}' joins them, but it ${why}, so '${holder.unknown.name}' cannot name it.`);
                blockedHolders.push(holder.unknown.name);
            });
        });
    }
    for (const list of writtenLists(specification)) {
        for (let h = 0; h < list.matches.length; h++) {
            const holder = list.matches[h];
            if (!holder.conditions.some(c => isExistentialCondition(c) && !c.exists)) {
                continue;
            }
            for (let j = 0; j < h; j++) {
                const joiner = list.matches[j];
                for (const own of holder.conditions.filter(isPathCondition).filter(c => c.rolesRight.length === 0)) {
                    for (const other of joiner.conditions.filter(isPathCondition).filter(c => c.rolesRight.length === 0 && c.labelRight === own.labelRight)) {
                        const condition: PathCondition = { type: "path", rolesLeft: own.rolesLeft, labelRight: joiner.unknown.name, rolesRight: other.rolesLeft };
                        const rewritten = list.replace(list.matches.map((m, i) => i === h ? { ...m, conditions: [...m.conditions, condition] } : m));
                        if (findDisconnection(rewritten) !== undefined) {
                            continue;
                        }
                        const path = `${holder.unknown.name}${describeRoles(own.rolesLeft)} = ${joiner.unknown.name}${describeRoles(other.rolesLeft)}`;
                        return `'${joiner.unknown.name}' joins them, and '${holder.unknown.name}' does not name it. ` +
                            `Give '${holder.unknown.name}' the path condition '${path}', so the feed carries '${joiner.unknown.name}' too. ` +
                            `Both sides reach the same '${own.labelRight}', so the results are the same.`;
                    }
                }
            }
        }
    }
    const holder = blockedHolders.length > 0 ? `'${blockedHolders[0]}'` : "the match that holds the condition";
    const holders = `Join them with a match written before ${holder} that does not name it, ` +
        `and give ${holder} a path condition through that match; or read the chains apart. `;
    return (blocked.length > 0 ? [...new Set(blocked)].join(" ") + " " : "") + holders + independentParts;
}

/**
 * Each label of a feed as the author wrote it. A gate is read as the given it
 * stands for. A label renamed apart, `x2` for a second `x`, is read as the
 * longest written label it extends by a number.
 */
function writtenLabels(specification: Specification, types: Map<string, string>): { name: (label: string) => string; types: Map<string, string> } {
    const gates = gatesOf(specification);
    // Every label the author declares, at any depth and in every child
    // specification, with each type it is declared with.
    const declared = new Map<string, Set<string>>();
    const add = (name: string, type: string) => (declared.get(name) ?? declared.set(name, new Set()).get(name)!).add(type);
    const declare = (matches: Match[]) => matches.forEach(match => {
        add(match.unknown.name, match.unknown.type);
        match.conditions.forEach(condition => { if (!isPathCondition(condition)) declare(condition.matches); });
    });
    const declareProjection = (projection: Projection) => {
        if (projection.type === "composite") {
            projection.components.forEach(component => {
                if (component.type === "specification") {
                    declare(component.matches);
                    declareProjection(component.projection);
                }
            });
        }
    };
    specification.given.forEach(given => {
        add(given.label.name, given.label.type);
        given.conditions.forEach(condition => declare(condition.matches));
    });
    declare(specification.matches);
    declareProjection(specification.projection);
    const name = (label: string): string => {
        const gate = gates.get(label);
        if (gate) {
            return gate.name;
        }
        if (declared.has(label)) {
            return label;
        }
        const repeated = [...declared.keys()]
            .filter(w => declared.get(w)!.has(types.get(label) ?? "") && label.startsWith(w) && /^\d+$/.test(label.slice(w.length)))
            .sort((a, b) => b.length - a.length);
        return repeated[0] ?? label;
    };
    const writtenTypes = new Map<string, string>();
    for (const [label, type] of types) {
        writtenTypes.set(name(label), type);
    }
    return { name, types: writtenTypes };
}

/**
 * A top-level condition that reads at least one given and no top-level match:
 * one written on a given, or one written on a match that reads none. It is
 * checked on a gate bound to a given, ahead of every match.
 */
interface GivenCondition {
    condition: ExistentialCondition;
    givens: string[];
}

function givenConditions(specification: Specification): GivenCondition[] {
    const matches = new Set(specification.matches.map(match => match.unknown.name));
    const givens = specification.given.map(given => given.label.name);
    return [
        ...specification.given.flatMap(given => given.conditions),
        ...specification.matches.flatMap(match => match.conditions.filter(isExistentialCondition))
    ].flatMap(condition => {
        const named = freeLabels(condition);
        const read = givens.filter(given => named.includes(given));
        return read.length > 0 && !named.some(label => matches.has(label)) ? [{ condition, givens: read }] : [];
    });
}

/** The specification with only these of its top-level conditions removed. */
function without(specification: Specification, removed: ExistentialCondition[]): Specification {
    const keep = (condition: Condition) => !removed.includes(condition as ExistentialCondition);
    return {
        ...specification,
        given: specification.given.map(given => ({ ...given, conditions: given.conditions.filter(keep) })),
        matches: specification.matches.map(match => ({ ...match, conditions: match.conditions.filter(keep) }))
    };
}

/**
 * The conditions that read a given and no match whose gates make a feed a
 * product. None when the specification is refused without them too: then its
 * matches are what to change. Otherwise each condition that is refused on its
 * own, with no other such condition; or, when the product takes two of them,
 * each whose removal alone is accepted; or, failing that, all of them.
 */
function culpritConditions(specification: Specification): GivenCondition[] {
    const all = givenConditions(specification);
    if (all.length === 0 || findDisconnection(without(specification, all.map(c => c.condition))) !== undefined) {
        return [];
    }
    const others = (c: GivenCondition) => all.filter(o => o !== c).map(o => o.condition);
    const alone = all.filter(c => findDisconnection(without(specification, others(c))) !== undefined);
    if (alone.length > 0) {
        return alone;
    }
    const each = all.filter(c => findDisconnection(without(specification, [c.condition])) === undefined);
    return each.length > 0 ? each : all;
}

/** How to point the author at a condition: by the label of its first match. */
function conditionName(condition: ExistentialCondition): string {
    return `the condition that matches '${condition.matches[0]?.unknown.name}'`;
}

/** The labels of the top-level matches that only restate a given, `x: T [x = g]`, each with that given. */
function aliasesOf(specification: Specification): Map<string, string> {
    const givens = new Set(specification.given.map(given => given.label.name));
    const aliases = new Map<string, string>();
    for (const match of specification.matches) {
        const identity = match.conditions.filter(isPathCondition).find(c =>
            c.rolesLeft.length === 0 && c.rolesRight.length === 0 && (givens.has(c.labelRight) || aliases.has(c.labelRight)));
        if (identity) {
            aliases.set(match.unknown.name, aliases.get(identity.labelRight) ?? identity.labelRight);
        }
    }
    return aliases;
}

/**
 * The top-level matches that join a given to the rest of the specification,
 * each with its path from itself to the given when that path walks only its
 * own predecessors. A match that only restates the given joins nothing, but a
 * match that reaches the given through one counts.
 */
function joinersOf(specification: Specification, given: string): { match: string; path: PathCondition }[] {
    const aliases = aliasesOf(specification);
    const standsFor = (label: string) => label === given || aliases.get(label) === given;
    return specification.matches
        .filter(match => !aliases.has(match.unknown.name))
        .flatMap(match => match.conditions.filter(isPathCondition)
            .filter(path => standsFor(path.labelRight))
            .map(path => ({ match: match.unknown.name, path })));
}

/**
 * The condition rewritten as a condition of `match`, which reaches each given
 * by the path paired with it, in the specification in place of the original.
 */
function rewritten(specification: Specification, condition: ExistentialCondition, match: string, through: [string, PathCondition][]): Specification {
    const replace = (matches: Match[]): Match[] => matches.map(m => ({
        ...m,
        conditions: m.conditions.map((c): Condition => {
            if (!isPathCondition(c)) {
                return { ...c, matches: replace(c.matches) };
            }
            const pair = through.find(([given]) => given === c.labelRight);
            return pair ? { ...c, labelRight: match, rolesRight: [...pair[1].rolesLeft, ...c.rolesRight] } : c;
        })
    }));
    const moved: ExistentialCondition = { ...condition, matches: replace(condition.matches) };
    const rest = without(specification, [condition]);
    return {
        ...rest,
        matches: rest.matches.map(m => m.unknown.name === match ? { ...m, conditions: [...m.conditions, moved] } : m)
    };
}

/**
 * What to change for one condition that reads a given and no match. If no
 * match joins a given it reads, join that given or read the condition apart.
 * Otherwise, write it as a condition of a match that joins every given it
 * reads, naming that match's paths in place of the givens, when doing so is
 * accepted.
 */
function adviceFor(specification: Specification, culprit: GivenCondition): string {
    const name = conditionName(culprit.condition);
    const unjoined = culprit.givens.filter(given => joinersOf(specification, given).length === 0);
    if (unjoined.length > 0) {
        const given = unjoined[0];
        return `No match joins the given '${given}' to the rest of the specification, and ${name} reads it. ` +
            `Join '${given}' to a match with a path condition, or read what ${name} decides in a specification of its own.`;
    }
    for (const match of specification.matches) {
        const through = culprit.givens.map(given => [given, joinersOf(specification, given)
            .find(j => j.match === match.unknown.name && j.path.rolesRight.length === 0 && j.path.rolesLeft.length > 0)?.path] as [string, PathCondition | undefined]);
        if (through.some(([, path]) => path === undefined)) {
            continue;
        }
        const paths = through as [string, PathCondition][];
        if (findDisconnection(rewritten(specification, culprit.condition, match.unknown.name, paths)) !== undefined) {
            continue;
        }
        const named = paths.map(([given, path]) =>
            `'${[match.unknown.name, ...path.rolesLeft.map(role => role.name)].join("->")}' in place of '${given}'`).join(" and ");
        const joins = culprit.givens.length === 1
            ? `'${match.unknown.name}' joins the given '${culprit.givens[0]}' to the rest of the specification.`
            : `'${match.unknown.name}' reaches each of ${culprit.givens.map(g => `'${g}'`).join(" and ")}, which ${name} reads.`;
        return `${joins} Write ${name} as a condition of '${match.unknown.name}', naming ${named}, ` +
            `so that it is checked with '${match.unknown.name}'.`;
    }
    const givens = culprit.givens.map(g => `'${g}'`).join(" and ");
    return `No one match joins ${givens}, which ${name} reads, in a way that lets it be checked with that match. ` +
        `Add a match that joins ${givens} to the rest of the specification, ` +
        `or read what ${name} decides in a specification of its own.`;
}
