import { ContentDeclaration, ContentDeclarations, FactRecord, MediaTypeDeclaration, RuleSet } from "@src";

// The four forms the `mediaType` clause takes, which are the four ways the
// media type of a content-bearing type can vary.
const fourFormsSection =
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in "image/jpeg", "image/png", "image/webp"
    }
    Reports.Report {
        hash contentHash
        maxBytes 1048576
        mediaType "application/pdf"
    }
    Files.Attachment {
        hash contentHash
        maxBytes 52428800
        mediaType field mediaType
    }
    Blobs.Blob {
        hash contentHash
        maxBytes 1024
    }
}
`;

const photoContentSection =
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in "image/jpeg", "image/png", "image/webp"
    }
}
`;

function factOf(type: string, fields: { [field: string]: unknown }): FactRecord {
    return { type, hash: "", predecessors: {}, fields };
}

// A compile-time assertion that the two arms of MediaTypeDeclaration are
// mutually exclusive. `npm test` runs `tsc --noEmit --project
// tsconfig.test.json` before jest, and ts-jest checks this file again, so an
// `@ts-expect-error` that stops being needed is itself an error and the run
// fails if the type ever loosens enough to accept one of these. Without the
// exclusion each literal below type-checked, because every property it names
// belongs to one arm or the other, and the runtime then took the constant and
// discarded the rest. The function is never called.
function aMediaTypeIsEitherAConstantOrAField() {
    const constant: MediaTypeDeclaration = { constant: "application/pdf" };
    const field: MediaTypeDeclaration = { field: "mediaType" };
    const list: MediaTypeDeclaration = { field: "mediaType", allowed: [ "image/png", "image/jpeg" ] };

    // @ts-expect-error a constant media type names no field
    const withField: MediaTypeDeclaration = { constant: "application/pdf", field: "mediaType" };
    // @ts-expect-error a constant media type has no list to be limited to
    const withList: MediaTypeDeclaration = { constant: "application/pdf", allowed: [ "image/png", "image/jpeg" ] };

    return [ constant, field, list, withField, withList ];
}

describe("content declarations in a policy file", () => {
    it("should load a policy that carries a content section", () => {
        // Before the content section existed, the parser reached the end of
        // the recognized sections and refused the whole policy.
        expect(() => RuleSet.loadFromDescription(photoContentSection)).not.toThrow();
    });

    it("should read each of the four media type forms back by type", () => {
        const declarations = RuleSet.loadFromDescription(fourFormsSection).contentDeclarations;

        expect(declarations.get("Photos.Photo")).toEqual({
            hashField: "contentHash",
            maxBytes: 10485760,
            mediaType: { field: "mediaType", allowed: [ "image/jpeg", "image/png", "image/webp" ] }
        });
        expect(declarations.get("Reports.Report")).toEqual({
            hashField: "contentHash",
            maxBytes: 1048576,
            mediaType: { constant: "application/pdf" }
        });
        expect(declarations.get("Files.Attachment")).toEqual({
            hashField: "contentHash",
            maxBytes: 52428800,
            mediaType: { field: "mediaType" }
        });
        expect(declarations.get("Blobs.Blob")).toEqual({
            hashField: "contentHash",
            maxBytes: 1024,
            mediaType: undefined
        });
    });

    it("should return undefined for a type with no declaration", () => {
        const ruleSet = RuleSet.loadFromDescription(photoContentSection);
        expect(ruleSet.contentDeclarations.get("Photos.Album")).toBeUndefined();
    });

    it("should write each of the four media type forms as it was declared", () => {
        const ruleSet = RuleSet.loadFromDescription(fourFormsSection);
        expect(ruleSet.contentDeclarations.saveToDescription()).toEqual(fourFormsSection);
    });

    it("should load the section it wrote into equal declarations", () => {
        const ruleSet = RuleSet.loadFromDescription(fourFormsSection);
        const roundTripped = RuleSet.loadFromDescription(
            ruleSet.contentDeclarations.saveToDescription());
        for (const type of [ "Photos.Photo", "Reports.Report", "Files.Attachment", "Blobs.Blob" ]) {
            expect(roundTripped.contentDeclarations.get(type)).toEqual(
                ruleSet.contentDeclarations.get(type));
        }
    });

    it("should write nothing when no type is declared", () => {
        expect(ContentDeclarations.empty.saveToDescription()).toEqual("");
    });

    it("should refuse a maximum size below one byte", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 0
        mediaType "image/jpeg"
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse an in clause with no media type", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse a one-entry in clause, naming the constant form", () => {
        // One entry forces the field to hold that one string, which is what the
        // constant form says with no field at all.
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in "image/png"
    }
}
`)).toThrow(/Photos\.Photo.*mediaType "image\/png"/s);
    });

    it("should refuse an in clause that lists a media type twice", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in "image/png", "image/png"
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse a constant that is not type/subtype", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType "png"
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse a block that still carries a mediaTypes line", () => {
        // Both spellings below are what 6.19.0 accepted, and both loaded
        // without complaint. `mediaTypes` was removed with no compatibility
        // path, so each one now fails to load, naming the line and the clause
        // that replaces it, rather than being translated or warned about.
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes "image/jpeg", "image/png"
    }
}
`)).toThrow(/Photos\.Photo.*mediaTypes.*mediaType field/s);

        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes "image/jpeg", "image/png"
        mediaType mediaType
    }
}
`)).toThrow(/Photos\.Photo.*mediaTypes.*mediaType field/s);
    });

    it("should refuse a keyword that runs into the text after it", () => {
        // Matching a bare prefix read `fieldmediaType` as `field` naming a
        // field called `mediaType`, so the policy was accepted and written back
        // with a meaning its author never gave it.
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType fieldmediaType
    }
}
`)).toThrow();

        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType input "image/png"
    }
}
`)).toThrow();
    });

    it("should refuse a size that runs into the keyword before it", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes10485760
        mediaType "image/jpeg"
    }
}
`)).toThrow();
    });

    it("should refuse a second media type clause", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType "image/jpeg"
        mediaType "image/png"
    }
}
`)).toThrow();
    });

    it("should refuse a type declared twice in one section", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType "image/jpeg"
    }
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType "image/jpeg"
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse the same type declared twice with different values", () => {
        const ruleSet1 = RuleSet.loadFromDescription(photoContentSection);
        const ruleSet2 = RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 20971520
        mediaType field mediaType in "image/jpeg", "image/png", "image/webp"
    }
}
`);
        expect(() => ruleSet1.merge(ruleSet2)).toThrow(/Photos\.Photo/);
    });

    it("should refuse the same type whose media type clauses differ", () => {
        const ruleSet1 = RuleSet.loadFromDescription(photoContentSection);
        const ruleSet2 = RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType
    }
}
`);
        expect(() => ruleSet1.merge(ruleSet2)).toThrow(/Photos\.Photo/);
    });

    it("should keep one declaration when two policies list one set in different orders", () => {
        // `allowed` is a set written as a list, so the two policies below admit
        // and serve exactly the same facts. Comparing positions refused the
        // merge on spelling alone.
        const ruleSet1 = RuleSet.loadFromDescription(photoContentSection);
        const ruleSet2 = RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in "image/webp", "image/jpeg", "image/png"
    }
}
`);
        const merged = ruleSet1.merge(ruleSet2);
        expect(merged.contentDeclarations.get("Photos.Photo")).toEqual(
            ruleSet1.contentDeclarations.get("Photos.Photo"));
    });

    it("should refuse two policies whose lists are different sets", () => {
        const ruleSet1 = RuleSet.loadFromDescription(photoContentSection);
        const ruleSet2 = RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaType field mediaType in "image/webp", "image/jpeg", "image/gif"
    }
}
`);
        expect(() => ruleSet1.merge(ruleSet2)).toThrow(/Photos\.Photo/);
    });

    it("should keep one declaration when both sets declare it identically", () => {
        const ruleSet1 = RuleSet.loadFromDescription(photoContentSection);
        const ruleSet2 = RuleSet.loadFromDescription(photoContentSection);
        const merged = ruleSet1.merge(ruleSet2);
        expect(merged.contentDeclarations.saveToDescription()).toEqual(photoContentSection);
    });

    it("should merge declarations of different types", () => {
        const ruleSet1 = RuleSet.loadFromDescription(photoContentSection);
        const ruleSet2 = RuleSet.loadFromDescription(
`content {
    Photos.Avatar {
        hash contentHash
        maxBytes 65536
        mediaType "image/png"
    }
}
`);
        const merged = ruleSet1.merge(ruleSet2);
        expect(merged.contentDeclarations.get("Photos.Photo")).toBeDefined();
        expect(merged.contentDeclarations.get("Photos.Avatar")).toEqual({
            hashField: "contentHash",
            maxBytes: 65536,
            mediaType: { constant: "image/png" }
        });
    });

    it("should declare nothing when the policy has no content section", () => {
        const ruleSet = RuleSet.loadFromDescription(
`authorization {
    any Jinaga.User
}
`);
        expect(ruleSet.contentDeclarations.saveToDescription()).toEqual("");
        expect(ruleSet.contentDeclarations.get("Photos.Photo")).toBeUndefined();
    });

    it("should load a content section alongside the other sections", () => {
        const ruleSet = RuleSet.loadFromDescription(
`authorization {
    any Jinaga.User
}
` + photoContentSection);
        expect(ruleSet.authorizationRules.saveToDescription()).toEqual(
`authorization {
    any Jinaga.User
}
`);
        expect(ruleSet.contentDeclarations.get("Photos.Photo")).toBeDefined();
    });
});

describe("the media type a declaration serves and the facts it admits", () => {
    const declarations = RuleSet.loadFromDescription(fourFormsSection).contentDeclarations;

    function declarationOf(type: string): ContentDeclaration {
        const declaration = declarations.get(type);
        if (declaration === undefined) {
            throw new Error(`The four-form section declares no content for '${type}'`);
        }
        return declaration;
    }

    it("should serve a listed media type and admit the fact", () => {
        const photo = declarationOf("Photos.Photo");
        const fact = factOf("Photos.Photo", { contentHash: "abc", mediaType: "image/png" });

        expect(photo.admits(fact)).toBe(true);
        expect(photo.mediaTypeOf(fact)).toEqual("image/png");
    });

    it("should refuse a media type outside the list", () => {
        const photo = declarationOf("Photos.Photo");
        const fact = factOf("Photos.Photo", { contentHash: "abc", mediaType: "image/gif" });

        expect(photo.admits(fact)).toBe(false);
    });

    it("should refuse a fact that carries no media type at all", () => {
        const photo = declarationOf("Photos.Photo");
        const fact = factOf("Photos.Photo", { contentHash: "abc" });

        expect(photo.admits(fact)).toBe(false);
    });

    it("should serve the constant whatever the fact carries", () => {
        const report = declarationOf("Reports.Report");
        const fact = factOf("Reports.Report", { contentHash: "abc" });

        expect(report.admits(fact)).toBe(true);
        expect(report.mediaTypeOf(fact)).toEqual("application/pdf");
    });

    it("should serve any well-formed media type the field carries", () => {
        const attachment = declarationOf("Files.Attachment");
        const csv = factOf("Files.Attachment", { contentHash: "abc", mediaType: "text/csv" });

        expect(attachment.admits(csv)).toBe(true);
        expect(attachment.mediaTypeOf(csv)).toEqual("text/csv");

        const malformed = factOf("Files.Attachment", { contentHash: "abc", mediaType: "csv" });

        expect(attachment.admits(malformed)).toBe(false);
    });

    it("should serve the generic media type when the declaration names none", () => {
        const blob = declarationOf("Blobs.Blob");
        const fact = factOf("Blobs.Blob", { contentHash: "abc", mediaType: "image/png" });

        expect(blob.admits(fact)).toBe(true);
        expect(blob.mediaTypeOf(fact)).toEqual("application/octet-stream");
    });
});
