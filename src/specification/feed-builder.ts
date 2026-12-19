import { Specification } from "./specification";
import { detectDisconnectedSpecification, isJoined } from "./UnionFind";
import { feedsOf } from "./feeds";

/**
 * Decompose a specification into the feeds a replica exchanges with its peers.
 *
 * A feed is refused before it is built when it would be the product of two
 * chains that nothing in it joins. No replica can answer such a feed without
 * enumerating that product, so the specification is outside the language
 * (jinaga/jinaga-spec#55). `detectDisconnectedSpecification` is that refusal,
 * and `feedsOf` is the decomposition itself.
 */
export function buildFeeds(specification: Specification): Specification[] {
    detectDisconnectedSpecification(specification);
    return feedsOf(specification);
}

/**
 * The feeds of a distribution rule's share specification
 * (jinaga-spec's `Rule.feeds`, `JinagaSpec/Content.lean`).
 *
 * A reader asks for every feed of its specification, so one that would be a
 * product refuses the read. A rule asks for none: it establishes the feeds it
 * can serve, and a reader whose feed is not among them is denied. So the cut
 * is the same (`feedsOf`, jinaga-spec's `Rule.cut`), and the feeds that are
 * not joined are dropped rather than refusing the rule. The filter is per
 * feed: a product among a rule's feeds costs that feed alone.
 */
export function buildRuleFeeds(specification: Specification): Specification[] {
    return feedsOf(specification).filter(isJoined);
}
