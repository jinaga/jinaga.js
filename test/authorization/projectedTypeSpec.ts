import { AuthorizationRuleError, AuthorizationRules, describeAuthorizationRules } from "@src";
import { Workspace, model as linkModel } from "../linkModel";

// An authorization rule names the holders of public keys, and only
// `Jinaga.User` and `Jinaga.Device` are recognized as key holders. The
// TypeScript API already refuses a rule that selects anything else, but a rule
// loaded from text took any projected type. Unless that type had the shape of a
// user, with `publicKey` as its only field, the rule admitted nobody, and its
// author learned of the mistake when a save was refused.

describe("Authorization of a rule by the type it projects", () => {
    it("should refuse a rule loaded from a description that projects another type", () => {
        // The rule projects the workspace the item belongs to, which is not a
        // key holder.
        const description = `authorization {
    any Jinaga.User
    (p1: Item) {
        u1: Workspace [
            u1 = p1->workspace: Workspace
        ]
    } => u1
}
`;

        expect(() => AuthorizationRules.loadFromDescription(description))
            .toThrow(AuthorizationRuleError);
        expect(() => AuthorizationRules.loadFromDescription(description))
            .toThrow(/projects 'u1', which is a Workspace/);
    });

    it("should name the projected type of a rule that projects a fact type of its own", () => {
        // A different projected type reaches the same refusal, and the message
        // names that type rather than a fixed one.
        const description = `authorization {
    any Jinaga.User
    (p1: Link) {
        u1: Item [
            u1 = p1->item: Item
        ]
    } => u1
}
`;

        expect(() => AuthorizationRules.loadFromDescription(description))
            .toThrow(/projects 'u1', which is a Item/);
    });

    it("should accept a rule that projects a user", () => {
        const description = describeAuthorizationRules(linkModel, a => a
            .type(Workspace, workspace => workspace.creator));

        expect(() => AuthorizationRules.loadFromDescription(description))
            .not.toThrow();
    });

    it("should accept a rule that projects a device", () => {
        // A device is the other recognized key holder. No fact in the
        // link model has a device predecessor, so the rule is given the device
        // itself.
        const description = `authorization {
    (p1: Jinaga.Device) {
        u1: Jinaga.Device [
            u1 = p1
        ]
    } => u1
}
`;

        expect(() => AuthorizationRules.loadFromDescription(description))
            .not.toThrow();
    });
});
