import { FactReference, ProjectedResult, Specification, SpecificationParser, Trace } from "@src";
import { FactManager } from "../../src/managers/factManager";
import { CachedFeeds, DEFAULT_FEED_REFRESH_INTERVAL_SECONDS } from "../../src/managers/NetworkManager";
import { FeedTimeoutError } from "../../src/util/errors";
import { WakingSubscription } from "../../src/observer/waking-subscription";

// The request loop of a subscription waiting for a rule to name its reader.
// Driven through a recording FactManager, because the moments these tests pin
// -- a wake-up landing in the same tick that settles a request -- cannot be
// placed deterministically through a whole replica.

function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

const userQuery = parse(`
    (g: Group) {
        m: Member [
            m->group: Group = g
        ]
        u: Jinaga.User [
            u = m->user: Jinaga.User
        ]
    } => u`);
const ownSpecification = parse(`
    (g: Group) {
        d: Document [
            d->group: Group = g
        ]
    } => d`);
const group: FactReference = { type: "Group", hash: "group" };
const reader: FactReference = { type: "Jinaga.User", hash: "reader" };
const namesReader: ProjectedResult[] = [{ tuple: { g: group, u: reader }, result: null }];

type Answer = Promise<CachedFeeds | null>;

class RecordingFactManager {
    readonly timeouts: (number | undefined)[] = [];
    readonly listeners = new Set<{ onResult: (results: ProjectedResult[]) => Promise<void> }>();
    added = 0;
    private readonly answers: Answer[] = [];

    answerWith(answer: Answer) {
        this.answers.push(answer);
    }

    subscribeUnlessRefused(start: FactReference[], specification: Specification, feedTimeoutMs?: number): Answer {
        this.timeouts.push(feedTimeoutMs);
        return this.answers.shift() ?? Promise.resolve(null);
    }

    addInverseListener(inverse: Specification, givenRefs: FactReference[], onResult: (results: ProjectedResult[]) => Promise<void>) {
        this.added++;
        const listener = { onResult };
        this.listeners.add(listener);
        return listener;
    }

    removeInverseListener(listener: { onResult: (results: ProjectedResult[]) => Promise<void> }) {
        this.listeners.delete(listener);
    }

    unsubscribe() { }

    /** Report the reader named, as every listener's read would. */
    async name() {
        await Promise.all(Array.from(this.listeners).map(listener => listener.onResult(namesReader)));
    }
}

/** A request the feed timeout cut short, handled so it is not reported as unhandled before it is read. */
function timedOut(): Answer {
    const answer: Answer = Promise.reject(new FeedTimeoutError("Timed out after 10 ms", 10));
    answer.catch(() => { });
    return answer;
}

function waking(factManager: RecordingFactManager, feedTimeoutMs?: number) {
    const subscribed: string[][] = [];
    const subscription = new WakingSubscription(
        factManager as unknown as FactManager, [group], ownSpecification,
        [{ start: [group, reader], specification: ownSpecification, userQuery: { start: [group], specification: userQuery } }],
        feedTimeoutMs,
        feeds => { subscribed.push(feeds); });
    return { subscription, subscribed };
}

describe("WakingSubscription", () => {
    Trace.off();

    it("asks again for a wake-up in the tick right after a refusal settles", async () => {
        const factManager = new RecordingFactManager();
        let refuse: () => void = () => { };
        const refusal: Answer = new Promise(resolve => { refuse = () => resolve(null); });
        factManager.answerWith(refusal);
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription, subscribed } = waking(factManager);

        const opened = subscription.open();
        // Reacts to the same settlement the request loop awaits, after it.
        const woke = refusal.then(() => factManager.name());
        refuse();
        await opened;
        await woke;

        expect(factManager.timeouts).toHaveLength(2);
        expect(subscribed).toEqual([["feed"]]);
        subscription.stop();
    });

    it("asks again for a wake-up that arrives while a request is in flight", async () => {
        const factManager = new RecordingFactManager();
        let refuse: () => void = () => { };
        factManager.answerWith(new Promise(resolve => { refuse = () => resolve(null); }));
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription, subscribed } = waking(factManager);

        const opened = subscription.open();
        const woke = factManager.name();
        refuse();
        await opened;
        await woke;

        expect(factManager.timeouts).toHaveLength(2);
        expect(subscribed).toEqual([["feed"]]);
        subscription.stop();
    });

    it("bounds every request by the subscription's feed timeout, a wake-up's included", async () => {
        const factManager = new RecordingFactManager();
        factManager.answerWith(Promise.resolve(null));
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription } = waking(factManager, 5000);

        await subscription.open();
        await factManager.name();

        expect(factManager.timeouts).toEqual([5000, 5000]);
        subscription.stop();
    });

    it("drops its listeners once the network accepts", async () => {
        const factManager = new RecordingFactManager();
        factManager.answerWith(Promise.resolve(null));
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription } = waking(factManager);

        await subscription.open();
        expect(factManager.added).toBeGreaterThan(0);
        expect(factManager.listeners.size).toBe(factManager.added);
        await factManager.name();

        expect(factManager.listeners.size).toBe(0);
        subscription.stop();
    });

    describe("after a wake-up's request fails", () => {
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        it("retries, because the wake-up will not fire again", async () => {
            const factManager = new RecordingFactManager();
            factManager.answerWith(Promise.resolve(null));
            factManager.answerWith(timedOut());
            factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
            const { subscription, subscribed } = waking(factManager, 10);

            await subscription.open();
            await factManager.name();
            expect(factManager.timeouts).toHaveLength(2);
            expect(subscribed).toEqual([]);

            // The waits back off to the feed refresh interval at most.
            await jest.advanceTimersByTimeAsync(DEFAULT_FEED_REFRESH_INTERVAL_SECONDS * 2000);

            expect(factManager.timeouts).toEqual([10, 10, 10]);
            expect(subscribed).toEqual([["feed"]]);
            subscription.stop();
        });

        it("stops retrying when stopped", async () => {
            const factManager = new RecordingFactManager();
            factManager.answerWith(Promise.resolve(null));
            factManager.answerWith(timedOut());
            const { subscription } = waking(factManager, 10);

            await subscription.open();
            await factManager.name();
            subscription.stop();
            await jest.advanceTimersByTimeAsync(DEFAULT_FEED_REFRESH_INTERVAL_SECONDS * 2000);

            expect(factManager.timeouts).toHaveLength(2);
            expect(jest.getTimerCount()).toBe(0);
        });
    });
});
