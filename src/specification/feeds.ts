import { collapseRepeatedConditions } from "./collapse";
import { withDistinctLabels } from "./distinct-labels";
import { GrantContext, children, flatten, grantContext, grants, level, needed, negatives, negativesOf } from "./grants";
import { usedGivens } from "./inverse-candidates";
import { placeGivens } from "./place-givens";
import { Condition, ExistentialCondition, Match, PathCondition, Projection, Specification, isPathCondition } from "./specification";

/**
 * The form a specification's feeds are cut from: placed onto its givens,
 * renamed apart, and with conditions written twice on one match collapsed
 * (jinaga-spec's `Specification.feedForm`). It reads the same results as the
 * specification. The checks that decide whether feeds can be cut from a
 * specification read this form, because it is what the cut reads.
 */
export function feedForm(specification: Specification): Specification {
    // Cut the feeds from the placed form. The cut below drops the conditions
    // on the givens, so no feed would carry the facts that decide them, and it
    // cuts every other condition with the match it is written on, which may
    // not be the match whose labels it reads. Placing reduces each condition
    // on a given onto a gate match bound to that given, and moves every
    // condition onto the match that binds what it reads. The cut then carries
    // a gate's conditions like any match's: a negative one branches an
    // excluding feed that carries the facts it reads, and a positive one joins
    // its matches into the feed that holds the gate. The placed form reads the
    // same results.
    specification = placeGivens(specification);
    // A feed joins the matches of one descendant, so each must declare a label
    // only once.
    specification = withDistinctLabels(specification);
    // A condition written twice on one match means what it means written
    // once, so the two writings are cut into the same feeds. Collapsing
    // compares the conditions of one match, so it runs after placing has moved
    // each condition onto the match that binds what it reads, and it keys a
    // condition by the labels in scope, so it runs once they are distinct. The
    // read and the rule are both cut here, so they are collapsed alike.
    return collapseRepeatedConditions(specification);
}


/**
 * The feeds of a specification, with no check of its input.
 *
 * `buildFeeds` is this, with the connectivity check a replica needs before it
 * answers a feed. The two are separate modules because the check reads these
 * feeds: it refuses a specification one of whose feeds is the product of two
 * chains nothing joins.
 *
 * The feeds are cut from the feed form (`feedForm`), as jinaga-spec cuts them
 * (`Specification.feeds`, `JinagaSpec/Content.lean`; the walk is `walkFeedsBy`
 * in its `ports/typescript/feed-builder.ts`). The cut walks each level's
 * matches, each joined with its positive conditions. At each negative
 * condition, every feed so far
 *
 * - emits an *excluding* feed: the facts the condition reads, and stops;
 * - goes on filtered by the condition; and
 * - goes on *restored*: through the condition's matches, then those of one of
 *   their own negative conditions, walked the same way.
 *
 * A feed that completes the specification, filtered or restored, goes on to
 * each child specification of the projection, walked the same way after it.
 * An excluding feed stops before, so it carries no child's facts.
 *
 * An excluding feed is not cut at the whole feed so far, which would make the
 * feeds depend on the order the matches are written in. It is cut at the
 * match its condition is written on: that match, the matches it needs, and
 * the matches that grant access to it, with whatever conditions of those
 * matches the walk has already decided. A grant of a match is another match
 * of the same level that joins a given the match does not reach (see
 * ./grants.ts). It decides which readers may see the match's facts, so the
 * excluding feed carries it, and a replica does not send the facts of a match
 * to a reader the grant would refuse. Where two matches each join a given the
 * other does not, the one written first is the grant, so for such a product
 * the feeds still depend on the order.
 *
 * Only the feeds that walk at least one successor edge are emitted. A feed
 * whose every join walks predecessors delivers nothing, because a fact
 * travels with its predecessors. The walk enters a branch only when it can
 * yield such a feed.
 */
export function feedsOf(specification: Specification): Specification[] {
    const form = feedForm(specification);
    const feeds: Specification[] = [];
    for (const matches of walkSpecification(form)) {
        feeds.push(asFeed(form, matches));
    }
    return feeds;
}

/**
 * These matches as a feed of the specification's givens: only the givens they
 * use, in the specification's order, and no projection.
 */
function asFeed(specification: Specification, matches: Match[]): Specification {
    return {
        given: usedGivens(specification.given, matches).map(g => ({ label: g.label, conditions: [] })),
        matches,
        projection: { type: "composite", components: [] }
    };
}

/** A negative condition filtering on these matches. */
const notExists = (matches: Match[]): ExistentialCondition =>
    ({ type: "existential", exists: false, matches });

/** Add a condition to the last match of the feed. Every label it names is bound by then. */
function addLast(condition: Condition, feed: Match[]): Match[] {
    return feed.map((m, i) => i === feed.length - 1 ? { ...m, conditions: [...m.conditions, condition] } : m);
}

/** Some match walks a successor edge. */
const walksSuccessor = (matches: Match[]): boolean =>
    matches.some(m => m.conditions.some(c => isPathCondition(c) && c.rolesLeft.length > 0));

/**
 * Some match of the level, or of one of its negative conditions at any depth,
 * walks a successor edge: whether a walk through it can yield a feed.
 */
const deepWalks = (matches: Match[]): boolean =>
    walksSuccessor(level(matches)) || negativesOf(matches).some(deepWalks);

/** Some child specification, at any depth, can yield a feed. */
const projectionGrows = (projection: Projection): boolean =>
    children(projection).some(c => deepWalks(c.matches) || projectionGrows(c.projection));

/** Every label the matches declare, at any depth of condition. */
const declaredLabels = (matches: Match[]): string[] =>
    matches.flatMap(m => [m.unknown.name, ...m.conditions.flatMap(c => c.type === "existential" ? declaredLabels(c.matches) : [])]);

/**
 * For each match `flatten` joins into the level, in its order, the labels of
 * the matches whose conditions the walk decides before that match's own:
 * after `outer`, the matches of its level before it that it needs, with every
 * label they declare, and, inside a positive condition, the match that holds
 * the condition and what that one's are.
 */
const prior = (outer: string[], before: Match[], matches: Match[]): string[][] =>
    matches.flatMap((m, i) => {
        const labels = [...outer, ...needed(m, [...before, ...matches.slice(0, i)]).flatMap(h => declaredLabels([h]))];
        return [labels, ...m.conditions.flatMap(c => c.type === "existential" && c.exists ? prior([...labels, m.unknown.name], [], c.matches) : [])];
    });

/**
 * Each negative condition of the level, in the order of `negativesOf`: the
 * label of the match it is written on, and the labels whose conditions the
 * walk decides before it.
 */
interface Holder {
    label: string;
    prior: string[];
}

function holdersOf(matches: Match[]): Holder[] {
    const flattened = flatten(matches);
    const priors = prior([], [], matches);
    return flattened.flatMap((x, i) => negatives(x).map(() => ({ label: x.unknown.name, prior: priors[i] })));
}

/**
 * A negative condition the walk has decided: the label of the match it is
 * written on, the condition's matches, and how the walk went on. `restored`
 * is undefined when it went on filtered by the condition, and otherwise holds
 * the matches the restoration added.
 */
interface Decided {
    label: string;
    matches: Match[];
    restored: Match[] | undefined;
}

/**
 * What an excluding feed at one of a match's negative conditions holds before
 * the condition's own matches.
 *
 * `host` is the match, naming its grants. `baseOf` gives the level's context,
 * the matches before the host that it needs, with what the walk added for
 * their conditions, and the host's own matches. `holders` lists the host's
 * negative conditions still to walk, and `decided` the ones walked so far.
 */
interface Cut {
    holders: Holder[];
    decided: Decided[];
    host: Match;
    baseOf: (seed: Match) => Match[];
}

/** A decided condition, applied to what an excluding feed holds so far. */
const applyDecided = (feed: Match[], decided: Decided): Match[] =>
    decided.restored === undefined
        ? addLast(notExists(level(decided.matches)), feed)
        : [...feed, ...decided.restored];

/**
 * The excluding feed at the next negative condition, before the condition's
 * matches: the base at the host, then each condition already decided that is
 * written on a match the next condition depends on.
 */
function cutFeed(cut: Cut): Match[] {
    const around = cut.holders.length > 0 ? cut.holders[0].prior : [];
    return cut.decided
        .filter(d => around.includes(d.label))
        .reduce(applyDecided, cut.baseOf(cut.host));
}

/** The cut after the next negative condition, decided as `restored` says. */
const cutNext = (cut: Cut, matches: Match[], restored: Match[] | undefined): Cut => ({
    ...cut,
    holders: cut.holders.slice(1),
    decided: [...cut.decided, { label: cut.holders.length > 0 ? cut.holders[0].label : "", matches, restored }]
});

/**
 * The match, naming each of its grants in a path condition. Only `needed`
 * reads it, so that an excluding feed cut at the match carries its grants and
 * what they need.
 */
const withGrants = (match: Match, granting: Match[]): Match => ({
    unknown: match.unknown,
    conditions: [...match.conditions, ...granting.map((p): PathCondition => ({ type: "path", rolesLeft: [], labelRight: p.unknown.name, rolesRight: [] }))]
});

/** The match as its excluding feeds are cut at: naming its grants written before it. */
const hostOf = (context: GrantContext, before: Match[], match: Match): Match =>
    withGrants(match, grants(context, [...before, match], match));

/** What the walk does with a feed once a level is matched: the rest of the walk. */
type Continue = (feed: Match[]) => Generator<Match[]>;

/**
 * Walk a level's matches after `before`, extending `feed`. `outer` is the
 * level's context: the feed a child specification or a restoration goes on
 * from. `k` walks what follows the level, and `kGrows` says whether it can
 * yield a feed.
 */
function* levelWalk(context: GrantContext, k: Continue, kGrows: boolean, outer: Match[], feed: Match[], before: Match[], matches: Match[]): Generator<Match[]> {
    if (matches.length === 0) {
        yield* k(feed);
        return;
    }
    const [match, ...rest] = matches;
    const hosts = before.map((x, i) => hostOf(context, before.slice(0, i), x));
    const baseOf = (seed: Match): Match[] => {
        const keep = needed(seed, hosts).flatMap(h => declaredLabels([h]));
        return [...outer, ...feed.filter(x => keep.includes(x.unknown.name)), ...level([match])];
    };
    const cut: Cut = { holders: holdersOf([match]), decided: [], host: hostOf(context, before, match), baseOf };
    yield* negativeWalk(context,
        next => levelWalk(context, k, kGrows, outer, next, [...before, match], rest),
        kGrows || deepWalks(rest), cut, [...feed, ...level([match])], negativesOf([match]));
}

/** Walk a match's negative conditions, each branching as `feedsOf` describes. */
function* negativeWalk(context: GrantContext, k: Continue, kGrows: boolean, cut: Cut, feed: Match[], conditions: Match[][]): Generator<Match[]> {
    if (conditions.length === 0) {
        yield* k(feed);
        return;
    }
    const [condition, ...rest] = conditions;
    const after = kGrows || rest.some(deepWalks);
    const conditionLevel = level(condition);
    const excluding = [...cutFeed(cut), ...conditionLevel];
    const restoring = [...feed, ...conditionLevel];
    if (walksSuccessor(excluding)) {
        yield excluding;
    }
    if (walksSuccessor(feed) || after) {
        yield* negativeWalk(context, k, kGrows, cutNext(cut, condition, undefined), addLast(notExists(conditionLevel), feed), rest);
    }
    for (const canceller of negativesOf(condition)) {
        if (walksSuccessor(restoring) || after || deepWalks(canceller)) {
            yield* levelWalk(context,
                restored => negativeWalk(context, k, kGrows, cutNext(cut, condition, restored.slice(feed.length)), restored, rest),
                after, excluding, restoring, [], canceller);
        }
    }
}

/**
 * A positive feed, if it walks a successor edge, then the walk of each child
 * specification after it that can yield a feed. A child's grants are read
 * with the gates of its own chain of child specifications, from the top level
 * down, never a sibling's: sibling child specifications may each declare a
 * label of the same name.
 */
function projectionWalk(specification: Specification, chain: Match[][], projection: Projection): Continue {
    return function* (feed: Match[]) {
        if (walksSuccessor(feed)) {
            yield feed;
        }
        for (const child of children(projection)) {
            if (walksSuccessor(feed) || deepWalks(child.matches) || projectionGrows(child.projection)) {
                const childChain = [...chain, child.matches];
                yield* levelWalk(grantContext(specification, childChain.flat()),
                    projectionWalk(specification, childChain, child.projection), projectionGrows(child.projection),
                    feed, feed, [], child.matches);
            }
        }
    };
}

/** The matches of each feed of a feed form, in order. */
function walkSpecification(specification: Specification): Generator<Match[]> {
    return levelWalk(grantContext(specification, specification.matches),
        projectionWalk(specification, [specification.matches], specification.projection), projectionGrows(specification.projection),
        [], [], [], specification.matches);
}
