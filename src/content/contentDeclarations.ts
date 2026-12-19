import { Invalid } from "../specification/invalid";
import { FactRecord } from "../storage";

/**
 * How a content-bearing fact type states the media type of the object it
 * carries. The media type varies in exactly four ways, and each one has one
 * spelling:
 *
 * - the declaration has no `mediaType`, so the object is generic;
 * - `{ constant }`, so every object of this type has that media type;
 * - `{ field }`, so the fact carries it and any well-formed value is admitted;
 * - `{ field, allowed }`, so the fact carries it and only the listed values
 *   are admitted.
 *
 * The two arms are mutually exclusive, so a constant cannot be written
 * alongside a field or a list. Without that, an object literal could name both
 * and the constant would silently win, which is a spelling with no unambiguous
 * meaning.
 *
 * An `allowed` list of one entry says nothing the field does not already fix,
 * so {@link ContentDeclarations} refuses it and names the constant form.
 * `allowed` is a set written as a list, so the order of its entries carries no
 * meaning: {@link ContentDeclaration.admits} tests membership, and two
 * declarations that list one set in different orders are the same declaration.
 */
export type MediaTypeDeclaration =
    { constant: string, field?: never, allowed?: never } |
    { field: string, allowed?: string[], constant?: never };

/**
 * The media type of an object whose declaration names none. A replica serves
 * such an object without claiming to know what is in it.
 */
const genericMediaType = "application/octet-stream";

// A media type is `type/subtype`. Both halves start with an alphanumeric and
// continue with the restricted token characters RFC 2045 allows, so
// `image/jpeg`, `image/svg+xml` and `application/vnd.api+json` are accepted
// while `jpeg`, `image/` and anything carrying a parameter are not.
const mediaTypePattern = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;

/**
 * What a replica needs to know about a content-bearing fact type: which field
 * carries the content hash, how large an object may be, and how the object's
 * media type is determined.
 *
 * The two derivations every consumer needs are stated here, so that neither a
 * replicator nor another language's port re-reads the rules out of the
 * grammar: {@link mediaTypeOf} gives the media type an object is served with,
 * and {@link admits} says whether a fact may carry an object at all.
 */
export class ContentDeclaration {
    constructor(
        public readonly hashField: string,
        public readonly maxBytes: number,
        public readonly mediaType?: MediaTypeDeclaration
    ) { }

    /**
     * The media type the object this fact names is served with.
     *
     * A declaration that names no media type, or one whose field the fact
     * fills with something that is not a well-formed `type/subtype`, yields
     * the generic type. The second case is a fact that {@link admits} refuses,
     * which a replica declines to serve, so no malformed value ever reaches a
     * `Content-Type` header.
     */
    mediaTypeOf(fact: FactRecord): string {
        const mediaType = this.mediaType;
        if (mediaType === undefined) {
            return genericMediaType;
        }
        if (mediaType.constant !== undefined) {
            return mediaType.constant;
        }
        const value = fact.fields[mediaType.field];
        return isWellFormed(value) ? value : genericMediaType;
    }

    /**
     * Whether this fact may carry an object.
     *
     * This is false exactly when the declaration names a field and the fact's
     * value for it is missing, is not a string, is not a well-formed
     * `type/subtype`, or is outside the declaration's `allowed` list.
     */
    admits(fact: FactRecord): boolean {
        const mediaType = this.mediaType;
        if (mediaType === undefined || mediaType.constant !== undefined) {
            return true;
        }
        const value = fact.fields[mediaType.field];
        if (!isWellFormed(value)) {
            return false;
        }
        return mediaType.allowed === undefined || mediaType.allowed.includes(value);
    }
}

/**
 * One fact type's declaration, as it appears in a `content` section.
 */
export interface ContentTypeDeclaration {
    type: string;
    declaration: ContentDeclaration;
}

function isWellFormed(value: unknown): value is string {
    return typeof value === "string" && mediaTypePattern.test(value);
}

function validateMediaType(type: string, mediaType: string) {
    if (!mediaTypePattern.test(mediaType)) {
        throw new Invalid(`The content declaration for '${type}' has the media type '${mediaType}', which is not of the form type/subtype`);
    }
}

function validate(type: string, declaration: ContentDeclaration) {
    if (!Number.isInteger(declaration.maxBytes) || declaration.maxBytes < 1) {
        throw new Invalid(`The content declaration for '${type}' must have a maxBytes of at least 1, but it has ${declaration.maxBytes}`);
    }
    const mediaType = declaration.mediaType;
    if (mediaType === undefined) {
        return;
    }
    if (mediaType.constant !== undefined) {
        validateMediaType(type, mediaType.constant);
        return;
    }
    const allowed = mediaType.allowed;
    if (allowed === undefined) {
        return;
    }
    if (allowed.length === 0) {
        throw new Invalid(`The content declaration for '${type}' lists no media type after 'in'. Leave the 'in' clause off to admit any well-formed media type in the field '${mediaType.field}'`);
    }
    if (allowed.length === 1) {
        throw new Invalid(`The content declaration for '${type}' lists one media type after 'in', so the field '${mediaType.field}' could only ever hold '${allowed[0]}'. Write the constant form, mediaType "${allowed[0]}", instead`);
    }
    allowed.forEach((mediaTypeEntry, index) => {
        if (allowed.indexOf(mediaTypeEntry) !== index) {
            throw new Invalid(`The content declaration for '${type}' lists the media type '${mediaTypeEntry}' more than once`);
        }
        validateMediaType(type, mediaTypeEntry);
    });
}

function sameMediaType(a: MediaTypeDeclaration | undefined, b: MediaTypeDeclaration | undefined): boolean {
    if (a === undefined || b === undefined) {
        return a === b;
    }
    if (a.constant !== undefined || b.constant !== undefined) {
        return a.constant === b.constant;
    }
    if (a.field !== b.field) {
        return false;
    }
    const allowedOfA = a.allowed;
    const allowedOfB = b.allowed;
    if (allowedOfA === undefined || allowedOfB === undefined) {
        return allowedOfA === allowedOfB;
    }
    // `allowed` is a set written as a list. `admits` tests membership and the
    // constructor refuses a duplicate, so the order two policies wrote the set
    // in carries no meaning, and comparing positions would refuse a merge of
    // two policies that admit and serve exactly the same facts.
    return allowedOfA.length === allowedOfB.length &&
        allowedOfA.every(mediaType => allowedOfB.includes(mediaType));
}

function sameDeclaration(a: ContentDeclaration, b: ContentDeclaration): boolean {
    return a.hashField === b.hashField &&
        a.maxBytes === b.maxBytes &&
        sameMediaType(a.mediaType, b.mediaType);
}

function describeMediaType(mediaType: MediaTypeDeclaration | undefined): string {
    if (mediaType === undefined) {
        return "";
    }
    if (mediaType.constant !== undefined) {
        return `        mediaType ${JSON.stringify(mediaType.constant)}\n`;
    }
    const allowed = mediaType.allowed === undefined ?
        "" :
        ` in ${mediaType.allowed.map(entry => JSON.stringify(entry)).join(", ")}`;
    return `        mediaType field ${mediaType.field}${allowed}\n`;
}

/**
 * The content declarations of a model or a policy file, one per fact type.
 *
 * Every declaration enters through the constructor, so the rules that make a
 * declaration valid are stated once. A policy file reaches it through
 * `SpecificationParser.parseContentDeclarations`, and a TypeScript model
 * through the model builder.
 */
export class ContentDeclarations {
    static empty: ContentDeclarations = new ContentDeclarations([]);

    public readonly declarations: ContentTypeDeclaration[];

    constructor(declarations: ContentTypeDeclaration[]) {
        const validated: ContentTypeDeclaration[] = [];
        for (const { type, declaration } of declarations) {
            if (validated.some(d => d.type === type)) {
                throw new Invalid(`The type '${type}' has more than one content declaration`);
            }
            validate(type, declaration);
            validated.push({ type, declaration });
        }
        this.declarations = validated;
    }

    isEmpty(): boolean {
        return this.declarations.length === 0;
    }

    get(type: string): ContentDeclaration | undefined {
        return this.declarations.find(d => d.type === type)?.declaration;
    }

    /**
     * Combine two sets of declarations. A type that both sets declare
     * identically keeps one declaration. A type that they declare differently
     * has no single meaning, so this refuses it.
     */
    merge(contentDeclarations: ContentDeclarations): ContentDeclarations {
        const combined: ContentTypeDeclaration[] = [ ...this.declarations ];
        for (const { type, declaration } of contentDeclarations.declarations) {
            const existing = combined.find(d => d.type === type);
            if (existing) {
                if (!sameDeclaration(existing.declaration, declaration)) {
                    throw new Invalid(`The type '${type}' has two different content declarations`);
                }
            }
            else {
                combined.push({ type, declaration });
            }
        }
        return new ContentDeclarations(combined);
    }

    with(fn: (c: ContentDeclarations) => ContentDeclarations): ContentDeclarations {
        return fn(this);
    }

    saveToDescription(): string {
        if (this.isEmpty()) {
            return "";
        }
        const blocks = this.declarations.map(({ type, declaration }) =>
            `    ${type} {\n` +
            `        hash ${declaration.hashField}\n` +
            `        maxBytes ${declaration.maxBytes}\n` +
            describeMediaType(declaration.mediaType) +
            `    }\n`
        ).join("");
        return `content {\n${blocks}}\n`;
    }
}
