import { AuthorizationRuleError } from './errors';
import { computeHash } from '../fact/hash';
import { getPredecessors } from '../memory/memory-store';
import { Device, User } from '../model/user';
import { describeSpecification } from '../specification/description';
import { FactConstructor, FactRepository, LabelOf, Model, Traversal, getPayload } from '../specification/model';
import { Condition, Label, Match, PathCondition, Specification, WellFormedSpecification, splitBeforeFirstSuccessor } from '../specification/specification';
import { DISTRIBUTION_USER_LABEL, labelsOfSpecification, pinProjectedFactToGiven, unusedLabel } from '../specification/specification-intersection';
import { SpecificationParser } from '../specification/specification-parser';
import { assertWellFormed } from '../specification/specification-validation';
import { FactEnvelope, FactRecord, FactReference, ReferencesByName, Storage, factReferenceEquals } from '../storage';
import { distinct, filterAsync, flatten, flattenAsync } from '../util/fn';
import { Trace } from '../util/trace';

class FactGraph {
    private loadedRecords: FactRecord[] = [];
    private pendingLoads = new Map<string, Promise<void>>();

    constructor(
        private factRecords: FactRecord[],
        private store: Storage
    ) { }

    async getField(reference: FactReference, name: string) {
        const record = await this.findFact(reference);
        if (record === null) {
            throw new AuthorizationRuleError(`The fact ${reference.type}:${reference.hash} is not defined.`);
        }
        return record.fields[name];
    }

    async executeSpecification(givenName: string, matches: Match[], fact: FactRecord): Promise<ReferencesByName[]> {
        const references: ReferencesByName = {
            [givenName]: {
                type: fact.type,
                hash: fact.hash
            }
        };
        return await this.executeMatches(references, matches);
    }

    private async executeMatches(references: ReferencesByName, matches: Match[]): Promise<ReferencesByName[]> {
        let tuples = [references];
        for (const match of matches) {
            tuples = await flattenAsync(tuples, tuple => this.executeMatch(tuple, match));
        }
        return tuples;
    }

    private async executeMatch(references: ReferencesByName, match: Match): Promise<ReferencesByName[]> {
        let results: ReferencesByName[] = [];
        if (match.conditions.length === 0) {
            throw new AuthorizationRuleError("A match must have at least one condition.");
        }
        const firstCondition = match.conditions[0];
        if (firstCondition.type === "path") {
            const result: FactReference[] = await this.executePathCondition(references, match.unknown, firstCondition);
            results = result.map(reference => ({
                ...references,
                [match.unknown.name]: {
                    type: reference.type,
                    hash: reference.hash
                }
            }));
        }
        else {
            throw new AuthorizationRuleError("The first condition must be a path condition.");
        }

        const remainingConditions = match.conditions.slice(1);
        for (const condition of remainingConditions) {
            results = await this.filterByCondition(references, match.unknown, results, condition);
        }
        return results;
    }

    private async executePathCondition(references: ReferencesByName, unknown: Label, pathCondition: PathCondition): Promise<FactReference[]> {
        if (!references.hasOwnProperty(pathCondition.labelRight)) {
            throw new AuthorizationRuleError(`The label ${pathCondition.labelRight} is not defined.`);
        }
        let predecessors = [references[pathCondition.labelRight]];
        for (const role of pathCondition.rolesRight) {
            predecessors = await this.executePredecessorStep(predecessors, role.name, role.predecessorType);
        }
        if (pathCondition.rolesLeft.length > 0) {
            throw new AuthorizationRuleError('Cannot execute successor steps on evidence.');
        }
        return predecessors;
    }

    private async executePredecessorStep(set: FactReference[], name: string, predecessorType: string): Promise<FactReference[]> {
        // Resolve every reference needed for this step with a single batched
        // store read, rather than one store.load() call per fact.
        await this.ensureLoaded(set);
        return flatten(set, reference => {
            const record = this.findFactSync(reference);
            if (record === null) {
                throw new AuthorizationRuleError(`The fact ${reference.type}:${reference.hash} is not defined.`);
            }
            const predecessors = getPredecessors(record, name);
            return predecessors.filter(predecessor => predecessor.type === predecessorType);
        });
    }

    private async filterByCondition(references: ReferencesByName, unknown: Label, results: ReferencesByName[], condition: Condition): Promise<ReferencesByName[]> {
        if (condition.type === "path") {
            const otherResults = await this.executePathCondition(references, unknown, condition);
            return results.filter(result => otherResults.some(factReferenceEquals(result[unknown.name])));
        }
        else if (condition.type === "existential") {
            const matchingReferences = await filterAsync(results, async result => {
                const matches = await this.executeMatches(result, condition.matches);
                return condition.exists ?
                    matches.length > 0 :
                    matches.length === 0;
            });
            return matchingReferences;
        }
        else {
            const _exhaustiveCheck: never = condition;
            throw new AuthorizationRuleError(`Unknown condition type: ${(_exhaustiveCheck as any).type}`);
        }
    }

    // A fact referenced by a multi-hop rule may live in an earlier flush batch
    // than the one currently being authorized (see GraphDeserializer's
    // flushThreshold). Such a fact is not in `factRecords`, but if it has
    // already been saved to the store, we can load it from there instead of
    // failing the whole authorization.
    private async findFact(reference: FactReference): Promise<FactRecord | null> {
        await this.ensureLoaded([reference]);
        return this.findFactSync(reference);
    }

    private findFactSync(reference: FactReference): FactRecord | null {
        return this.factRecords.find(factReferenceEquals(reference))
            ?? this.loadedRecords.find(factReferenceEquals(reference))
            ?? null;
    }

    // Resolves every reference not already known locally with as few
    // store.load() calls as possible: references still missing after
    // checking `factRecords` and the cache are fetched in a single batched
    // call, and concurrent requests for the same reference share one
    // in-flight load instead of issuing duplicate store reads.
    private async ensureLoaded(references: FactReference[]): Promise<void> {
        const missing = references.filter(r => !this.findFactSync(r));
        if (missing.length === 0) {
            return;
        }

        const pending = missing
            .map(r => this.pendingLoads.get(this.factKeyOf(r)))
            .filter((p): p is Promise<void> => p !== undefined);
        if (pending.length > 0) {
            await Promise.all(pending);
        }

        const toLoad = missing.filter(r => !this.findFactSync(r) && !this.pendingLoads.has(this.factKeyOf(r)));
        if (toLoad.length === 0) {
            return;
        }

        const loadPromise = (async () => {
            const envelopes = await this.store.load(toLoad);
            for (const envelope of envelopes) {
                if (!this.findFactSync(envelope.fact)) {
                    this.loadedRecords.push(envelope.fact);
                }
            }
        })();

        toLoad.forEach(r => this.pendingLoads.set(this.factKeyOf(r), loadPromise));
        try {
            await loadPromise;
        }
        finally {
            toLoad.forEach(r => this.pendingLoads.delete(this.factKeyOf(r)));
        }
    }

    private factKeyOf(reference: FactReference): string {
        return `${reference.type}:${reference.hash}`;
    }
}

function referenceOfLabel(tuple: ReferencesByName, label: string): FactReference {
    if (!tuple.hasOwnProperty(label)) {
        throw new AuthorizationRuleError(`The label ${label} is not defined.`);
    }
    return tuple[label];
}

/**
 * The type of the label the specification projects. A well-formed specification
 * declares every label it projects, as a given or as the unknown of one of its
 * matches.
 */
function typeOfLabel(specification: Specification, label: string): string {
    const given = specification.given.find(g => g.label.name === label);
    if (given !== undefined) {
        return given.label.type;
    }
    const match = specification.matches.find(m => m.unknown.name === label);
    if (match !== undefined) {
        return match.unknown.type;
    }
    throw new AuthorizationRuleError(`The label ${label} is not defined.`);
}

/**
 * The tail with one more given, in last position, to which the fact it projects
 * is pinned. Reading it with that given bound to a candidate asks whether the
 * rule names that one fact, rather than listing every fact it names. The
 * pinning is `pinProjectedFactToGiven`, which the distribution check uses to
 * ask the same question of a rule's user query.
 */
function pinTail(tail: Specification): Specification {
    const pinnedGivenName = unusedLabel(DISTRIBUTION_USER_LABEL, labelsOfSpecification(tail));
    const { matches, projectedType } = pinProjectedFactToGiven(tail, pinnedGivenName);
    return {
        given: [
            ...tail.given,
            { label: { name: pinnedGivenName, type: projectedType }, conditions: [] }
        ],
        matches,
        projection: tail.projection
    };
}

function startReferences(tuple: ReferencesByName, tail: Specification): FactReference[] {
    // Start the tail with one reference per given, in the order the tail declares them.
    return tail.given.map(given => referenceOfLabel(tuple, given.label.name));
}

interface AuthorizationRule {
    describe(type: string): string;
    getAuthorizedPopulation(candidateKeys: string[], envelope: FactEnvelope, graph: FactGraph, store: Storage): Promise<AuthorizationPopulation>;
}

export class AuthorizationRuleAny implements AuthorizationRule {
    describe(type: string) {
        return `    any ${type}\n`;
    }

    getAuthorizedPopulation(candidateKeys: string[], envelope: FactEnvelope, graph: FactGraph, store: Storage): Promise<AuthorizationPopulation> {
        return Promise.resolve({
            quantifier: 'everyone'
        });
    }
}

export class AuthorizationRuleNone implements AuthorizationRule {
    describe(type: string) {
        return `    no ${type}\n`;
    }

    getAuthorizedPopulation(candidateKeys: string[], envelope: FactEnvelope, graph: FactGraph, store: Storage): Promise<AuthorizationPopulation> {
        return Promise.resolve({
            quantifier: 'none'
        });
    }
}

export class AuthorizationRuleSpecification implements AuthorizationRule {
    private readonly specification: WellFormedSpecification;
    private readonly label: string;
    private readonly projectedType: string;
    private readonly head: Specification;
    private readonly tail: Specification | undefined;
    // Whether the head walks to the fact the rule projects, so that a key is
    // decided by comparing references rather than by asking the store.
    private readonly headBindsProjectedLabel: boolean;
    // The tail with one more given, to which the projected label is pinned.
    // Undefined where the head binds that label, and so has nothing to pin.
    private readonly pinnedTail: Specification | undefined;

    constructor(specification: Specification) {
        // A rule is stored once and run on every save of the type it governs.
        // Refuse a specification that could never run, at the point it is written.
        // Everything the evaluation relies on is checked here, once.
        this.specification = assertWellFormed(specification, "The specification of an authorization rule");
        if (specification.given.length !== 1) {
            throw new AuthorizationRuleError('The specification must be given a single fact.');
        }
        if (specification.projection.type !== 'fact') {
            throw new AuthorizationRuleError('The projection must be a singular label.');
        }
        this.label = specification.projection.label;

        // A key stands for one fact of the type the rule projects: a
        // `Jinaga.User` or a `Jinaga.Device` has `publicKey` as its only field
        // and no predecessors, so its hash is a function of the key.
        this.projectedType = typeOfLabel(this.specification, this.label);

        // A rule admits the holder of a public key, and only a `Jinaga.User` or
        // a `Jinaga.Device` carries one. A rule that projects any other type
        // names no key holder, so it could never admit anyone. Refuse it where
        // it is written, rather than at the first save it silently refuses.
        if (this.projectedType !== User.Type && this.projectedType !== Device.Type) {
            throw new AuthorizationRuleError(
                `The specification of an authorization rule projects '${this.label}', which is a ${this.projectedType}. ` +
                `An authorization rule names the holders of public keys, so it must project a ${User.Type} or a ${Device.Type}. ` +
                `A ${this.projectedType} carries no public key, so the rule could never admit anyone. ` +
                `Walk on from '${this.label}' to the ${User.Type} or ${Device.Type} the rule means to admit.`);
        }

        // The head is deterministic, and can be run on the graph.
        // The tail is non-deterministic, and must be run on the store.
        ({ head: this.head, tail: this.tail } = splitBeforeFirstSuccessor(this.specification));

        // The tail runs on the store, and a rule runs only while its fact is
        // being authorized, before that fact is saved. A tail given that fact
        // would read nothing and refuse every write. The split moves every
        // predecessor walk from the fact into the head where it soundly can, so
        // what remains is a successor walk from the fact, or a predecessor walk
        // beneath a negative existential condition. Refuse the rule where it is
        // written.
        const given = specification.given[0].label;
        if (this.tail !== undefined && this.tail.given.some(g => g.label.name === given.name)) {
            throw new AuthorizationRuleError(
                `The specification of an authorization rule for ${given.type} reads '${given.name}' from the store: ` +
                `it seeks successors of '${given.name}', or walks its predecessors inside a negative existential condition. ` +
                `'${given.name}' is the ${given.type} being authorized, which is not yet in the store when the rule runs, so the rule could never admit anyone. ` +
                `Reach what the rule needs by walking predecessors of '${given.name}' outside any negative existential condition.`);
        }

        // The head binds the projected label when the split leaves no tail, or
        // when the label is in scope at the pivot and so becomes a given of the
        // tail. Otherwise the tail binds it, and a candidate fact is pinned to
        // it. Pin after the split, so that the split reads the rule as written.
        this.headBindsProjectedLabel = this.tail === undefined ||
            this.tail.given.some(g => g.label.name === this.label);
        this.pinnedTail = this.headBindsProjectedLabel ? undefined :
            pinTail(this.tail!);
    }

    describe(type: string): string {
        const description = describeSpecification(this.specification, 1);
        return description;
    }

    async getAuthorizedPopulation(candidateKeys: string[], envelope: FactEnvelope, graph: FactGraph, store: Storage): Promise<AuthorizationPopulation> {
        if (candidateKeys.length === 0 && envelope.signatures.length === 0) {
            Trace.warn(`No candidate keys or signatures were given while attempting to authorize ${envelope.fact.type}.`);
            return {
                quantifier: 'none'
            };
        }

        // Only a few keys are ever in question: the caller's, and those that
        // signed the envelope. Ask the rule about each of them, rather than
        // asking it for every key holder it names and searching the answer.
        const availableKeys = candidateKeys
            .concat(envelope.signatures.map(s => s.publicKey))
            .filter(distinct);

        // The head is deterministic, so one run of it serves every key.
        const tuples = await graph.executeSpecification(this.head.given[0].label.name, this.head.matches, envelope.fact);

        // Every key the rule names, not only the first: `newPublicKeys` decides
        // which signatures are kept and whether the replicator signs for the
        // caller.
        const authorizedKeys: string[] = [];
        for (const key of availableKeys) {
            if (await this.namesKey(key, tuples, store)) {
                authorizedKeys.push(key);
            }
        }

        // If any are left, then those are the authorized keys.
        if (authorizedKeys.length > 0) {
            return {
                quantifier: 'some',
                authorizedKeys
            };
        }
        else {
            return {
                quantifier: 'none'
            };
        }
    }

    /**
     * Whether the rule names the one fact that stands for this public key: the
     * type the rule projects, with `publicKey` as its only field and no
     * predecessors. A `Jinaga.User` and a `Jinaga.Device` have exactly that
     * shape, so the key determines the hash, and whether the rule permits the
     * key is the question of whether it names that one known fact.
     *
     * A fact of either type that carries any other field or a predecessor has a
     * different hash, so it does not stand for the key it holds.
     */
    private async namesKey(key: string, tuples: ReferencesByName[], store: Storage): Promise<boolean> {
        const candidate: FactReference = {
            type: this.projectedType,
            hash: computeHash({ publicKey: key }, {})
        };
        if (this.headBindsProjectedLabel) {
            // The head already walked to the fact the rule projects, so the
            // references settle it. Read the tail, where there is one, only for
            // the conditions it carries, and only on a match.
            for (const tuple of tuples) {
                if (!factReferenceEquals(candidate)(referenceOfLabel(tuple, this.label))) {
                    continue;
                }
                if (this.tail === undefined) {
                    return true;
                }
                const rows = await store.read(startReferences(tuple, this.tail), this.tail);
                if (rows.length > 0) {
                    return true;
                }
            }
            return false;
        }

        // The tail binds the fact the rule projects, so ask the store whether
        // this one is among those it names, with the candidate pinned to that
        // label.
        for (const tuple of tuples) {
            const rows = await store.read(
                [...startReferences(tuple, this.tail!), candidate],
                this.pinnedTail!);
            if (rows.length > 0) {
                return true;
            }
        }
        return false;
    }
}

type UserSpecificationDefinition<T> =
    ((fact: LabelOf<T>, facts: FactRepository) => (Traversal<LabelOf<User>>)) |
    ((fact: LabelOf<T>, facts: FactRepository) => (Traversal<LabelOf<Device>>));

type UserPredecessorSelector<T> =
    ((fact: LabelOf<T>) => (LabelOf<User>)) |
    ((fact: LabelOf<T>) => (LabelOf<Device>));

type AuthorizationPopulationEveryone = {
    quantifier: "everyone";
};
type AuthorizationPopulationSome = {
    quantifier: "some";
    authorizedKeys: string[];
};
type AuthorizationPopulationNone = {
    quantifier: "none";
};
export type AuthorizationPopulation = AuthorizationPopulationEveryone | AuthorizationPopulationSome | AuthorizationPopulationNone;

export class AuthorizationRules {
    static empty: AuthorizationRules = new AuthorizationRules(undefined);

    private rulesByType: {[type: string]: AuthorizationRule[]} = {};

    constructor(
        private model: Model | undefined
    ) { }

    with(rules: (r: AuthorizationRules) => AuthorizationRules) {
        return rules(this);
    }

    no(type: string): AuthorizationRules;
    no<T>(factConstructor: FactConstructor<T>): AuthorizationRules;
    no<T>(typeOrFactConstructor: string | FactConstructor<T>): AuthorizationRules {
        const type = typeof(typeOrFactConstructor) === 'string' ?
            typeOrFactConstructor :
            typeOrFactConstructor.Type;
        return this.withRule(type, new AuthorizationRuleNone());
    }

    any(type: string): AuthorizationRules;
    any<T>(factConstructor: FactConstructor<T>): AuthorizationRules;
    any<T>(typeOrFactConstructor: string | FactConstructor<T>): AuthorizationRules {
        const type = typeof(typeOrFactConstructor) === 'string' ?
            typeOrFactConstructor :
            typeOrFactConstructor.Type;
        return this.withRule(type, new AuthorizationRuleAny());
    }

    type<T>(factConstructor: FactConstructor<T>, definition: UserSpecificationDefinition<T>): AuthorizationRules;
    type<T>(factConstructor: FactConstructor<T>, predecessorSelector: UserPredecessorSelector<T>): AuthorizationRules;
    type<T>(factConstructor: FactConstructor<T>, definitionOrPredecessorSelector: UserSpecificationDefinition<T> | UserPredecessorSelector<T>): AuthorizationRules {
        if (definitionOrPredecessorSelector.length === 2) {
            return this.typeFromDefinition(factConstructor, <UserSpecificationDefinition<T>>definitionOrPredecessorSelector);
        }
        else {
            return this.typeFromPredecessorSelector(factConstructor, <UserPredecessorSelector<T>>definitionOrPredecessorSelector);
        }
    }

    private typeFromDefinition<T>(factConstructor: FactConstructor<T>, definition: UserSpecificationDefinition<T>): AuthorizationRules {
        const type = factConstructor.Type;
        if (this.model === undefined) {
            throw new AuthorizationRuleError('The model must be given to define a rule using a specification.');
        }
        const specification = this.model.given(factConstructor).match<unknown>(definition);
        return this.withRule(type, new AuthorizationRuleSpecification(specification.specification));
    }

    private typeFromPredecessorSelector<T>(factConstructor: FactConstructor<T>, predecessorSelector: UserPredecessorSelector<T>): AuthorizationRules {
        const type = factConstructor.Type;
        if (this.model === undefined) {
            throw new AuthorizationRuleError('The model must be given to define a rule using a specification.');
        }
        const specification = this.model.given(factConstructor).match<unknown>((fact, facts) => {
            const label = predecessorSelector(fact);
            const payload = getPayload(label);
            if (payload instanceof Traversal) {
                const traversal = payload as Traversal<LabelOf<User> | LabelOf<Device>>;
                const projection = traversal.projection;
                if (projection.type !== 'fact') {
                    throw new AuthorizationRuleError('Authorization rules must select facts.');
                }
                const label = projection.label;
                const match = traversal.matches.find(m => m.unknown.name === label);
                if (match === undefined) {
                    throw new AuthorizationRuleError(`The traversal must match the label ${label}.`);
                }
                if (match.unknown.type !== User.Type && match.unknown.type !== Device.Type) {
                    throw new AuthorizationRuleError(`The traversal must match a user or device.`);
                }
                return traversal;
            }
            if (payload.type !== 'fact') {
                throw new AuthorizationRuleError('Authorization rules must select facts.');
            }
            if (payload.factType === User.Type) {
                const userTraversal = facts.ofType(User)
                    .join(user => user, label);
                return userTraversal;
            }
            else if (payload.factType === Device.Type) {
                const deviceTraversal = facts.ofType(Device)
                    .join(device => device, label);
                return deviceTraversal;
            }
            else {
                throw new AuthorizationRuleError(`Authorization rules must select users or devices.`);
            }
        });
        return this.withRule(type, new AuthorizationRuleSpecification(specification.specification));
    }

    merge(authorizationRules2: AuthorizationRules): AuthorizationRules {
        let result = new AuthorizationRules(this.model);
        for (const type in this.rulesByType) {
            const rules1 = this.rulesByType[type];
            const rules2 = authorizationRules2.rulesByType[type];
            if (rules2) {
                const rules = [...rules1, ...rules2];
                for (const rule of rules) {
                    result = result.withRule(type, rule);
                }
            }
            else {
                for (const rule of rules1) {
                    result = result.withRule(type, rule);
                }
            }
        }
        for (const type in authorizationRules2.rulesByType) {
            if (!this.rulesByType[type]) {
                const rules2 = authorizationRules2.rulesByType[type];
                for (const rule of rules2) {
                    result = result.withRule(type, rule);
                }
            }
        }
        return result
    }

    public static combine(rules: AuthorizationRules, type: string, rule: AuthorizationRule): AuthorizationRules {
        return rules.withRule(type, rule);
    }

    private withRule(type: string, rule: AuthorizationRule) {
        const oldRules = this.rulesByType[type] || [];
        const newRules = [...oldRules, rule];
        const newRulesByType = { ...this.rulesByType, [type]: newRules };
        const result = new AuthorizationRules(this.model);
        result.rulesByType = newRulesByType;
        return result;
    }

    hasRule(type: string) {
        return !!this.rulesByType[type];
    }

    async getAuthorizedPopulationForEnvelope(candidateKeys: string[], envelope: FactEnvelope, factEnvelopes: FactEnvelope[], store: Storage): Promise<AuthorizationPopulation> {
        const rules = this.rulesByType[envelope.fact.type];
        if (!rules) {
            return {
                quantifier: 'none'
            };
        }

        const graph = new FactGraph(factEnvelopes.map(e => e.fact), store);
        let authorizedKeys: string[] = [];
        for (const rule of rules) {
            const population = await rule.getAuthorizedPopulation(candidateKeys, envelope, graph, store);
            if (population.quantifier === 'everyone') {
                return population;
            }
            else if (population.quantifier === 'some') {
                authorizedKeys = [...authorizedKeys, ...population.authorizedKeys]
                    .filter(distinct);
            }
        }
        if (authorizedKeys.length > 0) {
            return {
                quantifier: 'some',
                authorizedKeys
            };
        }
        return {
            quantifier: 'none'
        }
    }

    saveToDescription(): string {
        let description = 'authorization {\n';
        for (const type in this.rulesByType) {
            const rules = this.rulesByType[type];
            for (const rule of rules) {
                const ruleDescription = rule.describe(type);
                description += ruleDescription;
            }
        }
        description += '}\n';
        return description;
    }

    static loadFromDescription(description: string): AuthorizationRules {
        const parser = new SpecificationParser(description);
        parser.skipWhitespace();
        let authorizationRules = AuthorizationRules.empty;
        while (!parser.atEnd()) {
            if (parser.continues("authorization")) {
                authorizationRules = authorizationRules.merge(parser.parseAuthorizationRules());
            }
            else {
                parser.expectEnd();
            }
        }
        return authorizationRules;
    }
}

export function describeAuthorizationRules(model: Model, authorization: (a: AuthorizationRules) => AuthorizationRules) {
    const rules = authorization(new AuthorizationRules(model));
    return rules.saveToDescription();
}