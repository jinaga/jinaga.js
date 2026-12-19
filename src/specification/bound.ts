import { feedsOf } from "./feeds";
import { detectMisplacedGrants } from "./grant-refusal";
import { Invalid } from "./invalid";
import { Specification } from "./specification";
import { givenNameErrors, validateSpecification, wellFormedErrors } from "./specification-validation";
import { detectDisconnectedSpecification } from "./UnionFind";

/**
 * Report why a reader's proof is not bound, so a replicator refuses it with
 * 400 rather than deciding it against its rules.
 *
 * This is jinaga-spec's `Proof.bound` (RR-1, `JinagaSpec/Content.lean`,
 * proved to decide `Proof.Bound` by `Proof.bound_iff`), assembled from the
 * checks this library already holds. A replicator that assembles it itself
 * lags the rule as the spec grows, and the clauses are not independent: a
 * read is bound only when the specification passes what the feed endpoint
 * asks of a feed *and* so does each feed of its feed form, which no single
 * existing check decides.
 *
 * An empty result means the proof is bound. Each message names one clause
 * that failed, in the order `bound` evaluates them, because a later clause
 * reads a form that an earlier one vouches for: the connectedness and grant
 * checks read the placed form of a specification that is already well formed
 * and rooted, and the per-feed checks read feeds cut from a specification
 * that is already feed-bindable.
 *
 * @param specification The proof's specification.
 * @param givenCount How many facts the proof supplies for its givens.
 * @returns One message per clause that fails, or an empty array when the proof is bound.
 */
export function boundErrors(specification: Specification, givenCount: number): string[] {
    const errors: string[] = [];
    if (givenCount !== specification.given.length) {
        errors.push(`The proof supplies ${givenCount} fact${givenCount === 1 ? "" : "s"} ` +
            `for ${specification.given.length} given${specification.given.length === 1 ? "" : "s"}. ` +
            `A proof that leaves a given unbound says nothing about which facts its reader can reach.`);
    }
    const conditioned = specification.given.filter(given => given.conditions.length > 0);
    if (conditioned.length > 0) {
        const names = conditioned.map(given => `'${given.label.name}'`).join(", ");
        errors.push(`The given${conditioned.length === 1 ? "" : "s"} ${names} ` +
            `carr${conditioned.length === 1 ? "ies" : "y"} conditions. ` +
            `jinaga-spec's specification cannot express a condition on a given, so no theorem covers a proof ` +
            `that has one. Write the condition as a match of its own.`);
    }
    if (errors.length > 0) {
        return errors;
    }
    const ofSpecification = feedBindableErrors(specification);
    if (ofSpecification.length > 0) {
        return ofSpecification;
    }
    // A read is bound only when the feed endpoint would accept every feed it
    // would request (`Replicator.feed_of_bound`). A feed of cut G, placed and
    // cut as a read of its own, can fail where the read passes: placement can
    // move a condition onto an earlier match, which then has a grant written
    // after it (jinaga-spec's vector `feed-not-bindable-proof`), or a feed of
    // the feed can be a product.
    return feedsOf(specification).flatMap(feedBindableErrors);
}

/**
 * Report why a specification is not one the feed endpoint would serve
 * (jinaga-spec's `Specification.isFeedBindable`): every descendant well
 * formed (`wellFormedErrors`), every match at any depth rooted by a path
 * condition (`validateSpecification`, which is jinaga-spec's
 * `isRootedDeep`), its givens named once (`givenNameErrors`), every
 * descendant of the placed form connected and every feed of its feed form
 * joined (`detectDisconnectedSpecification`), and, of that feed form, each
 * grant written before what it grants and none as a positive condition on
 * its host (`detectMisplacedGrants`).
 *
 * The first three read the specification as written, and the last two read
 * the form the feeds are cut from. That form is well formed and rooted
 * whenever the written form is (jinaga-spec#165 T15a), so the last two run
 * only once the first three are satisfied, and they are not asked to walk
 * labels a defect left dangling.
 */
function feedBindableErrors(specification: Specification): string[] {
    const written = [
        ...wellFormedErrors(specification),
        ...validateSpecification(specification),
        ...givenNameErrors(specification)
    ];
    if (written.length > 0) {
        return written;
    }
    return [
        ...refusal(detectDisconnectedSpecification, specification),
        ...refusal(detectMisplacedGrants, specification)
    ];
}

/**
 * The message of a check that refuses by throwing, or nothing when it
 * accepts. Only an `Invalid` is a refusal; anything else is a defect in the
 * check itself and goes to the caller.
 */
function refusal(check: (specification: Specification) => void, specification: Specification): string[] {
    try {
        check(specification);
        return [];
    }
    catch (error) {
        if (error instanceof Invalid) {
            return [error.message];
        }
        throw error;
    }
}
