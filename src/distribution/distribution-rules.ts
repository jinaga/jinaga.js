import { User } from "../model/user";
import { describeSpecification } from "../specification/description";
import { buildRuleFeeds } from "../specification/feed-builder";
import { SpecificationOf } from "../specification/model";
import { Specification } from "../specification/specification";
import { skeletonOfSpecification } from "../specification/skeleton";
import { SpecificationParser } from "../specification/specification-parser";
import { givenNameErrors } from "../specification/specification-validation";
import { refuseRule } from "./rule-refusal";

interface DistributionRule {
  specification: Specification;
  feeds: Specification[];
  user: Specification | null;
}

class ShareTarget<T, U> {
  constructor(
    private specification: Specification,
    private rules: DistributionRule[]
  ) { }

  with(user: SpecificationOf<T, User>): DistributionRules {
    return DistributionRules.combine(new DistributionRules(this.rules), this.specification, user.specification);
  }

  withEveryone(): DistributionRules {
    return DistributionRules.combine(new DistributionRules(this.rules), this.specification, null);
  }
}

export class DistributionRules {
  static empty: DistributionRules = new DistributionRules([]);

  constructor(
    public rules: DistributionRule[]
  ) { }

  with(rules: (r: DistributionRules) => DistributionRules): DistributionRules {
    return rules(this);
  }

  share<T, U>(specification: SpecificationOf<T, U>): ShareTarget<T, U> {
    return new ShareTarget<T, U>(specification.specification, this.rules);
  }

  saveToDescription(): string {
    let description = "distribution {\n";
    for (const rule of this.rules) {
      const specificationDescription = describeSpecification(rule.specification, 1).trimStart();
      const userDescription = rule.user ? describeSpecification(rule.user, 1).trimStart() : "everyone\n";
      description += `    share ${specificationDescription}    with ${userDescription}`;
    }
    description += "}\n";
    return description;
  }

  merge(distributionRules2: DistributionRules): DistributionRules {
    return new DistributionRules([
      ...this.rules,
      ...distributionRules2.rules
    ]);
  }

  public static combine(distributionRules: DistributionRules, specification: Specification, user: Specification | null) {
    // The loader's check of the rule, naming the clause it breaks
    // (jinaga-spec's `Rule.check`). It runs before the checks below, which are
    // this library's own, so that a rule jinaga-spec refuses is refused for
    // the reason jinaga-spec gives.
    refuseRule(specification, user);
    return new DistributionRules([
      ...distributionRules.rules,
      {
        specification,
        feeds: buildFeedsOfRule(specification),
        user: validatedUserSpecification(user)
      }
    ]);
  }

  static loadFromDescription(description: string): DistributionRules {
    const parser = new SpecificationParser(description);
    parser.skipWhitespace();
    let distributionRules = DistributionRules.empty;
    while (!parser.atEnd()) {
      if (parser.continues("distribution")) {
        distributionRules = distributionRules.merge(parser.parseDistributionRules());
      }
      else {
        parser.expectEnd();
      }
    }
    return distributionRules;
  }
}

/**
 * Build the feeds of a distribution rule, refusing a specification that cannot
 * produce them.
 *
 * A rule enters a set that lives as long as the process does, and the
 * near-miss diagnostic of `DistributionEngine` builds the skeleton of *every*
 * rule's feeds each time it denies a query. One rule that cannot be built
 * therefore fails distribution for queries that have nothing to do with it, so
 * the rule is rejected here, where the specification that carries the defect
 * can still be named.
 *
 * `refuseRule` has already run the loader's own check of the rule. What is
 * left here is this library's: a given named twice, which the engine binds by
 * name and could not tell apart, and a feed whose skeleton cannot be built.
 */
function buildFeedsOfRule(specification: Specification): Specification[] {
  throwIfGivenNamedTwice(specification, "The specification of a distribution rule");
  const feeds = buildRuleFeeds(specification);
  for (const feed of feeds) {
    try {
      skeletonOfSpecification(feed);
    }
    catch (error) {
      const message = error instanceof Error ? error.message : `${error}`;
      throw new Error(`A feed of a distribution rule could not be built. ${message}\n${describeSpecification(specification, 1)}`);
    }
  }
  return feeds;
}

function validatedUserSpecification(user: Specification | null): Specification | null {
  if (user) {
    throwIfGivenNamedTwice(user, "The user specification of a distribution rule");
    // `DistributionEngine.canDistributeTo` reads the principal out of this
    // projection, and throws while distributing if it is anything else. A rule
    // that projects a composite could never authorize anyone, so refuse it here
    // instead.
    if (user.projection.type !== "fact") {
      throw new Error(`The user specification of a distribution rule must project a single fact, not a ${user.projection.type}.\n${describeSpecification(user, 1)}`);
    }
  }
  return user;
}

export function describeDistributionRules(rules: (r: DistributionRules) => DistributionRules): string {
  const distributionRules = rules(new DistributionRules([]));
  return distributionRules.saveToDescription();
}
/**
 * Refuse a rule whose specification names a given twice. The parser refuses it
 * in rule text; this covers a specification built by hand and passed to
 * `combine`. The engine binds givens by name, so a second given of one name
 * would silently replace the first.
 */
function throwIfGivenNamedTwice(specification: Specification, description: string): void {
  const errors = givenNameErrors(specification);
  if (errors.length > 0) {
    throw new Error(`${description} is not valid. ${errors.join(" ")}\n${describeSpecification(specification, 1)}`);
  }
}
