import { AuthorizationRuleAny, AuthorizationRuleNone, AuthorizationRules, AuthorizationRuleSpecification } from "../authorization/authorizationRules";
import { ContentDeclaration, ContentDeclarations, ContentTypeDeclaration, MediaTypeDeclaration } from "../content/contentDeclarations";
import { DistributionRules } from "../distribution/distribution-rules";
import { computeHash } from "../fact/hash";
import { PurgeConditions } from "../purge/purgeConditions";
import { PredecessorCollection } from "../storage";
import { Declaration, DeclaredFact } from "./declaration";
import { Invalid } from "./invalid";
import { Condition, ExistentialCondition, SpecificationGiven, Label, Match, NamedComponentProjection, PathCondition, Projection, Role, Specification } from "./specification";
import { matchStructureError } from "./specification-validation";
import { detectDisconnectedSpecification } from "./UnionFind";
import { detectMisplacedGrants } from "./grant-refusal";

// `Invalid` moved to its own module so that `DisconnectedSpecificationError`
// can extend it without a cycle through this one. Re-exported here, because
// this is the path callers import it from.
export { Invalid };

type FieldValue = string | number | boolean;

export class SpecificationParser {
    private offset: number = 0;

    constructor(
        private readonly input: string
    ) { }

    skipWhitespace() {
        const whitespace = /\s/;
        while (whitespace.test(this.input[this.offset])) {
            this.offset++;
        }
    }

    atEnd() {
        return this.offset >= this.input.length;
    }

    expectEnd() {
        if (this.offset < this.input.length) {
            throw new Invalid(`Expected end of input but found '${this.previewText()}'`);
        }
    }

    private previewText() {
        return this.input.substring(this.offset, this.offset + 100);
    }

    continues(symbol: string) {
        return this.input.substring(this.offset, this.offset + symbol.length) === symbol;
    }

    consume(symbol: string) {
        if (this.continues(symbol)) {
            this.offset += symbol.length;
            this.skipWhitespace();
            return true;
        }
        return false;
    }

    expect(symbol: string) {
        if (!this.consume(symbol)) {
            throw new Invalid(`Expected '${symbol}' but found '${this.previewText()}'`);
        }
    }

    match(expression: RegExp): string | null {
        const match = expression.exec(this.input.substring(this.offset));
        if (match) {
            this.offset += match[0].length;
            this.skipWhitespace();
            return match[0];
        }
        else {
            return null;
        }
    }

    parseIdentifier(): string {
        const result = this.match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
        if (result !== null) {
            return result;
        }
        throw new Invalid("Expected identifier but found '" + this.previewText() + "'");
    }

    parseType(): string {
        const type = /^[a-zA-Z_][a-zA-Z0-9_.]*/;
        const result = this.match(type);
        if (result !== null) {
            return result;
        }
        throw new Invalid("Expected type but found '" + this.previewText() + "'");
    }

    // `continues`, `consume` and `expect` compare a raw prefix, so `consume("field")`
    // also matches the start of `fieldmediaType`. These three require the keyword to end
    // where it is written, so a malformed line is refused rather than read as a shorter
    // keyword followed by a value.
    private continuesKeyword(keyword: string): boolean {
        if (!this.continues(keyword)) {
            return false;
        }
        const next = this.input[this.offset + keyword.length];
        return next === undefined || !/[a-zA-Z0-9_]/.test(next);
    }

    private consumeKeyword(keyword: string): boolean {
        if (this.continuesKeyword(keyword)) {
            this.offset += keyword.length;
            this.skipWhitespace();
            return true;
        }
        return false;
    }

    private expectKeyword(keyword: string) {
        if (!this.consumeKeyword(keyword)) {
            throw new Invalid(`Expected '${keyword}' but found '${this.previewText()}'`);
        }
    }

    private parseInteger(): number {
        const result = this.match(/^[+-]?\d+/);
        if (result !== null) {
            return parseInt(result, 10);
        }
        throw new Invalid("Expected integer but found '" + this.previewText() + "'");
    }

    private parseQuotedString(): string {
        const result = this.match(/^"(?:[^"\\]|\\.)*"/);
        if (result !== null) {
            return JSON.parse(result) as string;
        }
        throw new Invalid("Expected quoted string but found '" + this.previewText() + "'");
    }

    parseLabel(): Label {
        const name = this.parseIdentifier();
        this.expect(":");
        const type = this.parseType();
        return { name, type };
    }

    parseRole(): Role {
        const name = this.parseIdentifier();
        this.expect(":");
        const predecessorType = this.parseType();
        return { name, predecessorType };
    }

    parseGiven(): SpecificationGiven[] {
        this.expect("(");
        if (this.continues(")")) {
            throw new Invalid("The specification must contain at least one given label");
        }
        const givens = [];
        let labels: Label[] = [];
        const firstGiven = this.parseGivenLabel(labels);
        givens.push(firstGiven);
        labels.push(firstGiven.label);
        while (this.consume(",")) {
            const given = this.parseGivenLabel(labels);
            // A given is named once (jinaga-spec's `givensNamedOnce`, see
            // `givenNameErrors`), as a match's unknown is.
            if (labels.some(label => label.name === given.label.name)) {
                throw new Invalid(`The name '${given.label.name}' has already been used`);
            }
            givens.push(given);
            labels.push(given.label);
        }
        this.expect(")");
        return givens;
    }

    parseGivenLabel(labels: Label[]): SpecificationGiven {
        const label = this.parseLabel();
        const conditions: ExistentialCondition[] = [];

        // Check if there are conditions on this given
        if (this.consume("[")) {
            if (this.continues("]")) {
                throw new Invalid(`The given '${label.name}' has no conditions`);
            }
            while (!this.consume("]")) {
                const condition = this.parseGivenCondition(label, labels);
                conditions.push(condition);
            }
        }

        return {
            label,
            conditions
        };
    }

    parseGivenCondition(given: Label, labels: Label[]): ExistentialCondition {
        let exists = true;
        if (this.consume("!")) {
            exists = false;
        }
        this.expect("E");
        return this.parseExistentialCondition([...labels, given], given, exists);
    }

    parseRoles(): Role[] {
        const roles: Role[] = [];
        while (this.consume("->")) {
            roles.push(this.parseRole());
        }
        return roles;
    }

    /**
     * Read an identifier that names a label, and require that the label be in
     * scope. A projection reaches a fact only through a label the specification
     * declares, so a projection that names an undefined label cannot run: the
     * defect reaches the reader as `The label ... is not defined` from
     * `SpecificationRunner`, long after the text was written. Report it here, in
     * the same words `parsePathCondition` uses for a joined label.
     *
     * @param labels The labels in scope where the identifier appears.
     * @returns The name of the label.
     */
    private parseDefinedLabel(labels: Label[]): string {
        const name = this.parseIdentifier();
        if (!labels.some(label => label.name === name)) {
            throw new Invalid(`The label '${name}' has not been defined`);
        }
        return name;
    }

    parsePathCondition(unknown: Label, labels: Label[]): PathCondition {
        const labelLeft = this.parseIdentifier();
        if (labelLeft !== unknown.name) {
            throw new Invalid(`The unknown '${unknown.name}' must appear on the left side of the path`);
        }
        const rolesLeft = this.parseRoles();
        this.expect("=");
        const labelRight = this.parseIdentifier();
        if (!labels.some(label => label.name === labelRight)) {
            throw new Invalid(`The label '${labelRight}' has not been defined`);
        }
        const rolesRight = this.parseRoles();
        return {
            type: "path",
            rolesLeft,
            labelRight,
            rolesRight
        };
    }

    private parseExistentialCondition(labels: Label[], unknown: Label, exists: boolean): ExistentialCondition {
        const { matches } = this.parseMatches([...labels, unknown]);

        // No clause of well-formedness anchors the condition's matches to
        // this unknown. A specification whose feeds would be a product is
        // refused by `detectDisconnectedSpecification`, which
        // `parseSpecification` runs and which ports the proved
        // `isConnectedDeep`: it refuses a condition that names only a given
        // this match does not join, for `E` and `!E` alike, and accepts one
        // that names a given this match does join. The scope checks made
        // while reading, labels defined and names fresh, still apply.
        const result = {
            type: "existential" as const,
            exists,
            matches
        };
        return result;
    }

    parseCondition(unknown: Label, labels: Label[]): Condition {
        if (this.consume("!")) {
            this.expect("E");
            return this.parseExistentialCondition(labels, unknown, false);
        }
        else if (this.consume("E")) {
            return this.parseExistentialCondition(labels, unknown, true);
        }
        else {
            return this.parsePathCondition(unknown, labels);
        }
    }

    parseMatch(labels: Label[]): Match {
        const unknown = this.parseLabel();
        if (labels.some(label => label.name === unknown.name)) {
            throw new Invalid(`The name '${unknown.name}' has already been used`);
        }
        this.expect("[");
        if (this.continues("]")) {
            throw new Invalid(`The match for '${unknown.name}' has no conditions`);
        }
        const conditions: Condition[] = [];
        while (!this.consume("]")) {
            conditions.push(this.parseCondition(unknown, labels));
        }
        const match = { unknown, conditions };
        const error = matchStructureError(match);
        if (error) {
            throw new Invalid(error);
        }
        return match;
    }

    parseMatches(labels: Label[]): { matches: Match[], labels: Label[] } {
        const matches: Match[] = [];
        this.expect("{");
        while (!this.consume("}")) {
            const match = this.parseMatch(labels);
            labels = [ ...labels, match.unknown ];
            matches.push(match);
        }
        return { matches, labels };
    }

    parseComponent(labels: Label[]): NamedComponentProjection {
        const name = this.parseIdentifier();
        this.expect("=");
        if (this.continues("{")) {
            const { matches, labels: allLabels } = this.parseMatches(labels);
            const projection = this.parseProjection(allLabels);
            return { type: "specification", name, matches, projection: projection };
        }
        else if (this.consume("#")) {
            const label = this.parseDefinedLabel(labels);
            return { type: "hash", name, label };
        }
        else if (this.consume("@")) {
            const label = this.parseDefinedLabel(labels);
            return { type: "time", name, label };
        }
        else {
            const label = this.parseDefinedLabel(labels);
            if (this.consume(".")) {
                const field = this.parseIdentifier();
                return { type: "field", name, label, field };
            }
            else {
                return { type: "fact", name, label };
            }
        }
    }

    parseProjection(labels: Label[]): Projection {
        if (!this.consume("=>")) {
            return {
                type: "composite",
                components: []
            };
        }
        if (this.continues("{")) {
            this.consume("{");
            const components: NamedComponentProjection[] = [];
            while (!this.consume("}")) {
                const component = this.parseComponent(labels);
                components.push(component);
            }
            return {
                type: "composite",
                components
            };
        }
        else if (this.consume("#")) {
            const label = this.parseDefinedLabel(labels);
            return {
                type: "hash",
                label
            };
        }
        else if (this.consume("@")) {
            const label = this.parseDefinedLabel(labels);
            return {
                type: "time",
                label
            };
        }
        else {
            const label = this.parseDefinedLabel(labels);
            if (this.consume(".")) {
                const field = this.parseIdentifier();
                return {
                    type: "field",
                    label,
                    field
                };
            }
            else {
                return {
                    type: "fact",
                    label
                };
            }
        }
    }

    private parseValue(knownFacts: Declaration): FieldValue | DeclaredFact | DeclaredFact[] {
        const jsonValue = /^true|^false|^null|^"(?:[^"\\]|\\.)*"|^[+-]?\d+(\.\d+)?/;
        const value = this.match(jsonValue);
        if (value) {
            // The string matches a JSON literal value, so this is a field.
            return JSON.parse(value) as FieldValue;
        }
        else if (this.continues("[")) {
            // This is an array of facts.
            const facts: DeclaredFact[] = [];
            this.consume("[");
            if (!this.continues("]")) {
                facts.push(this.parseFactReference(knownFacts));
                while (this.consume(",")) {
                    facts.push(this.parseFactReference(knownFacts));
                }
            }
            this.expect("]");
            return facts;
        }
        else {
            // The string does not match a JSON literal value, so this is a fact reference.
            return this.parseFactReference(knownFacts);
        }
    }

    private parseFactReference(knownFacts: Declaration): DeclaredFact {
        const reference = this.parseIdentifier();
        const fact = knownFacts.find(fact => fact.name === reference);
        if (!fact) {
            throw new Invalid(`The fact '${reference}' has not been defined`);
        }
        return fact.declared;
    }

    private parseField(fields: {}, predecessors: PredecessorCollection, knownFacts: Declaration) : {
        fields: {},
        predecessors: PredecessorCollection
    } {
        const name = this.parseIdentifier();
        if (!this.continues(":")) {
            // This is an auto-named element, which must be a predecessor
            const fact = knownFacts.find(fact => fact.name === name);
            if (!fact) {
                throw new Invalid(`The fact '${name}' has not been defined`);
            }
            return {
                fields,
                predecessors: {
                    ...predecessors,
                    [name]: fact.declared.reference
                }
            }
        }
        else {
            // This is a named element, which could be a field or a predecessor
            this.consume(":");
            const value = this.parseValue(knownFacts);
            if (typeof value === "object") {
                if (Array.isArray(value)) {
                    // The value is an array of predecessors
                    return {
                        fields,
                        predecessors: {
                            ...predecessors,
                            [name]: value.map(predecessor => predecessor.reference)
                        }
                    };
                }
                else {
                    // The value is a single predecessor
                    return {
                        fields,
                        predecessors: {
                            ...predecessors,
                            [name]: value.reference
                        }
                    };
                }
            }
            else {
                // The value is a field
                return {
                    fields: {
                        ...fields,
                        [name]: value
                    },
                    predecessors
                };
            }
        }
    }

    private parseFact(type: string, knownFacts: Declaration): DeclaredFact {
        if (this.consume("{")) {
            let fields: {} = {};
            let predecessors: PredecessorCollection = {};
            if (!this.continues("}")) {
                ({fields, predecessors} = this.parseField(fields, predecessors, knownFacts));
                while (this.consume(",")) {
                    ({fields, predecessors} = this.parseField(fields, predecessors, knownFacts));
                }
            }
            this.expect("}");
            const hash = computeHash(fields, predecessors);
            return {
                fact: {
                    type,
                    hash,
                    fields,
                    predecessors
                },
                reference: {
                    type,
                    hash,
                }
            };
        }
        else if (this.consume("#")) {
            const hash = this.match(/[A-Za-z0-9+/]+={0,2}/);
            if (!hash) {
                throw new Invalid("The hash must be a base64-encoded string");
            }
            return {
                fact: null,
                reference: {
                    type,
                    hash,
                }
            };
        }
        else {
            const reference = this.parseIdentifier();
            const fact = knownFacts.find(fact => fact.name === reference);
            if (!fact) {
                throw new Invalid(`The fact '${reference}' has not been defined`);
            }
            const knownFact = fact.declared;
            if (knownFact.reference.type !== type) {
                throw new Invalid(`Cannot assign a '${knownFact.reference.type}' to a '${type}'`);
            }
            return knownFact;
        }
    }

    /**
     * Parse a specification that is read: a query, or a specification an
     * application watches or subscribes to.
     */
    parseSpecification(): Specification {
        const specification = this.parseConnectedSpecification();
        // A read is cut into feeds, so a grant written where its feeds cannot
        // carry it would send facts to readers it does not admit. Refuse it
        // here, where the text enters, so the author hears of it in a unit
        // test rather than from a replicator. The specifications inside rules
        // are parsed without this check: a distribution rule's share
        // specification is checked when the rule is combined, and a user
        // query, an authorization rule or a purge condition is never cut into
        // feeds.
        detectMisplacedGrants(specification);
        return specification;
    }

    private parseConnectedSpecification(): Specification {
        const given = this.parseGiven();
        const { matches, labels } = this.parseMatches(given.map(g => g.label));
        const projection = this.parseProjection(labels);
        const specification = { given, matches, projection };
        // A specification whose labels fall into more than one connected
        // component has no meaning: a store handed one builds the product of
        // its components. Refuse it here, where the text enters, rather than
        // leaving each store to invent an answer. Every caller of the parser
        // is covered: client queries, and the specifications in authorization
        // rules, distribution rules and purge conditions.
        detectDisconnectedSpecification(specification);
        return specification;
    }

    parseDeclaration(knownFacts: Declaration): Declaration {
        let result: Declaration = knownFacts;
        while (this.consume("let")) {
            const name = this.parseIdentifier();
            if (result.some(r => r.name === name)) {
                throw new Invalid(`The name '${name}' has already been used`);
            }
            this.expect(":");
            const type = this.parseType();
            this.expect("=");
            const value = this.parseFact(type, result);
            result = [ ...result, { name, declared: value } ];
        }
        return result;
    }

    parseAuthorizationRules(): AuthorizationRules {
        let authorizationRules = new AuthorizationRules(undefined);

        this.expect("authorization");
        this.expect("{");
        while (!this.consume("}")) {
            if (this.consume("any")) {
                const type = this.parseType();
                authorizationRules = AuthorizationRules.combine(authorizationRules, type, new AuthorizationRuleAny());
            }
            else if (this.consume("no")) {
                const type = this.parseType();
                authorizationRules = AuthorizationRules.combine(authorizationRules, type, new AuthorizationRuleNone());
            }
            else {
                const specification = this.parseConnectedSpecification();
                if (specification.given.length !== 1) {
                    throw new Invalid("A specification in an authorization rule must have exactly one given label");
                }
                const type = specification.given[0].label.type;
                authorizationRules = AuthorizationRules.combine(authorizationRules, type, new AuthorizationRuleSpecification(specification));
            }
        }

        return authorizationRules;
    }

    parseDistributionRules(): DistributionRules {
        let distributionRules = new DistributionRules([]);

        this.expect("distribution");
        this.expect("{");
        while (!this.consume("}")) {
            this.expect("share");
            const specification = this.parseConnectedSpecification();
            this.expect("with");
            let user: Specification | null = null;
            if (!this.consume("everyone")) {
                user = this.parseConnectedSpecification();
            }
            distributionRules = DistributionRules.combine(distributionRules, specification, user);
        }

        return distributionRules;
    }

    parsePurgeConditions(): PurgeConditions {
        let purgeConditions = new PurgeConditions([]);

        this.expect("purge");
        this.expect("{");
        while (!this.consume("}")) {
            const specification = this.parseConnectedSpecification();
            purgeConditions = new PurgeConditions([
                ...purgeConditions.specifications,
                specification
            ]);
        }

        return purgeConditions
    }

    parseContentDeclarations(): ContentDeclarations {
        const declarations: ContentTypeDeclaration[] = [];

        this.expectKeyword("content");
        this.expect("{");
        while (!this.consume("}")) {
            const type = this.parseType();
            this.expect("{");
            this.expectKeyword("hash");
            const hashField = this.parseIdentifier();
            this.expectKeyword("maxBytes");
            const maxBytes = this.parseInteger();
            const mediaType = this.parseMediaTypeClause(type);
            this.expect("}");
            declarations.push({
                type,
                declaration: new ContentDeclaration(hashField, maxBytes, mediaType)
            });
        }

        return new ContentDeclarations(declarations);
    }

    /**
     * The optional `mediaType` clause that closes a content block, in the
     * three forms that state a media type: a constant, a field, or a field
     * limited to a list.
     */
    private parseMediaTypeClause(type: string): MediaTypeDeclaration | undefined {
        if (this.continuesKeyword("mediaTypes")) {
            throw new Invalid(`The content declaration for '${type}' has a 'mediaTypes' line, which no longer exists. State the media type with a 'mediaType' clause instead: 'mediaType "<type>/<subtype>"', 'mediaType field <field>', or 'mediaType field <field> in "<type>/<subtype>", ...'`);
        }
        if (!this.consumeKeyword("mediaType")) {
            return undefined;
        }
        if (!this.consumeKeyword("field")) {
            return { constant: this.parseQuotedString() };
        }
        const field = this.parseIdentifier();
        if (!this.consumeKeyword("in")) {
            return { field };
        }
        // An empty list is syntactically allowed so that ContentDeclarations is
        // the one place that refuses it, with an error that names the type.
        const allowed: string[] = [];
        if (this.continues("\"")) {
            allowed.push(this.parseQuotedString());
            while (this.consume(",")) {
                allowed.push(this.parseQuotedString());
            }
        }
        return { field, allowed };
    }
}
