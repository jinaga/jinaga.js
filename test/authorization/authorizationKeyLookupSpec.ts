import { AuthorizationEngine, AuthorizationRules, FactEnvelope, FactRecord, FactReference, MemoryStore, ProjectedResult, Specification, User, buildModel, computeHash, dehydrateFact } from "@src";

// Issue #518. A rule used to answer "who may save this?" by reading every user
// it permits and then searching that list for the keys in question, so the cost
// of one save grew with the number of permitted users. A `Jinaga.User` and a
// `Jinaga.Device` each have `publicKey` as their only field and no
// predecessors, so a key determines the hash of the fact that stands for it.
// Whether a rule permits a key is therefore the question of whether the rule
// names one known fact, which the store can answer with that fact pinned.

class Group {
    static Type = "KL.Group";
    type = Group.Type;
    constructor(
        public id: string
    ) { }
}

class Member {
    static Type = "KL.Member";
    type = Member.Type;
    constructor(
        public group: Group,
        public user: User
    ) { }
}

class Post {
    static Type = "KL.Post";
    type = Post.Type;
    constructor(
        public group: Group,
        public id: string
    ) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Group)
    .type(Member, x => x
        .predecessor("group", Group)
        .predecessor("user", User)
    )
    .type(Post, x => x
        .predecessor("group", Group)
    )
);

// A post may be saved by any member of its group. The first match seeks
// successors of the group, so the split leaves a tail that binds the user.
const memberAuthorization = (a: AuthorizationRules) => a
    .any(User)
    .any(Group)
    .any(Member)
    .type(Post, (post, facts) => facts.ofType(Member)
        .join(member => member.group, post.group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)));

/**
 * Counts the solutions the store's reads return. Both read paths are counted:
 * a batch with facts accepted so far reads through `readAsIfSaved`, and one
 * with none reads through `read`.
 */
class CountingStore extends MemoryStore {
    public rowsRead = 0;

    async read(start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
        const results = await super.read(start, specification);
        this.rowsRead += results.length;
        return results;
    }

    async readAsIfSaved(staged: FactEnvelope[], start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
        const results = await super.readAsIfSaved(staged, start, specification);
        this.rowsRead += results.length;
        return results;
    }
}

function envelopesOf(...facts: {}[]): FactEnvelope[] {
    return facts.flatMap(fact => dehydrateFact(fact)).map(fact => ({ fact, signatures: [] }));
}

function referenceOf(fact: FactRecord): FactReference {
    return { type: fact.type, hash: fact.hash };
}

// A record built by hand, so that a test can give a fact a shape the model
// builder would not: a user with a second field, or a type the model omits.
function factRecord(type: string, fields: {}, predecessors: {}): FactRecord {
    return { type, fields, predecessors, hash: computeHash(fields, predecessors) };
}

describe("The keys an authorization rule permits", () => {
    describe("asked of the rule one key at a time", () => {
        const group = new Group("the group");
        const members = Array.from({ length: 20 }, (_, i) => new User(`member ${i}`));
        const outsider = new User("outsider");
        let store: CountingStore;
        let engine: AuthorizationEngine;
        let post: FactRecord;

        beforeEach(async () => {
            store = new CountingStore();
            await store.save(envelopesOf(group, outsider, ...members,
                ...members.map(member => new Member(group, member))));
            engine = new AuthorizationEngine(memberAuthorization(new AuthorizationRules(model)), store);
            post = dehydrateFact(new Post(group, "the post"))
                .find(fact => fact.type === Post.Type)!;
            store.rowsRead = 0;
        });

        it("reads one solution for a member, however many members there are", async () => {
            const results = await engine.authorizeFacts([{ fact: post, signatures: [] }],
                dehydrateFact(members[7]).pop()!);

            expect(results.map(r => r.verdict)).toEqual(["Accept"]);
            expect(store.rowsRead).toEqual(1);
        });

        it("reads no solution for a user the rule does not permit", async () => {
            const promise = engine.authorizeFacts([{ fact: post, signatures: [] }],
                dehydrateFact(outsider).pop()!);

            await expect(promise).rejects.toThrow();
            expect(store.rowsRead).toEqual(0);
        });

        it("reads one solution per key in question when several are available", async () => {
            // The caller is a member, and the envelope carries one more member's
            // signature and one outsider's.
            const results = await engine.authorizeFacts([{
                fact: post,
                signatures: [
                    { publicKey: members[3].publicKey, signature: "s" },
                    { publicKey: outsider.publicKey, signature: "s" }
                ]
            }], dehydrateFact(members[7]).pop()!);

            expect(results).toEqual([{
                fact: post,
                verdict: "Accept",
                newPublicKeys: [members[7].publicKey, members[3].publicKey]
            }]);
            // One solution for each of the two members, and none for the outsider.
            expect(store.rowsRead).toEqual(2);
        });
    });

    describe("a user fact that carries more than a public key", () => {
        // A rule that names a user by a predecessor path admits the holder of
        // that user's key. A fact of type Jinaga.User with a second field is a
        // different fact from the one the key stands for, so its presence as a
        // predecessor does not make its key holder a principal.
        function userRecord(fields: {}): FactRecord {
            return factRecord(User.Type, fields, {});
        }

        function blogRecord(creator: FactRecord): FactRecord {
            return factRecord("KL.Blog", { domain: "the domain" }, { creator: referenceOf(creator) });
        }

        const rules = AuthorizationRules.loadFromDescription(`authorization {
            (blog: KL.Blog) {
                u: Jinaga.User [ u = blog->creator: Jinaga.User ]
            } => u
        }`);

        async function populationFor(creator: FactRecord) {
            const blog = blogRecord(creator);
            const store = new MemoryStore();
            await store.save([{ fact: creator, signatures: [] }]);
            const envelopes: FactEnvelope[] = [
                { fact: creator, signatures: [] },
                { fact: blog, signatures: [] }
            ];
            return await rules.getAuthorizedPopulationForEnvelope(
                ["the key"], { fact: blog, signatures: [] }, envelopes, store);
        }

        it("admits the holder of the key when the user fact holds only that key", async () => {
            const population = await populationFor(userRecord({ publicKey: "the key" }));

            expect(population).toEqual({
                quantifier: "some",
                authorizedKeys: ["the key"]
            });
        });

        it("refuses the holder of the key when the user fact holds a second field", async () => {
            const population = await populationFor(userRecord({ publicKey: "the key", name: "Alice" }));

            expect(population).toEqual({ quantifier: "none" });
        });
    });

    describe("a rule that names a device", () => {
        // A Jinaga.Device has the same shape as a Jinaga.User, so the fact a key
        // stands for is of the type the rule projects, not always a user.
        const deviceKey = "the device key";
        const device = factRecord("Jinaga.Device", { publicKey: deviceKey }, {});
        const group = dehydrateFact(new Group("the group"))
            .find(fact => fact.type === Group.Type)!;
        const registration = factRecord("KL.Registration", {}, {
            group: referenceOf(group),
            device: referenceOf(device)
        });
        const post = dehydrateFact(new Post(new Group("the group"), "the post"))
            .find(fact => fact.type === Post.Type)!;
        const reading = factRecord("KL.Reading", { value: "7" }, {
            device: referenceOf(device)
        });

        async function populationFor(description: string, envelope: FactRecord, stored: FactRecord[], key: string) {
            const rules = AuthorizationRules.loadFromDescription(description);
            const store = new MemoryStore();
            await store.save(stored.map(fact => ({ fact, signatures: [] })));
            const envelopes: FactEnvelope[] = [...stored, envelope]
                .map(fact => ({ fact, signatures: [] }));
            return await rules.getAuthorizedPopulationForEnvelope(
                [key], { fact: envelope, signatures: [] }, envelopes, store);
        }

        // The rule walks a predecessor path to the device, so the split leaves
        // no tail and the references settle the question.
        const readingRule = `authorization {
            (reading: KL.Reading) {
                d: Jinaga.Device [ d = reading->device: Jinaga.Device ]
            } => d
        }`;

        // The rule reaches the device through a successor of the group, so the
        // tail binds it and the candidate device is pinned to that label.
        const postRule = `authorization {
            (post: KL.Post) {
                g: KL.Group [ g = post->group: KL.Group ]
                r: KL.Registration [ r->group: KL.Group = g ]
                d: Jinaga.Device [ d = r->device: Jinaga.Device ]
            } => d
        }`;

        it("admits the device the head walks to", async () => {
            const population = await populationFor(readingRule, reading, [device], deviceKey);

            expect(population).toEqual({
                quantifier: "some",
                authorizedKeys: [deviceKey]
            });
        });

        it("refuses another key against the device the head walks to", async () => {
            const population = await populationFor(readingRule, reading, [device], "another key");

            expect(population).toEqual({ quantifier: "none" });
        });

        it("admits the device the tail names", async () => {
            const population = await populationFor(postRule, post,
                [group, device, registration], deviceKey);

            expect(population).toEqual({
                quantifier: "some",
                authorizedKeys: [deviceKey]
            });
        });

        it("refuses another key against the device the tail names", async () => {
            const population = await populationFor(postRule, post,
                [group, device, registration], "another key");

            expect(population).toEqual({ quantifier: "none" });
        });
    });
});
