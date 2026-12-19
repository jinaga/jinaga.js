import { detectMisplacedGrants, MisplacedGrantError } from "../specification/grant-refusal";
import { Invalid } from "../specification/invalid";
import { Match, Specification } from "../specification/specification";
import { rootedErrors, wellFormedErrors } from "../specification/specification-validation";
import { DisconnectedSpecificationError, detectDisconnectedDescendants } from "../specification/UnionFind";

/**
 * Why a loader refuses a distribution rule
 * (jinaga-spec's `RuleRefusal`, `JinagaSpec/Content.lean`).
 */
export const ruleRefusals = ["notWellFormed", "notRooted", "userNotBound", "grantAfter", "grantInside"] as const;

export type RuleRefusal = typeof ruleRefusals[number];

export function isRuleRefusal(value: string): value is RuleRefusal {
    return (ruleRefusals as readonly string[]).includes(value);
}

/** A distribution rule a loader refuses, naming the clause it breaks. */
export class RuleRefusedError extends Invalid {
    constructor(
        public readonly refusal: RuleRefusal,
        message: string
    ) {
        super(message);
        this.name = "RuleRefusedError";
    }
}

/**
 * The refusal an error names, or null if it names none. {@link refuseRule}
 * throws a {@link RuleRefusedError} for the first three clauses and a
 * {@link MisplacedGrantError} for the other two, so read the clause from
 * either.
 */
export function refusalOfError(error: unknown): RuleRefusal | null {
    if (error instanceof RuleRefusedError || error instanceof MisplacedGrantError) {
        return error.refusal;
    }
    return null;
}

/**
 * Refuse a distribution rule that a loader may not accept
 * (jinaga-spec's `Rule.check`, `JinagaSpec/Content.lean`), in the order a
 * loader runs the clauses.
 *
 * A rule is held to less than a read. A read is cut into the feeds its reader
 * asked for, so jinaga-spec refuses one whose feeds would be a product
 * (`Specification.isBindable`). A rule asks for no feed: it establishes the
 * ones it can serve and denies a reader whose feed is not among them, so the
 * products of its cut are dropped rather than refusing the rule
 * (`Rule.feeds`, `buildRuleFeeds` in
 * `../specification/feed-builder.ts`). What is left is five clauses:
 *
 * 1. `notWellFormed` -- the share specification, or a child specification of
 *    its projection, names a label out of scope, declares one already in
 *    scope, or declares one reserved for the split (`isWellFormedDeep`).
 * 2. `notRooted` -- some match of the share specification, at any depth, has
 *    no path condition (`isRootedDeep`, {@link rootedErrors}). A match reached
 *    only through an existential condition counts. `validateSpecification`
 *    asks more of a read, that the path condition be written first, and a
 *    rule is not held to it: where the path condition is written is a writing
 *    difference, and a reader is matched to a rule by canonical form, which
 *    forgets it.
 * 3. `userNotBound` -- the rule has a user query that cannot be run
 *    (`Rule.userBound`): it is not well formed, not rooted, or not connected
 *    as written. Such a query names nobody, so the rule would share with
 *    nobody. A user query is run, never cut into feeds, so nothing is asked
 *    of its feeds. See {@link userNotBoundReason} for the one clause of
 *    jinaga-spec's that this library does not apply.
 * 4. `grantAfter` and 5. `grantInside` -- the share specification's feed form
 *    writes a grant after what it grants, or as a positive condition on its
 *    host (`isGrantsBefore`, `isGrantsOutside`; see
 *    `../specification/grant-refusal.ts`).
 *
 * Nothing refuses a rule for its size, and nothing refuses it for the order
 * its matches are written in: a reader is matched to a rule by canonical
 * form, which forgets that order, so whether a rule loads does not depend on
 * it either.
 *
 * @param share The rule's share specification.
 * @param user The rule's user query, or null where it shares with everyone.
 * @throws RuleRefusedError naming the first clause the rule breaks.
 */
export function refuseRule(share: Specification, user: Specification | null): void {
    const notWellFormed = wellFormedErrors(share);
    if (notWellFormed.length > 0) {
        throw new RuleRefusedError("notWellFormed",
            `The specification of a distribution rule is not valid. ${notWellFormed.join(" ")}`);
    }
    const notRooted = notRootedErrors(share);
    if (notRooted.length > 0) {
        throw new RuleRefusedError("notRooted",
            `The specification of a distribution rule is not valid. ${notRooted.join(" ")}`);
    }
    if (user !== null) {
        const notBound = userNotBoundReason(user);
        if (notBound) {
            throw new RuleRefusedError("userNotBound",
                `The user specification of a distribution rule is not valid. ${notBound}`);
        }
    }
    // Clauses 4 and 5. The refusal names which of the two it is.
    detectMisplacedGrants(share);
}

/**
 * Every match with no path condition, at any depth (`isRootedDeep`), of the
 * specification and of the conditions on its givens.
 *
 * jinaga-spec's `Specification` cannot express a condition on a given, so
 * `isRootedDeep` says nothing about one. Its matches are cut into feeds like
 * any other, from a gate bound to that given, so an unrooted one among them
 * names no candidates there either.
 */
function notRootedErrors(specification: Specification): string[] {
    const matchesOnly = (matches: Match[]): Specification =>
        ({ given: [], matches, projection: { type: "composite", components: [] } });
    return [
        ...rootedErrors(specification),
        ...specification.given.flatMap(given => given.conditions.flatMap(
            condition => rootedErrors(matchesOnly(condition.matches))))
    ];
}

/**
 * Why the rule's user query cannot be run (jinaga-spec's `Rule.userBound`), or
 * null when it can.
 *
 * jinaga-spec asks in addition that the query take exactly as many givens as
 * the share specification (`Proof.runnable`). This library lets it take fewer
 * and binds those by correspondence, which `DistributionEngine` relies on, so
 * that clause is not checked here.
 */
function userNotBoundReason(user: Specification): string | null {
    const errors = wellFormedErrors(user).concat(notRootedErrors(user));
    if (errors.length > 0) {
        return errors.join(" ");
    }
    try {
        detectDisconnectedDescendants(user);
    }
    catch (error) {
        if (error instanceof DisconnectedSpecificationError) {
            return error.message;
        }
        throw error;
    }
    return null;
}
