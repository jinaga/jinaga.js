import { buildModel, ContentDeclaration, ContentDeclarations, RuleSet, User } from "@src";

class Folder {
    static Type = "Folder" as const;
    type = Folder.Type;

    constructor(
        public owner: User,
        public name: string
    ) { }
}

class Document {
    static Type = "Document" as const;
    type = Document.Type;

    constructor(
        public folder: Folder,
        public contentHash: string,
        public mediaType?: string
    ) { }
}

class Note {
    static Type = "Note" as const;
    type = Note.Type;

    constructor(
        public folder: Folder,
        public text: string
    ) { }
}

const maxBytes = 10 * 1024 * 1024;
const allowed = [ "image/png", "image/jpeg" ];

const model = buildModel(b => b
    .type(User)
    .type(Folder, f => f
        .predecessor("owner", User)
    )
    .type(Document, f => f
        .predecessor("folder", Folder)
        .content("contentHash", {
            maxBytes,
            mediaType: { field: "mediaType", allowed }
        })
    )
    .type(Note, f => f
        .predecessor("folder", Folder)
    )
);

const modelWithoutContent = buildModel(b => b
    .type(User)
    .type(Folder, f => f
        .predecessor("owner", User)
    )
    .type(Note, f => f
        .predecessor("folder", Folder)
    )
);

// The same declaration, written as a policy file rather than as a model. The
// text is in the grammar that SpecificationParser.parseContentDeclarations
// reads, so it is the other route to one declaration.
const documentContentSection =
`content {
    Document {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in "image/png", "image/jpeg"
    }
}
`;

// The rejections below are compile-time assertions. `npm test` runs
// `tsc --noEmit --project tsconfig.test.json` before jest, and ts-jest checks
// this file again, so an `@ts-expect-error` that stops being needed is itself
// an error and the run fails if the signature of `content` ever loosens enough
// to accept one of these. The function is never called; only its body has to
// compile.
function contentIsConstrainedToTheStringFieldsOfTheFact() {
    buildModel(b => b
        .type(User)
        .type(Folder, f => f
            .predecessor("owner", User)
        )
        .type(Document, f => f
            .predecessor("folder", Folder)
            // @ts-expect-error a predecessor does not hold a content hash
            .content("folder", { maxBytes })
        )
    );

    buildModel(b => b
        .type(User)
        .type(Folder, f => f
            .predecessor("owner", User)
        )
        .type(Document, f => f
            .predecessor("folder", Folder)
            // @ts-expect-error the fact has no such field
            .content("noSuchField", { maxBytes })
        )
    );

    buildModel(b => b
        .type(User)
        .type(Folder, f => f
            .predecessor("owner", User)
        )
        .type(Document, f => f
            .predecessor("folder", Folder)
            .content("contentHash", {
                maxBytes,
                // @ts-expect-error the fact has no such field
                mediaType: { field: "noSuchField" }
            })
        )
    );

    buildModel(b => b
        .type(User)
        .type(Folder, f => f
            .predecessor("owner", User)
        )
        .type(Document, f => f
            .predecessor("folder", Folder)
            .content("contentHash", {
                maxBytes,
                // @ts-expect-error a predecessor does not carry a media type
                mediaType: { field: "folder" }
            })
        )
    );

    // The two arms of MediaTypeOptions are mutually exclusive, mirroring
    // MediaTypeDeclaration. Without the exclusion each literal below
    // type-checked, because every property it names belongs to one arm or the
    // other, and mediaTypeDeclarationOf then took the constant and discarded
    // the rest.
    buildModel(b => b
        .type(Document, f => f
            .content("contentHash", {
                maxBytes,
                // @ts-expect-error a constant media type names no field
                mediaType: { constant: "application/pdf", field: "mediaType" }
            })
        )
    );

    buildModel(b => b
        .type(Document, f => f
            .content("contentHash", {
                maxBytes,
                // @ts-expect-error a constant media type has no list to be limited to
                mediaType: { constant: "application/pdf", allowed: [ "image/png", "image/jpeg" ] }
            })
        )
    );
}

describe("content declarations in a model", () => {
    it("should read the declared values back by type", () => {
        expect(model.contentDeclarations.get("Document")).toEqual({
            hashField: "contentHash",
            maxBytes: 10485760,
            mediaType: { field: "mediaType", allowed: [ "image/png", "image/jpeg" ] }
        });
    });

    it("should return undefined for a type that declares no content", () => {
        expect(model.contentDeclarations.get("Note")).toBeUndefined();
        expect(model.contentDeclarations.get("Folder")).toBeUndefined();
        expect(model.contentDeclarations.get("NoSuchType")).toBeUndefined();
    });

    it("should declare a constant media type", () => {
        const constantModel = buildModel(b => b
            .type(Document, f => f
                .content("contentHash", { maxBytes, mediaType: { constant: "application/pdf" } })
            )
        );

        expect(constantModel.contentDeclarations.get("Document")).toEqual({
            hashField: "contentHash",
            maxBytes: 10485760,
            mediaType: { constant: "application/pdf" }
        });
    });

    it("should declare an unconstrained media type by leaving the clause off", () => {
        const unconstrainedModel = buildModel(b => b
            .type(Document, f => f
                .content("contentHash", { maxBytes })
            )
        );

        const declaration = unconstrainedModel.contentDeclarations.get("Document");
        expect(declaration?.mediaType).toBeUndefined();
        expect(declaration?.mediaTypeOf({
            type: "Document",
            hash: "",
            predecessors: {},
            fields: { contentHash: "abc", mediaType: "image/png" }
        })).toEqual("application/octet-stream");
    });

    it("should accept a declaration that precedes the predecessors", () => {
        const earlyModel = buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Document, f => f
                .content("contentHash", { maxBytes })
                .predecessor("folder", Folder)
            )
        );

        expect(earlyModel.contentDeclarations.get("Document")).toEqual({
            hashField: "contentHash",
            maxBytes: 10485760
        });
    });

    it("should carry no declarations for a model that declares no content", () => {
        expect(modelWithoutContent.contentDeclarations.isEmpty()).toBe(true);
        expect(modelWithoutContent.contentDeclarations.get("Note")).toBeUndefined();
        expect(modelWithoutContent.contentDeclarations.saveToDescription()).toEqual("");
    });

    it("should still specify over a model that declares no content", () => {
        const notesInFolder = modelWithoutContent.given(Folder).match((folder, facts) =>
            facts.ofType(Note)
                .join(note => note.folder, folder)
        );

        expect(notesInFolder.toDescriptiveString(0).trim()).toEqual(
            `(p1: Folder) {\n    u1: Note [\n        u1->folder: Folder = p1\n    ]\n} => u1`);
    });

    it("should refuse a second declaration on one type with the error ContentDeclarations raises", () => {
        // The message is read back out of ContentDeclarations rather than
        // copied, so this fails if the builder stops reaching the constructor
        // or if the constructor's rule changes.
        const fromTheConstructor = messageOf(() => new ContentDeclarations([
            { type: "Document", declaration: new ContentDeclaration("contentHash", maxBytes) },
            { type: "Document", declaration: new ContentDeclaration("contentHash", maxBytes) }
        ]));

        expect(fromTheConstructor).not.toBeUndefined();
        expect(messageOf(() => buildModel(b => b
            .type(Document, f => f
                .content("contentHash", { maxBytes })
                .content("contentHash", { maxBytes })
            )
        ))).toEqual(fromTheConstructor);
    });

    it("should refuse a maxBytes below one with the error ContentDeclarations raises", () => {
        const fromTheConstructor = messageOf(() => new ContentDeclarations([
            { type: "Document", declaration: new ContentDeclaration("contentHash", 0) }
        ]));

        expect(fromTheConstructor).not.toBeUndefined();
        expect(messageOf(() => buildModel(b => b
            .type(Document, f => f
                .content("contentHash", { maxBytes: 0 })
            )
        ))).toEqual(fromTheConstructor);
    });

    it("should refuse a one-entry allowed list with the error ContentDeclarations raises", () => {
        const fromTheConstructor = messageOf(() => new ContentDeclarations([
            { type: "Document", declaration: new ContentDeclaration("contentHash", maxBytes,
                { field: "mediaType", allowed: [ "image/png" ] }) }
        ]));

        expect(fromTheConstructor).not.toBeUndefined();
        expect(messageOf(() => buildModel(b => b
            .type(Document, f => f
                .content("contentHash", {
                    maxBytes,
                    mediaType: { field: "mediaType", allowed: [ "image/png" ] }
                })
            )
        ))).toEqual(fromTheConstructor);
    });
});

describe("a model and a policy file that declare the same content", () => {
    it("should describe the declaration identically", () => {
        const fromThePolicy = RuleSet.loadFromDescription(documentContentSection).contentDeclarations;

        expect(model.contentDeclarations.saveToDescription())
            .toEqual(fromThePolicy.saveToDescription());
    });

    it("should load the model's description into the same declarations", () => {
        const described = model.contentDeclarations.saveToDescription();
        const fromThePolicy = RuleSet.loadFromDescription(documentContentSection).contentDeclarations;

        expect(RuleSet.loadFromDescription(described).contentDeclarations.get("Document"))
            .toEqual(fromThePolicy.get("Document"));
    });

    it("should merge into one declaration", () => {
        const merged = model.contentDeclarations.merge(
            RuleSet.loadFromDescription(documentContentSection).contentDeclarations);

        expect(merged.declarations).toHaveLength(1);
        expect(merged.get("Document")).toEqual(model.contentDeclarations.get("Document"));
    });
});

function messageOf(action: () => unknown): string | undefined {
    try {
        action();
        return undefined;
    }
    catch (error) {
        return (error as Error).message;
    }
}
