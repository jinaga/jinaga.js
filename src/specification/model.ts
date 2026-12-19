import { ContentDeclaration, ContentDeclarations, ContentTypeDeclaration, MediaTypeDeclaration } from "../content/contentDeclarations";
import { hashSymbol } from "../fact/hydrate";
import { describeSpecification } from "./description";
import { CompositeProjection, Condition, ExistentialCondition, FactProjection, FieldProjection, HashProjection, Match, NamedComponentProjection, PathCondition, Projection, Role, Specification } from "./specification";

type RoleMap = { [role: string]: string };

type PredecessorOf<T, R extends keyof T> =
    R extends any ?
        T[R] extends string ? never :
        T[R] extends number ? never :
        T[R] extends Date ? never :
        T[R] extends Date | string ? never :
        T[R] extends boolean ? never :
        R :
    never;

/**
 * The required string-valued fields of T. A content-bearing fact names the
 * object it carries, so the field that holds the content hash is one of these
 * rather than an optional field.
 */
type StringFieldOf<T, R extends keyof T> =
    R extends any ?
        T[R] extends string ? R & string :
        never :
    never;

/**
 * The string-valued fields of T, the optional ones included. The media type of
 * an object may be absent from the fact, so the field that carries it is one
 * of these.
 */
type OptionalStringFieldOf<T, R extends keyof T> =
    R extends any ?
        T[R] extends string | undefined ? R & string :
        never :
    never;

/**
 * What a fact type declares about the binary object its content hash names, as
 * given to {@link FactOptions.content}. The field that holds the hash is the
 * method's first argument; these are the rest of the declaration.
 */
export interface ContentOptions<T> {
    /** The largest object this fact type admits, in bytes. At least 1. */
    maxBytes: number;
    /**
     * How the object's media type is determined. Leave it off to declare that
     * the media type is unconstrained, so that objects of this type are served
     * as `application/octet-stream`.
     */
    mediaType?: MediaTypeOptions<T>;
}

/**
 * The media type of a content-bearing fact type, as given to
 * {@link ContentOptions.mediaType}: a constant that every object of the type
 * has, or a field of the fact, optionally limited to a list.
 *
 * The two arms are mutually exclusive, mirroring
 * {@link MediaTypeDeclaration}, so a caller cannot name a constant and a field
 * in one literal and have the constant silently win.
 */
export type MediaTypeOptions<T> =
    { constant: string, field?: never, allowed?: never } |
    { field: OptionalStringFieldOf<T, keyof T>, allowed?: readonly string[], constant?: never };

function mediaTypeDeclarationOf<T>(options: MediaTypeOptions<T> | undefined): MediaTypeDeclaration | undefined {
    if (options === undefined) {
        return undefined;
    }
    if (options.constant !== undefined) {
        return { constant: options.constant };
    }
    return options.allowed === undefined ?
        { field: options.field } :
        { field: options.field, allowed: [ ...options.allowed ] };
}

class FactOptions<T, TRoles extends keyof T> {
    constructor(
        public factTypeByRole: RoleMap,
        public readonly factType: string,
        public readonly contentTypeDeclarations: ContentTypeDeclaration[] = []
    ) { }

    predecessor<U extends TRoles>(role: U, predecessorConstructor: PredecessorConstructor<T[U]>): FactOptions<T, Exclude<TRoles, U>> {
        return new FactOptions<T, Exclude<TRoles, U>>({
            ...this.factTypeByRole,
            [role]: predecessorConstructor.Type
        }, this.factType, this.contentTypeDeclarations);
    }

    /**
     * Declare that this fact type carries a binary object, named by the hash in
     * the given field.
     *
     * This leaves the roles still to declare unchanged, so it can appear
     * anywhere in the chain.
     */
    content<U extends StringFieldOf<T, keyof T>>(field: U, options: ContentOptions<T>): FactOptions<T, TRoles> {
        const declaration = new ContentDeclaration(
            field,
            options.maxBytes,
            mediaTypeDeclarationOf(options.mediaType)
        );
        // ContentDeclarations states every rule that makes a declaration valid,
        // including that one type declares content at most once. The builder
        // reaches those rules through its constructor rather than repeating
        // them, so each check exists once.
        const declarations = new ContentDeclarations([
            ...this.contentTypeDeclarations,
            { type: this.factType, declaration }
        ]).declarations;
        return new FactOptions<T, TRoles>(this.factTypeByRole, this.factType, declarations);
    }
}

type FactTypeMap = { [factType: string]: RoleMap };

type ExtractFactConstructors<T> = T extends [ FactConstructor<infer First>, ...infer Rest ] ? [ First, ...ExtractFactConstructors<Rest> ] : [];

export class ModelBuilder {
    constructor(
        public readonly factTypeMap: FactTypeMap = {},
        public readonly contentTypeDeclarations: ContentTypeDeclaration[] = []
    ) { }

    type<T>(factConstructor: FactConstructor<T>, options?: (f: FactOptions<T, PredecessorOf<T, keyof T>>) => FactOptions<T, never>): ModelBuilder {
        if (options) {
            const factOptions = options(new FactOptions<T, PredecessorOf<T, keyof T>>({}, factConstructor.Type));
            return new ModelBuilder({
                ...this.factTypeMap,
                [factConstructor.Type]: factOptions.factTypeByRole
            }, [
                ...this.contentTypeDeclarations,
                ...factOptions.contentTypeDeclarations
            ]);
        }
        else {
            return new ModelBuilder({
                ...this.factTypeMap,
                [factConstructor.Type]: {}
            }, this.contentTypeDeclarations);
        }
    }

    with(types: (b: ModelBuilder) => ModelBuilder): ModelBuilder {
        return types(this);
    }
}

export function buildModel(types: (b: ModelBuilder) => ModelBuilder): Model {
    const builder = types(new ModelBuilder());
    return new Model(builder.factTypeMap, new ContentDeclarations(builder.contentTypeDeclarations));
}

export class Model {
    constructor(
        private readonly factTypeMap: FactTypeMap = {},
        /**
         * What this model's fact types declare about the binary objects their
         * content hashes name. A model that declares no content carries an
         * empty set.
         */
        public readonly contentDeclarations: ContentDeclarations = ContentDeclarations.empty
    ) { }

    given<T extends FactConstructor<unknown>[]>(...factConstructors: T) {
        return new Given<ExtractFactConstructors<T>>(factConstructors.map(c => c.Type), this.factTypeMap);
    }
}

export class SpecificationOf<T, U> {
    constructor(
        public specification: Specification
    ) { }

    toDescriptiveString(depth: number) {
        return describeSpecification(this.specification, depth);
    }
}
export type ProjectionOf<TSpecification> = TSpecification extends SpecificationOf<unknown, infer TProjection> ? TProjection : never;

type MatchParameters<T> = T extends [ infer First, ...infer Rest ] ? [ LabelOf<First>, ...MatchParameters<Rest> ] : [ FactRepository ];
type SpecificationResult<U> =
    U extends LabelOf<infer V> ? V :
    U extends Traversal<infer V> ? Array<SpecificationResult<V>> :
    U extends object ? { [K in keyof U]: SpecificationResult<U[K]> } :
    U;

class Given<T extends any[]> {
    constructor(
        private factTypes: string[],
        private factTypeMap: FactTypeMap
    ) { }

    match<U>(definition: (...parameters: MatchParameters<T>) => Traversal<U> | U): SpecificationOf<T, SpecificationResult<U>> {
        const factRepository = new FactRepository(this.factTypeMap);
        const labels = this.factTypes.map((factType, i) => {
            const name = `p${i + 1}`;
            return createFactProxy(factRepository, this.factTypeMap, name, [], factType);
        });
        const result = (definition as any)(...labels, factRepository);
        const traversal = ensureTraversal(result);
        const matches = traversal.matches;
        const projection = traversal.projection;
        const given = this.factTypes.map((type, i) => {
            const name = `p${i + 1}`;
            return { label: {name, type}, conditions: [] };
        });
        const specification: Specification = {
            given,
            matches,
            projection
        };
        
        return new SpecificationOf<T, SpecificationResult<U>>(specification);
    }

    select<U>(selector: (...parameters: MatchParameters<T>) => U): SpecificationOf<T, SpecificationResult<U>> {
        const factRepository = new FactRepository(this.factTypeMap);
        const labels = this.factTypes.map((factType, i) => {
            const name = `p${i + 1}`;
            return createFactProxy(factRepository, this.factTypeMap, name, [], factType);
        });
        const result = (selector as any)(...labels, factRepository);
        const matches: Match[] = [];
        const traversal = traversalFromDefinition(result, matches);
        const projection = traversal.projection;
        const given = this.factTypes.map((type, i) => {
            const name = `p${i + 1}`;
            return { label: { name, type }, conditions: [] };
        });
        const specification: Specification = {
            given,
            matches,
            projection
        };
        
        return new SpecificationOf<T, U>(specification);
    }
}

interface LabelMethods<T> {
    successors<U>(type: FactConstructor<U>, selector: (successor: LabelOf<U>) => LabelOf<T>): Traversal<LabelOf<U>>;
    predecessor(): Traversal<LabelOf<T>>;
}

export type LabelOf<T> = LabelMethods<T> & {
    [ R in keyof T ]:
        T[R] extends string ? string :
        T[R] extends number ? number :
        T[R] extends bigint ? bigint :
        T[R] extends Date ? string :
        T[R] extends Date | string ? string :
        T[R] extends boolean ? boolean :
        T[R] extends string | undefined ? string | undefined :
        T[R] extends number | undefined ? number | undefined :
        T[R] extends bigint | undefined ? bigint | undefined :
        T[R] extends Date | undefined ? string | undefined :
        T[R] extends Date | string | undefined ? string | undefined :
        T[R] extends Array<infer U> ? LabelOf<U> :
        T[R] extends infer U | undefined ? LabelOf<U> :
        LabelOf<T[R]>;
}

export class Traversal<T> {
    constructor(
        private input: T,
        public matches: Match[],
        public projection: Projection
    ) { }

    join<U>(left: (input: T) => LabelOf<U>, right: LabelOf<U>): Traversal<T> {
        const leftResult = left(this.input);
        const payloadLeft = getPayload(leftResult);
        const payloadRight = getPayload(right);
        const condition = joinCondition(payloadLeft, payloadRight);
        const matches = this.withCondition(condition);
        return new Traversal<T>(this.input, matches, this.projection);
    }

    notExists<U>(tupleDefinition: (proxy: T) => Traversal<U>): Traversal<T> {
        return this.existentialCondition<U>(tupleDefinition, false);
    }

    exists<U>(tupleDefinition: (proxy: T) => Traversal<U>): Traversal<T> {
        return this.existentialCondition<U>(tupleDefinition, true);
    }

    whereCurrent<U>(
        this: Traversal<LabelOf<U>>,
        successorType: FactConstructor<U>,
        prior: (successor: LabelOf<U>) => LabelOf<U>
    ): Traversal<LabelOf<U>> {
        return this.whereNoSuccessor<U, U>(successorType, prior);
    }

    whereNotDeleted<E, D>(
        this: Traversal<LabelOf<E>>,
        deletion: FactConstructor<D>,
        entity: (deletion: LabelOf<D>) => LabelOf<E>
    ): Traversal<LabelOf<E>> {
        return this.whereNoSuccessor<D, E>(deletion, entity);
    }

    whereNotDeletedOrRestored<E, D, R>(
        this: Traversal<LabelOf<E>>,
        deletion: FactConstructor<D>,
        entity: (deletion: LabelOf<D>) => LabelOf<E>,
        restoration: FactConstructor<R>,
        deleted: (restoration: LabelOf<R>) => LabelOf<D>
    ): Traversal<LabelOf<E>> {
        return this.notExists<LabelOf<D>>(input =>
            input.successors(deletion, entity)
                .notExists<LabelOf<R>>(d => d.successors(restoration, deleted)));
    }

    private whereNoSuccessor<U, V>(
        this: Traversal<LabelOf<V>>,
        successorType: FactConstructor<U>,
        role: (successor: LabelOf<U>) => LabelOf<V>
    ): Traversal<LabelOf<V>> {
        return this.notExists<LabelOf<U>>(input =>
            input.successors(successorType, role));
    }

    private existentialCondition<U>(tupleDefinition: (proxy: T) => Traversal<U>, exists: boolean) {
        const result = tupleDefinition(this.input);
        const existentialCondition: ExistentialCondition = {
            type: "existential",
            exists,
            matches: result.matches
        };
        const matches: Match[] = this.withCondition(existentialCondition);
        return new Traversal<T>(this.input, matches, this.projection);
    }

    private withCondition(condition: Condition) {
        if (this.matches.length === 0) {
            throw new Error("Cannot add a condition without declaring an unknown.");
        }
        const lastMatch = this.matches[this.matches.length - 1];
        const conditions: Condition[] = [
            ...lastMatch.conditions,
            condition
        ];
        const matches: Match[] = [
            ...this.matches.slice(0, this.matches.length - 1),
            {
                ...lastMatch,
                conditions
            }
        ];
        return matches;
    }

    select<U>(selector: (input: T) => U): Traversal<U> {
        const definition = selector(this.input);
        const matches = this.matches;
        return traversalFromDefinition(definition, matches);
    }

    selectMany<U>(selector: (input: T) => Traversal<U>): Traversal<U> {
        const traversal = selector(this.input);
        const matches = [
            ...this.matches,
            ...traversal.matches
        ];
        const projection = traversal.projection;
        return new Traversal<U>(traversal.input, matches, projection);
    }
}

export class FactRepository {
    constructor(
        private factTypeMap: FactTypeMap
    ) { }

    private unknownIndex = 1;

    ofType<T>(factConstructor: FactConstructor<T>): Source<T> {
        const name = `u${this.unknownIndex++}`;
        return new Source<T>(this, this.factTypeMap, name, factConstructor.Type);
    }
}

class Source<T> {
    constructor(
        private factRepository: FactRepository,
        private factTypeMap: FactTypeMap,
        private name: string,
        private factType: string
    ) { }

    join<U>(left: (input: LabelOf<T>) => LabelOf<U>, right: LabelOf<U>): Traversal<LabelOf<T>> {
        const unknown = createFactProxy(this.factRepository, this.factTypeMap, this.name, [], this.factType);
        const ancestor = left(unknown);
        const payloadLeft = getPayload(ancestor);
        const payloadRight = getPayload(right);
        if (payloadLeft.root !== this.name) {
            throw new Error("The left side must be based on the source");
        }
        const condition = joinCondition(payloadLeft, payloadRight);
        const match: Match = {
            unknown: {
                name: this.name,
                type: this.factType
            },
            conditions: [
                condition
            ]
        };
        const projection: FactProjection = {
            type: "fact",
            label: this.name
        };
        return new Traversal<LabelOf<T>>(unknown, [match], projection);
    }
}

export type FactConstructor<T> = (new (...args: any[]) => T) & {
    Type: string;
}

type PredecessorConstructor<T> = T extends Array<infer U> ? FactConstructor<U> : FactConstructor<T>;

interface LabelPayloadFact {
    type: "fact";
    root: string;
    path: Role[];
    factType: string;
}

interface LabelPayloadField {
    type: "field";
    root: string;
    fieldName: string;
}

interface LabelPayloadHash {
    type: "hash";
    root: string;
}

type LabelPayload = LabelPayloadFact | LabelPayloadField | LabelPayloadHash;

const IDENTITY = Symbol('proxy_target_identity');
function joinCondition(payloadLeft: LabelPayload, payloadRight: LabelPayload) {
    if (payloadLeft.type === "field") {
        throw new Error(
            `The property "${payloadLeft.fieldName}" is not defined to be a predecessor, and is therefore interpreted as a field. ` +
            `A field cannot be used in a join.`
        );
    }
    if (payloadRight.type === "field") {
        throw new Error(
            `The property "${payloadRight.fieldName}" is not defined to be a predecessor, and is therefore interpreted as a field. ` +
            `A field cannot be used in a join.`
        );
    }
    if (payloadLeft.type === "hash") {
        throw new Error("You cannot join on a hash.");
    }
    if (payloadRight.type === "hash") {
        throw new Error("You cannot join on a hash.");
    }

    if (payloadLeft.factType !== payloadRight.factType) {
        throw new Error(`Cannot join "${payloadLeft.factType}" with "${payloadRight.factType}"`);
    }
    const condition: PathCondition = {
        type: "path",
        rolesLeft: payloadLeft.path,
        labelRight: payloadRight.root,
        rolesRight: payloadRight.path
    };
    return condition;
}

function createFactProxy(factRepository: FactRepository, factTypeMap: FactTypeMap, root: string, path: Role[], factType: string): any {
    const payload: LabelPayloadFact = {
        type: "fact",
        root,
        path,
        factType
    };
    return new Proxy(payload, {
        get: (target, property) => {
            if (property === IDENTITY) {
                return target;
            }
            if (property === hashSymbol) {
                if (target.path.length > 0) {
                    throw new Error(
                        `You cannot hash the fact "${target.path[target.path.length - 1].name}" directly. ` +
                        `You must label it first.`);
                }
                return createHashProxy(target.root);
            }
            if (property === "successors") {
                return (type: FactConstructor<any>, selector: (successor: any) => any) => {
                    const unknown = factRepository.ofType(type);
                    return unknown.join(selector, target as any);
                };
            }
            else if (property === "predecessor") {
                return () => {
                    const unknown = factRepository.ofType({ Type: target.factType } as any);
                    return unknown.join((input: any) => input, target as any);
                }
            }

            const role = property.toString();
            const predecessorType = lookupRoleType(factTypeMap, target.factType, role);
            if (predecessorType) {
                const path: Role[] = [...target.path, { name: role, predecessorType }];
                return createFactProxy(factRepository, factTypeMap, target.root, path, predecessorType);
            }
            else {
                if (target.path.length > 0) {
                    throw new Error(
                        `The property "${role}" is not defined to be a predecessor, and is therefore interpreted as a field. ` +
                        `You cannot access a field of the predecessor "${target.path[target.path.length-1].name}". ` +
                        `If you want the field of a predecessor, you need to label the predecessor first.`);
                }
                return createFieldProxy(target.root, role);
            }
        }
    });
}

function createFieldProxy(root: string, fieldName: string): any {
    const payload: LabelPayloadField = {
        type: "field",
        root,
        fieldName
    };
    return new Proxy(payload, {
        get: (target, property) => {
            if (property === IDENTITY) {
                return target;
            }
            throw new Error(
                `The property "${property.toString()}" is not defined to be a predecessor, and is therefore interpreted as a field. ` +
                `You cannot operate on a field within a specification.`
            );
        }
    });
}

function createHashProxy(root: string): any {
    const payload: LabelPayloadHash = {
        type: "hash",
        root
    };
    return new Proxy(payload, {
        get: (target, property) => {
            if (property === IDENTITY) {
                return target;
            }
            throw new Error(
                `The property "${property.toString()}" is not defined on a hash.`
            );
        }
    });
}

export function getPayload<T>(label: LabelOf<T>): LabelPayload {
    const proxy: any = label;
    return proxy[IDENTITY] || proxy;
}

function isLabel<T>(value: any): value is LabelOf<T> {
    return value[IDENTITY] !== undefined;
}

function lookupRoleType(factTypeMap: FactTypeMap, factType: string, role: string): string | undefined {
    const roleMap = factTypeMap[factType];
    if (!roleMap) {
        throw new Error(`Unknown fact type "${factType}"`);
    }
    const roleType = roleMap[role];
    if (!roleType) {
        return undefined;
    }
    return roleType;
}

function ensureTraversal<U>(definition: LabelOf<U> | Traversal<U>): Traversal<U> {
    if (isLabel<U>(definition)) {
        return traversalFromDefinition(definition as U, []);
    }
    else {
        return definition;
    }
}

function traversalFromDefinition<U>(definition: U, matches: Match[]): Traversal<U> {
    if (isLabel<U>(definition)) {
        const payload = getPayload<U>(definition);
        if (payload.type === "field") {
            const fieldProjection: FieldProjection = {
                type: "field",
                label: payload.root,
                field: payload.fieldName
            };
            return new Traversal<U>(definition, matches, fieldProjection);
        }
        else if (payload.type === "fact") {
            if (payload.path.length > 0) {
                throw new Error(`Cannot select ${payload.root}.${payload.path.join(".")} directly. Give the fact a label first.`);
            }
            const factProjection: FactProjection = {
                type: "fact",
                label: payload.root,
            };
            return new Traversal<U>(definition, matches, factProjection);
        }
        else if (payload.type === "hash") {
            const hashProjection: HashProjection = {
                type: "hash",
                label: payload.root
            };
            return new Traversal<U>(definition, matches, hashProjection);
        }
        else {
            const _exhaustiveCheck: never = payload;
            throw new Error(`Unexpected payload type: ${(_exhaustiveCheck as any).type}`);
        }
    }
    else {
        const components = Object.getOwnPropertyNames(definition).map((key) => {
            const child = (definition as any)[key];
            if (isLabel(child)) {
                const payload = getPayload(child);
                if (payload.type === "field") {
                    const projection: NamedComponentProjection = {
                        type: "field",
                        name: key,
                        label: payload.root,
                        field: payload.fieldName
                    };
                    return projection;
                }
                else if (payload.type === "fact") {
                    if (payload.path.length > 0) {
                        throw new Error(
                            `You cannot project the fact "${payload.path[payload.path.length - 1].name}" directly. ` +
                            `You must label it first.`);
                    }
                    const projection: NamedComponentProjection = {
                        type: "fact",
                        name: key,
                        label: payload.root
                    };
                    return projection;
                }
                else if (payload.type === "hash") {
                    const projection: NamedComponentProjection = {
                        type: "hash",
                        name: key,
                        label: payload.root
                    };
                    return projection;
                }
                else {
                    const _exhaustiveCheck: never = payload;
                    throw new Error(`Unexpected payload type: ${(_exhaustiveCheck as any).type}`);
                }
            }
            else if (child instanceof Traversal) {
                const projection: NamedComponentProjection = {
                    type: "specification",
                    name: key,
                    matches: child.matches,
                    projection: child.projection
                };
                return projection;
            }
            else {
                throw new Error(`Unexpected type for property ${key}: ${typeof child}`);
            }
        });
        const compositeProjection: CompositeProjection = {
            type: "composite",
            components
        }
        return new Traversal<U>(definition, matches, compositeProjection);
    }
}
