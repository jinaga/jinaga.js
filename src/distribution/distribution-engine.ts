import { User } from "../model/user";
import { describeSpecification } from "../specification/description";
import { computeFeedHash } from "../specification/feed-cache";
import { buildFeeds } from "../specification/feed-builder";
import { EdgeDescription, FactDescription, NotExistsConditionDescription, Skeleton, skeletonOfSpecification } from "../specification/skeleton";
import { Specification, isPathCondition, specificationIsIdentity } from "../specification/specification";
import { DISTRIBUTION_USER_LABEL, intersectSpecificationWithDistributionRule, labelsOfSpecification, pinProjectedFactToGiven, unusedLabel } from "../specification/specification-intersection";
import { FactReference, ReferencesByName, Storage, factReferenceEquals } from "../storage";
import { Prepared, assignment, correspondencesOf, prepare } from "./canonical-form";
import { DistributionRules } from "./distribution-rules";

export interface DistributionIntersectionBranch {
  /**
   * Aligned with `specification.given`. When intersection occurred, this is
   * the original `start` with the user's fact reference appended in the
   * position of the synthetic `distributionUser` given.
   */
  start: FactReference[];
  /**
   * The specification for this branch. Either the original (passthrough) or
   * a spec with a synthetic `distributionUser` given that filters results
   * by one rule's user pattern.
   */
  specification: Specification;
  /**
   * Present on an intersected branch: the user query of the rule this branch
   * lifts, and the facts its givens take under the correspondence that
   * selected the rule. A result of this query that names the reader is what
   * can turn the rule's refusal of the caller's own feeds into service, so it
   * is what a refused subscription listens to before it asks again. Absent on
   * a passthrough branch.
   */
  userQuery?: {
    start: FactReference[];
    specification: Specification;
  };
}

export interface DistributionIntersectionResult {
  /**
   * One branch per matching distribution rule. Multiple branches express
   * OR semantics across rules (a row is authorized if any branch's auth
   * pattern is satisfied). For passthrough (already authorized, or no
   * applicable rule) the array has length 1 and carries the original
   * `(start, specification)` unchanged.
   */
  branches: DistributionIntersectionBranch[];
  /**
   * True when the intersection algorithm produced rewritten specs. False
   * when the original spec was returned unchanged in a single branch.
   */
  intersected: boolean;
}

/**
 * A discriminant that categorizes *why* a feed could not be distributed. The
 * categories split by whether the outcome can self-heal when a fact later
 * arrives (see issue #207):
 *
 * - `no-matching-rule` / `spec-more-restrictive-than-rule` are structural
 *   authoring errors: no rule covers the feed, so it can never self-heal.
 * - `principal-excluded` means a rule's shape matched but the logged-in user
 *   is not among those it authorizes.
 * - `not-authenticated` means a rule's shape matched but no user is logged in.
 *
 * Note the distinction between the two "restrictive" ideas: a rule that is too
 * restrictive *for this user* (the rule excludes them) is not a distinct code —
 * it surfaces as `principal-excluded`. That is different from
 * `spec-more-restrictive-than-rule`, which is about the *target specification*
 * carrying structure some rule lacks, and is produced by the near-miss
 * classification pass. Do not add a code the engine cannot produce.
 *
 * That code covers two situations the near-miss pass tells apart in its
 * *reason* (see `describeNearMiss`): the target traverses to a fact type no
 * rule shares, or the target adds a not-exists condition no rule imposes. Only
 * the second is literally "more restrictive"; the first asks for more. Both
 * deny correctly. The code name is retained for wire compatibility. A client
 * that carries `isDistributionDenialCode` tolerates a code it does not
 * recognize (`distributionDiagnostic.ts`, issue #439), so a code added here reaches
 * such a client as a non-structural denial rather than failing its whole
 * `POST /feeds` response; a client released before that rejects the response,
 * which is the constraint on introducing one.
 *
 * `distributionDenialCodes` is the runtime source of truth; the type is derived
 * from it so callers (e.g. the `POST /feeds` response parser) can tell a code
 * this engine knows from one it does not, against the same list.
 */
export const distributionDenialCodes = [
  'no-matching-rule',
  'spec-more-restrictive-than-rule',  // produced by the near-miss classification pass
  'principal-excluded',
  'not-authenticated',
] as const;

export type DistributionDenialCode = typeof distributionDenialCodes[number];

/**
 * A denial code as it arrives on the wire. Replicas are peers, and a newer peer
 * may report a code this one has never heard of, so the set of codes a client
 * can *receive* is every string -- not the set this engine can *produce*
 * (issue #439).
 *
 * `string & {}` rather than a bare `string` so that a literal this engine knows
 * still narrows and still autocompletes; widening to `string` would erase the
 * union and with it every exhaustiveness check that reads one.
 *
 * Only values crossing the wire use it: `FeedDecision.code` and
 * `DistributionDiagnostic.code`. What this engine itself produces stays
 * `DistributionDenialCode`, because widening that would let a code the engine
 * cannot produce be written into a `DistributionFailure`.
 */
export type ReportedDenialCode = DistributionDenialCode | (string & {});

/**
 * True when a received code is one this engine knows. The meaning of a code it
 * does not know is defined and is the safe one: not structural, so it never
 * reaches `DistributionDeniedError`, and not a claim that an arriving fact can
 * heal the feed (see `isPendingAuthorization`).
 */
export function isDistributionDenialCode(code: string): code is DistributionDenialCode {
  return (distributionDenialCodes as readonly string[]).includes(code);
}

/**
 * The kinds of verdict a `POST /feeds` decision can report: the feed is
 * authorized, it is withheld but can still self-heal, or it is denied. This is
 * the set a replica *produces*, and it is closed.
 *
 * `feedDecisionKinds` is the runtime source of truth and the type is derived
 * from it, for the same reason as `distributionDenialCodes` above: a reader
 * tells a kind this replica knows from one it does not against this one list,
 * rather than restating it.
 */
export const feedDecisionKinds = [
  'authorized',
  'reactive',
  'denied',
] as const;

export type FeedDecisionKind = typeof feedDecisionKinds[number];

/**
 * A decision kind as it arrives on the wire. Replicas are peers, and a newer
 * peer may report a kind this one has never heard of, so the set of kinds a
 * client can *receive* is every string -- not the set it can *produce*
 * (issue #439).
 *
 * `string & {}` rather than a bare `string` for the same reason as
 * `ReportedDenialCode`: a literal this replica knows still narrows and still
 * autocompletes.
 *
 * Only values crossing the wire use it: `FeedDecision.decision` and
 * `DistributionDiagnostic.decision`.
 */
export type ReportedFeedDecisionKind = FeedDecisionKind | (string & {});

/**
 * True when a received decision kind is one this replica knows. The meaning of
 * a kind it does not know is defined, and it is the safe one: a denial that no
 * path reads as authorization and that is never structural, whatever code
 * accompanies it (see `toDistributionDiagnostics` and `isStructuralDenial`).
 *
 * A code is interpretable only under a kind this client knows, because the code
 * says why *that* verdict was reached. So this predicate, and not only
 * `isDistributionDenialCode`, gates the structural reading.
 */
export function isFeedDecisionKind(decision: string): decision is FeedDecisionKind {
  return (feedDecisionKinds as readonly string[]).includes(decision);
}

export interface DistributionSuccess {
  type: 'success';
}

/**
 * The per-feed detail behind a distribution failure. `feed` is the same
 * URL-safe hash the client uses to fetch the feed, so callers can correlate a
 * denial with a specific feed.
 */
export interface DistributionPerFeedFailure {
  feed: string;
  code: DistributionDenialCode;
  reason: string;
}

export interface DistributionFailure {
  type: 'failure';
  reason: string;
  code: DistributionDenialCode;
  perFeed: DistributionPerFeedFailure[];
}

export type DistributionResult = DistributionSuccess | DistributionFailure;

/**
 * The single-feed result computed by `canDistributeTo`. It carries a code and
 * reason but not the per-feed array or feed hash; `canDistributeToAll`
 * assembles those into the aggregate `DistributionFailure`.
 */
interface PerFeedFailure {
  type: 'failure';
  reason: string;
  code: DistributionDenialCode;
}

type PerFeedResult = DistributionSuccess | PerFeedFailure;

/**
 * Relative actionability of the denial codes. `canDistributeToAll` reports the
 * most-actionable code across all failing feeds: structural authoring errors
 * first (a too-narrow spec is the most specific), then principal exclusion,
 * then missing authentication.
 */
const denialCodePriority: { [code in DistributionDenialCode]: number } = {
  'spec-more-restrictive-than-rule': 4,
  'no-matching-rule': 3,
  'principal-excluded': 2,
  'not-authenticated': 1,
};

export class DistributionEngine {
  constructor(
    private distributionRules: DistributionRules,
    private store: Storage,
    private isTest: boolean = false
  ) { }

  async canDistributeToAll(targetFeeds: Specification[], namedStart: ReferencesByName, user: FactReference | null): Promise<DistributionResult> {
    // TODO: Minimize the number hits to the database.
    const perFeed: DistributionPerFeedFailure[] = [];
    for (const targetFeed of targetFeeds) {
      const feedResult = await this.canDistributeTo(targetFeed, namedStart, user);
      if (feedResult.type === 'failure') {
        perFeed.push({
          feed: computeFeedHash(targetFeed, namedStart),
          code: feedResult.code,
          reason: feedResult.reason
        });
      }
    }
    if (perFeed.length > 0) {
      // Pick the most-actionable code across all failing feeds while keeping
      // the full per-feed detail for callers that want to inspect it.
      const code = perFeed.reduce((most, f) =>
        denialCodePriority[f.code] > denialCodePriority[most] ? f.code : most,
        perFeed[0].code);
      return {
        type: 'failure',
        reason: perFeed.map(f => f.reason).join('\n\n'),
        code,
        perFeed
      };
    }
    else {
      return {
        type: 'success'
      };
    }
  }

  private async canDistributeTo(targetFeed: Specification, namedStart: ReferencesByName, user: FactReference | null): Promise<PerFeedResult> {
    const targetGivens = new Map<string, FactReference>(targetFeed.given.map(g => [g.label.name, namedStart[g.label.name]]));
    const target = preparedTarget(targetFeed);
    const reasons: string[] = [];
    for (const rule of this.distributionRules.rules) {
      for (const ruleFeed of rule.feeds) {
        // A rule's feed covers the target when the two have one canonical
        // form: the same facts, related by the
        // same path conditions and existential conditions, with the same
        // facts in the tuple, whatever the labels are called and in whatever
        // order the matches and conditions are written. Each correspondence
        // fixes which of the target's givens each of the rule's givens takes.
        // The user query is run under those assignments only: every one the
        // form's symmetries relate, and never another assignment of givens
        // of the same type (#477).
        for (const gamma of correspondencesOf(target, preparedFeed(ruleFeed))) {
          // If this rule applies to any user, then we can distribute.
          if (rule.user === null) {
            return {
              type: 'success'
            };
          }

          // If there is no user logged in, then we cannot distribute.
          if (user === null) {
            if (reasons.length === 0) {
              reasons.push(`User is not logged in.`);
            }
          }
          else {
            // The user query takes the share specification's givens, by
            // name. A rule feed that does not use one of them leaves it
            // unbound, and an unbound user query names nobody (jinaga-spec's
            // `Rule.userProof`).
            const ruleAssignment = assignment(gamma, targetGivens);
            if (!rule.specification.given.every(g => ruleAssignment.has(g.label.name))) {
              reasons.push(`The feed does not bind every given of ${describeSpecification(rule.user, 0)}`);
              continue;
            }
            const givens = rule.specification.given.map(g => ruleAssignment.get(g.label.name)!);

            // The projection must be a singular label.
            if (rule.user.projection.type !== 'fact') {
              throw new Error('The projection must be a singular label.');
            }
            const label = rule.user.projection.label;

            // If the user specification is deterministic, then pick the labeled given.
            if (specificationIsIdentity(rule.user)) {
              const userReference = executeDeterministicSpecification(rule.user, label, givens);
              // If the user matches the given, then we can distribute to the user.
              const authorized = factReferenceEquals(user)(userReference);
              if (authorized) {
                return {
                  type: 'success'
                };
              }

              if (this.isTest) {
                reasons.push(
                  `The user does not match ${describeSpecification(rule.user, 0)}.\n` +
                  `User hash: ${user.hash}\n` +
                  `Expected hash: ${userReference.hash}`
                );
              } else {
                reasons.push(`The user does not match ${describeSpecification(rule.user, 0)}`);
              }
            }
            else {
              // Ask the store about this one user, rather than reading every
              // user the rule names and searching the list (#516). The user
              // query gains one given, which takes the reader, and its
              // projected user is pinned to it. A solution means the rule
              // names the reader; the count of solutions is the number of
              // ways it does, which does not grow with the audience.
              //
              // The decision needs one bit, so a store that can reach it for
              // less than the cost of composing the solutions says so with
              // `exists` and answers that instead (#527). The question is the
              // same specification over the same start facts either way; a
              // store that does not offer `exists` composes the solutions and
              // the engine tests whether there are any, as before.
              const pinned = pinnedUserQuery(rule.user);
              const start = [...givens, user];
              const named = this.store.exists
                ? await this.store.exists(start, pinned)
                : (await this.store.read(start, pinned)).length > 0;
              if (named) {
                return {
                  type: 'success'
                };
              }

              if (this.isTest) {
                // The refusal stands. Only a test reads the whole audience,
                // to name the hashes it holds, and only after the pinned
                // read has already decided.
                const users = await this.store.read(givens, rule.user);
                const results = users.map(u => u.tuple[label]);
                reasons.push(
                  `The user does not match ${describeSpecification(rule.user, 0)}.\n` +
                  `User hash: ${user.hash}\n` +
                  `Expected hashes: [${results.map(r => r.hash).join(", ")}]`
                );
              } else {
                reasons.push(`The user does not match ${describeSpecification(rule.user, 0)}`);
              }
            }
          }
        }
      }
    }

    // No rule feed has the target's canonical form, or no rule that has one
    // names the user. A feed is not covered by composing several rules: the
    // rules' feeds that would cover parts of it can hold together what no
    // one rule shares (jinaga-spec vectors `alias-beside-members` and
    // `dropped-identity`).

    if (reasons.length === 0) {
      // No rule's shape matched the target at all. Run the diagnostic-only
      // near-miss pass (W2, off the hot path): does the target contain all of
      // some rule's facts, edges, and not-exists conditions, plus structure the
      // rule lacks? If so, name the structure — that is what the developer has
      // to add to the rule.
      const nearMiss = findNearMissRule(skeletonOfSpecification(targetFeed), this.distributionRules);
      if (nearMiss !== null) {
        return {
          type: 'failure',
          code: 'spec-more-restrictive-than-rule',
          reason: `Cannot distribute to ${describeSpecification(targetFeed, 0)}` +
            `${describeNearMiss(nearMiss)}` +
            `${describeSpecification(nearMiss.ruleFeed, 0)}`
        };
      }
      return {
        type: 'failure',
        code: 'no-matching-rule',
        reason: `Cannot distribute to ${describeSpecification(targetFeed, 0)}No rules apply to this feed.`
      };
    }

    // A rule's shape matched but authorization failed. When no user is logged
    // in this is `not-authenticated`; otherwise the user is not among those the
    // matching rule authorizes (`principal-excluded`).
    return {
      type: 'failure',
      code: user === null ? 'not-authenticated' : 'principal-excluded',
      reason: `Cannot distribute to ${describeSpecification(targetFeed, 0)}${reasons.join('\n')}`
    };

    function executeDeterministicSpecification(specification: Specification, label: string, permutation: FactReference[]) {
      // If the label is a given, then return the associated fact reference.
      const givenIndex = specification.given.findIndex(g => g.label.name === label);
      if (givenIndex !== -1) {
        const userReference = permutation[givenIndex];
        return userReference;
      }

      // Find the match with the unknown matching the projected label.
      const match = specification.matches.find(m => m.unknown.name === label);
      if (!match) {
        throw new Error(`The user specification must have a match with an unknown labeled '${label}'.`);
      }

      // Find the right-hand side of the path condition in that match.
      const referencedLabels = match.conditions
        .filter(isPathCondition)
        .map(c => c.labelRight);
      if (referencedLabels.length !== 1) {
        throw new Error(`The user specification must have exactly one path condition with an unknown labeled '${label}'.`);
      }
      const referencedLabel = referencedLabels[0];

      // Find the given that the match references.
      const index = specification.given.findIndex(g => g.label.name === referencedLabel);
      if (index === -1) {
        throw new Error(`The user specification must have a given labeled '${label}'.`);
      }
      const userReference = permutation[index];
      return userReference;
    }
  }

  /**
   * Compose a specification with a distribution rule's user specification so
   * the result set is naturally gated by the rule. Exposed for unit testing
   * the algorithm; runtime callers should prefer `intersectForSubscribe`,
   * which only intersects when the user isn't already authorized.
   */
  intersectSpecificationWithDistributionRule(specification: Specification, ruleSpecification: Specification): Specification {
    return intersectSpecificationWithDistributionRule(specification, ruleSpecification);
  }

  /**
   * Lets a subscription succeed before its reader is authorized. Asks: can
   * this subscribe call proceed as-is, or do we need to compose the spec with
   * distribution rules so it filters by an authorizing fact that hasn't
   * arrived yet?
   *
   * - If the user is already authorized, returns one passthrough branch
   *   with the original spec/start — no work to do.
   * - If one or more rules' share-specs match the target spec by canonical
   *   form but the user doesn't currently satisfy any user-spec, returns one
   *   intersected branch *per* matching rule. The observer evaluates all
   *   branches locally in parallel; a row is delivered when any branch's auth
   *   pattern fires (OR semantics).
   * - If no applicable rule was found at all, returns one passthrough
   *   branch; the query path will continue to fail authorization, which is
   *   the right behavior — intersection doesn't relax authorization, it
   *   makes it reactive.
   *
   * The intersected branches are for a subscriber to evaluate locally. Their
   * feeds are not some rule's feeds -- the lifted user query's own feeds
   * among them -- and hold facts no rule shares with the reader, so they are
   * never to be served without the check.
   * What a subscriber asks a replicator for is still its own specification,
   * and each branch's `userQuery` says when to ask again.
   */
  async intersectForSubscribe(
    start: FactReference[],
    specification: Specification,
    user: FactReference | null
  ): Promise<DistributionIntersectionResult> {
    const namedStart = specification.given.reduce((map, given, index) => ({
      ...map,
      [given.label.name]: start[index]
    }), {} as ReferencesByName);

    const targetFeeds = buildFeeds(specification);
    const authResult = await this.canDistributeToAll(targetFeeds, namedStart, user);
    if (authResult.type === 'success') {
      return { branches: [{ start, specification }], intersected: false };
    }

    // The user isn't authorized by any rule. See
    // which rules' share-specs apply to the user's spec (one canonical
    // form) and have non-null user-specs — those are the rules whose
    // auth conditions, bound to the spec's givens by each correspondence,
    // become OR-branches.
    const matchingRules = findRulesForIntersection(specification, this.distributionRules, targetFeeds);
    if (matchingRules.length === 0) {
      return { branches: [{ start, specification }], intersected: false };
    }

    // The synthetic `distributionUser` given is bound to the logged-in user.
    // When no user is logged in, fall back to a sentinel reference — the
    // existential will then never be satisfied (no User fact will ever
    // match), so the subscription stays empty until login + auth fact both
    // exist. Normalize to a bare {type, hash} so the observer's tuple hash
    // matches the inverse engine's tuple hash byte-for-byte (the user fact
    // from JinagaTest carries dehydrated predecessors/fields that the
    // spec runner discards).
    const userRef: FactReference = user
      ? { type: user.type, hash: user.hash }
      : { type: User.Type, hash: "" };
    const branches: DistributionIntersectionBranch[] = matchingRules.map(({ user: ruleUserSpec, givenMapping }) => ({
      start: [...start, userRef],
      specification: intersectSpecificationWithDistributionRule(specification, ruleUserSpec, givenMapping),
      userQuery: {
        start: ruleUserSpec.given.map(g => namedStart[givenMapping[g.label.name]]),
        specification: ruleUserSpec
      }
    }));
    return { branches, intersected: true };
  }
}

/**
 * Each rule feed's canonical form, summary and keys, prepared the first time
 * the feed is compared and kept while the feed lives. A rule's feeds do not
 * change once `DistributionRules` builds them.
 */
const preparedFeeds = new WeakMap<Specification, Prepared>();

function preparedFeed(ruleFeed: Specification): Prepared {
  let prepared = preparedFeeds.get(ruleFeed);
  if (prepared === undefined) {
    prepared = prepare(ruleFeed);
    preparedFeeds.set(ruleFeed, prepared);
  }
  return prepared;
}

/**
 * Each rule's user query with its projected user pinned to one more given,
 * prepared the first time the rule is checked and kept while the rule lives.
 * A rule's user query does not change once `DistributionRules` holds it.
 */
const pinnedUserQueries = new WeakMap<Specification, Specification>();

/**
 * A rule's user query asking about one user: the same query with one more
 * given, which takes the reader, and its projected user pinned to that
 * given. Reading it answers whether the rule names that reader without
 * listing the users it names (#516).
 *
 * The new given takes a name no label of the user query holds, at any depth,
 * so a rule whose author wrote `distributionUser` is pinned to a given of
 * another name rather than to that author's label.
 */
function pinnedUserQuery(userQuery: Specification): Specification {
  let pinned = pinnedUserQueries.get(userQuery);
  if (pinned === undefined) {
    const pinnedGivenName = unusedLabel(DISTRIBUTION_USER_LABEL, labelsOfSpecification(userQuery));
    const { matches, projectedType, pinnedLabel } = pinProjectedFactToGiven(userQuery, pinnedGivenName);
    pinned = {
      given: [
        ...userQuery.given,
        {
          label: { name: pinnedGivenName, type: projectedType },
          conditions: []
        }
      ],
      matches,
      // The pinned label rather than the user query's own projection, which
      // can name a given. Only the count of solutions decides, and every
      // store projects an unknown.
      projection: { type: 'fact', label: pinnedLabel }
    };
    pinnedUserQueries.set(userQuery, pinned);
  }
  return pinned;
}

/**
 * The most reader feeds `preparedTarget` keeps. A replicator receives its
 * specifications from readers, so the cache must not grow with whatever they
 * send.
 */
const preparedTargetLimit = 1000;

/**
 * Each reader feed's canonical form, summary and keys, kept under the feed's
 * exact text, its `JSON.stringify`, and dropped least recently used once
 * `preparedTargetLimit` feeds are kept.
 *
 * A reader's feeds arrive as new objects on every registration, stream
 * delivery and intersection (`buildFeeds` makes them), but an application
 * sends the same few specifications from every reader, many times. A
 * preparation depends on the feed alone, not on the rules or the store, so
 * it is computed once for each text and read from here after. Identical
 * text is an identical specification, so a hit never returns another feed's
 * preparation; a feed written differently misses and is prepared again. It
 * is not keyed on `computeFeedHash`, which hashes the skeleton, and
 * skeletons have dropped an identity before (#478); nor on the canonical
 * key, which is what preparing computes.
 */
const preparedTargets = new Map<string, Prepared>();

function preparedTarget(targetFeed: Specification): Prepared {
  const text = JSON.stringify(targetFeed);
  let prepared = preparedTargets.get(text);
  if (prepared === undefined) {
    prepared = prepare(targetFeed);
    if (preparedTargets.size >= preparedTargetLimit) {
      preparedTargets.delete(preparedTargets.keys().next().value!);
    }
  }
  else {
    preparedTargets.delete(text);
  }
  preparedTargets.set(text, prepared);
  return prepared;
}

/**
 * A rule's user specification, and the given of the target specification
 * that each of its givens takes.
 */
interface RuleIntersection {
  user: Specification;
  givenMapping: Record<string, string>;
}

/**
 * Find every rule that covers each of the target's feeds under one mapping of
 * givens. A correspondence of a target feed's canonical form with a rule
 * feed's pairs the target's givens with the rule's, whatever either is
 * called, so the rule's user specification takes the target's givens through
 * it, never by name or by position. A mapping is returned
 * only when every one of the target's feeds has a correspondence with some
 * feed of the rule that gives the rule's givens exactly those givens of the
 * target: the intersected specification gates all of the target's feeds by
 * one user query, so it must be the user query that names the reader for
 * each of them. A target with a feed that the rule does not cover, or covers
 * only under another mapping, is a read jinaga-spec refuses (a replicator
 * serves only feeds a rule covers for the reader, jinaga-spec#93), so it is
 * not intersected with that rule.
 *
 * A correspondence that leaves one of the rule's givens without a given of
 * the target names nobody, as it does in `canDistributeTo`, so it gives no
 * mapping.
 *
 * Returns one entry per rule and mapping, in declaration order; an empty
 * array means no rule is applicable. Multiple matches express OR semantics:
 * any one of the returned user-specs being satisfied authorizes the
 * subscriber. The observer evaluates one intersected branch per returned
 * entry and deduplicates results across branches.
 */
function findRulesForIntersection(
  specification: Specification,
  distributionRules: DistributionRules,
  targetFeeds: Specification[]
): RuleIntersection[] {
  const typeOfGiven = new Map(specification.given.map(g => [g.label.name, g.label.type]));
  const targets = targetFeeds.map(preparedTarget);
  const matches: RuleIntersection[] = [];
  if (targets.length === 0) return matches;
  for (const rule of distributionRules.rules) {
    const user = rule.user;
    if (user === null) continue;
    if (user.given.length !== rule.specification.given.length) continue;
    // The mappings under which the rule covers each target feed, by key.
    const mappingsOf = (target: Prepared): Map<string, Record<string, string>> => {
      const mappings = new Map<string, Record<string, string>>();
      for (const ruleFeed of rule.feeds) {
        for (const gamma of correspondencesOf(target, preparedFeed(ruleFeed))) {
          // gamma pairs a target given with a rule given; read it backwards.
          const targetOf = new Map<string, string>();
          for (const [targetName, ruleName] of gamma) {
            if (!targetOf.has(ruleName)) targetOf.set(ruleName, targetName);
          }
          const givenMapping: Record<string, string> = {};
          const bound = rule.specification.given.every((g, i) => {
            const targetName = targetOf.get(g.label.name);
            if (targetName === undefined) return false;
            if (typeOfGiven.get(targetName) !== user.given[i].label.type) return false;
            givenMapping[user.given[i].label.name] = targetName;
            return true;
          });
          if (!bound) continue;
          const key = JSON.stringify(user.given.map(g => givenMapping[g.label.name]));
          if (!mappings.has(key)) mappings.set(key, givenMapping);
        }
      }
      return mappings;
    };
    let common = mappingsOf(targets[0]);
    for (const target of targets.slice(1)) {
      if (common.size === 0) break;
      const covered = mappingsOf(target);
      common = new Map(Array.from(common).filter(([key]) => covered.has(key)));
    }
    for (const givenMapping of common.values()) {
      matches.push({ user, givenMapping });
    }
  }
  return matches;
}

/**
 * Diagnostic-only near-miss classification (W2, issue #207). Runs only when no
 * rule's feed has the target's canonical form, so it is off the hot path. Returns the first rule feed whose skeleton is a *proper subset* of
 * the target skeleton — meaning the target keeps every fact, edge, and
 * not-exists condition of the rule and adds at least one positive fact, join,
 * or condition the rule lacks. That is the "spec is more restrictive than the
 * rule" signal; the engine is the only place it can originate because the
 * client does not hold the replicator's distribution rules.
 *
 * It authorizes nothing: a rule covers only a feed of its own canonical form
 * (jinaga-spec vector `sub-feed-not-covered`), and this pass only names the
 * structure a target adds to a rule it does not match. Skeletons number facts
 * in walk order, so it can miss a near miss; it cannot admit a feed.
 */
function findNearMissRule(targetSkeleton: Skeleton, distributionRules: DistributionRules): NearMiss | null {
  for (const rule of distributionRules.rules) {
    for (const ruleFeed of rule.feeds) {
      const ruleSkeleton = skeletonOfSpecification(ruleFeed);
      if (skeletonIsProperSubset(ruleSkeleton, targetSkeleton)) {
        const unsharedFactTypes = Array.from(new Set(targetSkeleton.facts
          .filter(targetFact => !ruleSkeleton.facts.some(ruleFact => factsEqual(ruleFact, targetFact)))
          .map(fact => fact.factType)));
        return {
          ruleFeed,
          unsharedFactTypes,
          // A top-level edge the rule lacks means the target *traverses* to the
          // extra facts and would receive them. With no extra top-level edge,
          // the extra facts entered the skeleton as the witnesses of a
          // not-exists condition the target added.
          traversesFurther: targetSkeleton.edges.length > ruleSkeleton.edges.length
        };
      }
    }
  }
  return null;
}

/**
 * The near-miss rule feed, and what the target has that it does not.
 */
interface NearMiss {
  ruleFeed: Specification;
  unsharedFactTypes: string[];
  traversesFurther: boolean;
}

/**
 * Explain a near miss in the terms the developer has to act on: which fact
 * types the rule does not share, and why adding them to the rule is the fix.
 *
 * Both branches deny, and both deny correctly. They are distinguished because
 * the remedies read differently, and because the wire code
 * (`spec-more-restrictive-than-rule`, kept for compatibility — older clients
 * reject a code they do not know, see `messageParsers.ts`) describes only the
 * second. A developer told "your specification is more restrictive than the
 * rule" while the real problem is that it asks for a fact type no rule shares
 * will look in the wrong place.
 */
function describeNearMiss(nearMiss: NearMiss): string {
  // The extra structure is usually a fact type the rule never mentions, and
  // naming it is the whole point. It need not be: a target can also add an edge
  // between facts the rule already has, in which case there is no new type to
  // name and the sentence has to stand without one.
  const types = nearMiss.unsharedFactTypes.join(', ');
  if (nearMiss.traversesFurther) {
    const what = types.length > 0
      ? `traverses to ${types}, which this rule does not share`
      : `joins facts in a way this rule does not`;
    return `The specification ${what}. ` +
      `A rule authorizes only the facts its own feeds deliver. If the extra facts come ` +
      `from a projection, share a specification with the same projection. Near miss: `;
  }
  const over = types.length > 0 ? ` over ${types}` : '';
  return `The specification adds a not-exists condition${over}, which this rule ` +
    `does not contain. A rule does not authorize a condition it does not itself impose: ` +
    `evaluating one would disclose whether such facts exist, and its excluding feed would ` +
    `deliver them. Add the same condition to the rule. Near miss: `;
}

/**
 * True when `subsetSkeleton` is contained in `supersetSkeleton` and the
 * superset adds strictly more structure. Fact/edge indices are assigned by a
 * deterministic outward walk from the givens, so a target that appends a join
 * shares the rule's indices on the common prefix and the index-based equality
 * predicates line up. A target that inserts a join mid-traversal shifts the
 * indices and will not be detected — an acceptable limitation for a best-effort
 * diagnostic.
 */
function skeletonIsProperSubset(subsetSkeleton: Skeleton, supersetSkeleton: Skeleton): boolean {
  if (!isSubsetOf(subsetSkeleton.facts, supersetSkeleton.facts, factsEqual)) {
    return false;
  }
  if (!isSubsetOf(subsetSkeleton.edges, supersetSkeleton.edges, edgesEqual)) {
    return false;
  }
  if (!isSubsetOf(subsetSkeleton.notExistsConditions, supersetSkeleton.notExistsConditions, notExistsConditionsEqual)) {
    return false;
  }
  // The target must add at least one fact, edge, or condition; otherwise the
  // shapes are equal and would already have matched on the hot path.
  return supersetSkeleton.facts.length > subsetSkeleton.facts.length ||
    supersetSkeleton.edges.length > subsetSkeleton.edges.length ||
    supersetSkeleton.notExistsConditions.length > subsetSkeleton.notExistsConditions.length;
}

function isSubsetOf<T>(subset: T[], superset: T[], equals: (a: T, b: T) => boolean): boolean {
  return subset.every(item => superset.some(candidate => equals(candidate, item)));
}

function factsEqual(ruleFact: FactDescription, targetFact: FactDescription): boolean {
  if (ruleFact.factType !== targetFact.factType) {
    return false;
  }
  if (ruleFact.factIndex !== targetFact.factIndex) {
    return false;
  }
  return true;
}

function edgesEqual(ruleEdge: EdgeDescription, targetEdge: EdgeDescription): boolean {
  if (ruleEdge.edgeIndex !== targetEdge.edgeIndex) {
    return false;
  }
  if (ruleEdge.predecessorFactIndex !== targetEdge.predecessorFactIndex) {
    return false;
  }
  if (ruleEdge.successorFactIndex !== targetEdge.successorFactIndex) {
    return false;
  }
  if (ruleEdge.roleName !== targetEdge.roleName) {
    return false;
  }
  return true;
}

function notExistsConditionsEqual(ruleCondition: NotExistsConditionDescription, targetCondition: NotExistsConditionDescription): boolean {
  if (!compareSets(ruleCondition.edges, targetCondition.edges, edgesEqual)) {
    return false;
  }
  // Do not compare nested existential conditions.
  // These are not executed while generating feeds.
  return true;
}

function compareSets<T>(a: T[], b: T[], equals: (a: T, b: T) => boolean): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (const item of a) {
    if (!b.some(bItem => equals(item, bItem))) {
      return false;
    }
  }
  return true;
}
