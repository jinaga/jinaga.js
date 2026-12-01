import { buildModel, ContentDeclaration, Model, User } from "@src";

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

const model = buildModel(b => b
    .type(User)
    .type(Folder, f => f
        .predecessor("owner", User)
    )
    .type(Document, f => f
        .predecessor("folder", Folder)
        .content("contentHash", {
            maxBytes: 10 * 1024 * 1024,
            mediaTypes: ["image/png", "image/jpeg"],
            metadata: { mediaType: "mediaType" }
        })
    )
    .type(Note, f => f
        .predecessor("folder", Folder)
    )
);

// The rejections below are compile-time assertions. `npm test` runs
// `tsc --noEmit` over `test/` before jest, and ts-jest type-checks this file
// again, so `tsc` reports an unused `@ts-expect-error` directive and the run
// fails if the signature of `content` ever loosens enough to accept one of
// these. The function is never called; only its body has to compile.
function contentFieldIsConstrainedToAStringValuedField() {
    buildModel(b => b
        .type(User)
        .type(Folder, f => f
            .predecessor("owner", User)
        )
        .type(Document, f => f
            .predecessor("folder", Folder)
            // @ts-expect-error a predecessor does not hold a content hash
            .content("folder", { maxBytes: 1 })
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
            .content("noSuchField", { maxBytes: 1 })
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
                maxBytes: 1,
                // @ts-expect-error a metadata field must be a field of the fact
                metadata: { mediaType: "noSuchField" }
            })
        )
    );
}

describe("content declaration", () => {
    it("reads back the field, size limit, media types and metadata fields", () => {
        const declaration = model.contentDeclaration("Document");

        expect(declaration).toEqual({
            field: "contentHash",
            maxBytes: 10 * 1024 * 1024,
            mediaTypes: ["image/png", "image/jpeg"],
            metadata: { mediaType: "mediaType" }
        });
    });

    it("returns undefined for a fact type that declares no content", () => {
        expect(model.contentDeclaration("Note")).toBeUndefined();
        expect(model.contentDeclaration("Folder")).toBeUndefined();
    });

    it("returns undefined for a fact type the model does not know", () => {
        expect(model.contentDeclaration("NoSuchType")).toBeUndefined();
    });

    it.each(["toString", "constructor", "hasOwnProperty", "valueOf", "__proto__"])(
        "returns undefined for the inherited name %s", inherited => {
            expect(model.contentDeclaration(inherited)).toBeUndefined();
        });

    it("accepts a declaration that precedes the predecessors", () => {
        const earlyModel = buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Document, f => f
                .content("contentHash", { maxBytes: 1 })
                .predecessor("folder", Folder)
            )
        );

        expect(earlyModel.contentDeclaration("Document")).toEqual({
            field: "contentHash",
            maxBytes: 1
        });
    });

    it("omits the media types and metadata that a declaration leaves out", () => {
        const spareModel = buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Document, f => f
                .predecessor("folder", Folder)
                .content("contentHash", { maxBytes: 1 })
            )
        );

        const declaration = spareModel.contentDeclaration("Document");

        expect(declaration?.mediaTypes).toBeUndefined();
        expect(declaration?.metadata).toBeUndefined();
    });

    it("refuses a second declaration on one fact type", () => {
        expect(() => buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Document, f => f
                .predecessor("folder", Folder)
                .content("contentHash", { maxBytes: 1 })
                .content("contentHash", { maxBytes: 2 })
            )
        )).toThrow(/already declares content in the field "contentHash"/);
    });

    it("accepts a size limit of one byte", () => {
        const minimalModel = buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Document, f => f
                .predecessor("folder", Folder)
                .content("contentHash", { maxBytes: 1 })
            )
        );

        expect(minimalModel.contentDeclaration("Document")?.maxBytes).toBe(1);
    });

    it.each([
        ["zero", 0],
        ["a negative number", -1],
        ["a fraction", 1.5],
        ["a number above the safe integers", Number.MAX_SAFE_INTEGER + 2],
        ["not a number", Number.NaN],
        ["infinity", Number.POSITIVE_INFINITY]
    ])("refuses a size limit of %s", (_description, maxBytes) => {
        expect(() => buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Document, f => f
                .predecessor("folder", Folder)
                .content("contentHash", { maxBytes })
            )
        )).toThrow(/must be a safe integer of at least 1/);
    });

    it("leaves a model that declares no content with no declarations", () => {
        const plainModel = buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Note, f => f
                .predecessor("folder", Folder)
            )
        );

        expect(plainModel.contentDeclaration("Note")).toBeUndefined();
        expect(plainModel.contentDeclaration("Folder")).toBeUndefined();
        expect(plainModel.contentDeclaration("Jinaga.User")).toBeUndefined();
    });

    it("hands back a declaration a caller cannot change", () => {
        const declaration = model.contentDeclaration("Document") as ContentDeclaration;

        expect(() => {
            (declaration as { maxBytes: number }).maxBytes = 1;
        }).toThrow(TypeError);
        expect(() => {
            (declaration.mediaTypes as string[]).push("application/pdf");
        }).toThrow(TypeError);
        expect(() => {
            (declaration.metadata as { mediaType?: string }).mediaType = "contentHash";
        }).toThrow(TypeError);
        expect(declaration.maxBytes).toBe(10 * 1024 * 1024);
        expect(declaration.mediaTypes).toEqual(["image/png", "image/jpeg"]);
        expect(declaration.metadata).toEqual({ mediaType: "mediaType" });
    });

    it("leaves the media types and metadata the caller passed in writable", () => {
        const mediaTypes = ["image/png"];
        const metadata = { mediaType: "mediaType" as const };
        const sharedModel = buildModel(b => b
            .type(User)
            .type(Folder, f => f
                .predecessor("owner", User)
            )
            .type(Document, f => f
                .predecessor("folder", Folder)
                .content("contentHash", { maxBytes: 1, mediaTypes, metadata })
            )
        );
        const declaration = sharedModel.contentDeclaration("Document") as ContentDeclaration;

        // The declaration holds copies, so freezing it does not reach back into
        // the caller's own objects.
        mediaTypes.push("image/jpeg");
        expect(Object.isFrozen(mediaTypes)).toBe(false);
        expect(Object.isFrozen(metadata)).toBe(false);
        expect(declaration.mediaTypes).toEqual(["image/png"]);
    });

    it("leaves the roles of a content-bearing type available to a specification", () => {
        const typedModel: Model = model;
        const documentsInFolder = typedModel.given(Folder).match(folder =>
            folder.successors(Document, document => document.folder)
                .select(document => ({
                    hash: document.contentHash,
                    mediaType: document.mediaType
                }))
        );

        const description = documentsInFolder.toDescriptiveString(0);

        expect(description).toContain("Document [");
        expect(description).toContain("u1->folder: Folder = p1");
        expect(description).toContain("contentHash");
    });
});
