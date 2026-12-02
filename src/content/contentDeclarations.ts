import { Invalid } from "../specification/invalid";

/**
 * What a replica needs to know about a content-bearing fact type: which field
 * carries the content hash, how large an object may be, which media types it
 * may have, and optionally which field carries the media type.
 */
export interface ContentDeclaration {
    hashField: string;
    maxBytes: number;
    mediaTypes: string[];
    mediaTypeField?: string;
}

/**
 * One fact type's declaration, as it appears in a `content` section.
 */
export interface ContentTypeDeclaration {
    type: string;
    declaration: ContentDeclaration;
}

// A media type is `type/subtype`. Both halves start with an alphanumeric and
// continue with the restricted token characters RFC 2045 allows, so
// `image/jpeg`, `image/svg+xml` and `application/vnd.api+json` are accepted
// while `jpeg`, `image/` and anything carrying a parameter are not.
const mediaTypePattern = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;

function validate(type: string, declaration: ContentDeclaration) {
    if (!Number.isInteger(declaration.maxBytes) || declaration.maxBytes < 1) {
        throw new Invalid(`The content declaration for '${type}' must have a maxBytes of at least 1, but it has ${declaration.maxBytes}`);
    }
    if (declaration.mediaTypes.length === 0) {
        throw new Invalid(`The content declaration for '${type}' must have at least one media type`);
    }
    for (const mediaType of declaration.mediaTypes) {
        if (!mediaTypePattern.test(mediaType)) {
            throw new Invalid(`The content declaration for '${type}' has the media type '${mediaType}', which is not of the form type/subtype`);
        }
    }
}

function sameDeclaration(a: ContentDeclaration, b: ContentDeclaration): boolean {
    return a.hashField === b.hashField &&
        a.maxBytes === b.maxBytes &&
        a.mediaTypeField === b.mediaTypeField &&
        a.mediaTypes.length === b.mediaTypes.length &&
        a.mediaTypes.every((mediaType, index) => mediaType === b.mediaTypes[index]);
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
        const blocks = this.declarations.map(({ type, declaration }) => {
            const mediaTypes = declaration.mediaTypes
                .map(mediaType => JSON.stringify(mediaType))
                .join(", ");
            const mediaTypeField = declaration.mediaTypeField === undefined ?
                "" :
                `        mediaType ${declaration.mediaTypeField}\n`;
            return `    ${type} {\n` +
                `        hash ${declaration.hashField}\n` +
                `        maxBytes ${declaration.maxBytes}\n` +
                `        mediaTypes ${mediaTypes}\n` +
                mediaTypeField +
                `    }\n`;
        }).join("");
        return `content {\n${blocks}}\n`;
    }
}
