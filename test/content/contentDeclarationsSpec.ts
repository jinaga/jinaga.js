import { ContentDeclarations, RuleSet } from "@src";

const photoContentSection =
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes "image/jpeg", "image/png", "image/webp"
        mediaType mediaType
    }
}
`;

describe("content declarations in a policy file", () => {
    it("should load a policy that carries a content section", () => {
        // Before the content section existed, the parser reached the end of
        // the recognized sections and refused the whole policy.
        expect(() => RuleSet.loadFromDescription(photoContentSection)).not.toThrow();
    });

    it("should read the declared values back by type", () => {
        const ruleSet = RuleSet.loadFromDescription(photoContentSection);
        expect(ruleSet.contentDeclarations.get("Photos.Photo")).toEqual({
            hashField: "contentHash",
            maxBytes: 10485760,
            mediaTypes: [ "image/jpeg", "image/png", "image/webp" ],
            mediaTypeField: "mediaType"
        });
    });

    it("should return undefined for a type with no declaration", () => {
        const ruleSet = RuleSet.loadFromDescription(photoContentSection);
        expect(ruleSet.contentDeclarations.get("Photos.Album")).toBeUndefined();
    });

    it("should write the section it parsed", () => {
        const ruleSet = RuleSet.loadFromDescription(photoContentSection);
        expect(ruleSet.contentDeclarations.saveToDescription()).toEqual(photoContentSection);
    });

    it("should load the section it wrote", () => {
        const ruleSet = RuleSet.loadFromDescription(photoContentSection);
        const roundTripped = RuleSet.loadFromDescription(
            ruleSet.contentDeclarations.saveToDescription());
        expect(roundTripped.contentDeclarations.get("Photos.Photo")).toEqual(
            ruleSet.contentDeclarations.get("Photos.Photo"));
    });

    it("should omit the media type field when the declaration has none", () => {
        const section =
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 1
        mediaTypes "image/jpeg"
    }
}
`;
        const ruleSet = RuleSet.loadFromDescription(section);
        expect(ruleSet.contentDeclarations.get("Photos.Photo")).toEqual({
            hashField: "contentHash",
            maxBytes: 1,
            mediaTypes: [ "image/jpeg" ]
        });
        expect(ruleSet.contentDeclarations.saveToDescription()).toEqual(section);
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
        mediaTypes "image/jpeg"
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse a declaration with no media type", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse a media type that is not type/subtype", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes "jpeg"
    }
}
`)).toThrow(/Photos\.Photo/);
    });

    it("should refuse a keyword that runs into the text after it", () => {
        // `mediaTypeField` is not the `mediaType` line. Matching a bare prefix
        // read it as `mediaType` naming a field called `Field`, so the policy
        // was accepted and written back with a meaning its author never gave it.
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes "image/jpeg"
        mediaTypeField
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
        mediaTypes "image/jpeg"
    }
}
`)).toThrow();
    });

    it("should refuse a second media type list", () => {
        expect(() => RuleSet.loadFromDescription(
`content {
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes "image/jpeg"
        mediaTypes "image/png"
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
        mediaTypes "image/jpeg"
    }
    Photos.Photo {
        hash contentHash
        maxBytes 10485760
        mediaTypes "image/jpeg"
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
        mediaTypes "image/jpeg", "image/png", "image/webp"
        mediaType mediaType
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
        mediaTypes "image/png"
    }
}
`);
        const merged = ruleSet1.merge(ruleSet2);
        expect(merged.contentDeclarations.get("Photos.Photo")).toBeDefined();
        expect(merged.contentDeclarations.get("Photos.Avatar")).toEqual({
            hashField: "contentHash",
            maxBytes: 65536,
            mediaTypes: [ "image/png" ]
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
