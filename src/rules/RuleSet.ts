import { AuthorizationRules } from "../authorization/authorizationRules";
import { ContentDeclarations } from "../content/contentDeclarations";
import { DistributionRules } from "../distribution/distribution-rules";
import { PurgeConditions } from "../purge/purgeConditions";
import { SpecificationParser } from "../specification/specification-parser";

export class RuleSet {
    static empty: RuleSet = new RuleSet(
        AuthorizationRules.empty,
        DistributionRules.empty,
        PurgeConditions.empty,
        ContentDeclarations.empty
    );

    constructor(
        public authorizationRules: AuthorizationRules,
        public distributionRules: DistributionRules,
        public purgeConditions: PurgeConditions,
        public contentDeclarations: ContentDeclarations = ContentDeclarations.empty
    ) {}

    public static loadFromDescription(description: string): RuleSet {
        const parser = new SpecificationParser(description);
        parser.skipWhitespace();
        let authorizationRules: AuthorizationRules = AuthorizationRules.empty;
        let distributionRules: DistributionRules = DistributionRules.empty;
        let purgeConditions: PurgeConditions = PurgeConditions.empty;
        let contentDeclarations: ContentDeclarations = ContentDeclarations.empty;
        while (!parser.atEnd()) {
            if (parser.continues("authorization")) {
                authorizationRules = authorizationRules.with(a => parser.parseAuthorizationRules());
            }
            else if (parser.continues("distribution")) {
                distributionRules = distributionRules.with(d => parser.parseDistributionRules());
            }
            else if (parser.continues("purge")) {
                purgeConditions = purgeConditions.with(p => parser.parsePurgeConditions());
            }
            else if (parser.continues("content")) {
                contentDeclarations = contentDeclarations.merge(parser.parseContentDeclarations());
            }
            else {
                // Throws an error.
                parser.expectEnd();
            }
        }
        return new RuleSet(authorizationRules, distributionRules, purgeConditions, contentDeclarations);
    }

    merge(ruleSet2: RuleSet): RuleSet {
        return new RuleSet(
            this.authorizationRules.merge(ruleSet2.authorizationRules),
            this.distributionRules.merge(ruleSet2.distributionRules),
            this.purgeConditions.merge(ruleSet2.purgeConditions),
            this.contentDeclarations.merge(ruleSet2.contentDeclarations)
        );
    }
}
