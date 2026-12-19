import { FactReference, ProjectedResult, Specification, SpecificationParser, Trace } from "@src";
import { FactManager } from "../../src/managers/factManager";
import { CachedFeeds, DEFAULT_FEED_REFRESH_INTERVAL_SECONDS } from "../../src/managers/NetworkManager";
import { DistributionDeniedError } from "../../src/managers/distributionDiagnostic";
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

type Answer = Promise<CachedFeeds>;

class RecordingFactManager {
    readonly timeouts: (number | undefined)[] = [];
    readonly listeners = new Set<{ onResult: (results: ProjectedResult[]) => Promise<void> }>();
    added = 0;
    private readonly answers: Answer[] = [];

    answerWith(answer: Answer) {
        this.answers.push(answer);
    }

    subscribe(start: FactReference[], specification: Specification, feedTimeoutMs?: number): Answer {
        this.timeouts.push(feedTimeoutMs);
        return this.answers.shift() ?? Promise.resolve({ feeds: ["feed"], decisions: [] });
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

/**
 * A refusal: an answer the network will repeat for this reader, so the
 * subscription stops asking (issue #503).
 */
function refusal(): Answer {
    const answer: Answer = Promise.reject(new DistributionDeniedError([{
        operation: 'subscribe',
        specification: 'share',
        decision: 'denied',
        code: 'no-matching-rule',
        reactive: false,
        reason: 'No rule covers this specification.'
    }]));
    answer.catch(() => { });
    return answer;
}

/** A request whose outcome the test controls, settled by the returned function. */
function deferred(): { answer: Answer, fail: () => void } {
    let fail: () => void = () => { };
    const answer: Answer = new Promise((_, reject) => {
        fail = () => reject(new FeedTimeoutError("Timed out after 10 ms", 10));
    });
    answer.catch(() => { });
    return { answer, fail };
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

    it("asks again for a wake-up in the tick right after a failed request settles", async () => {
        const factManager = new RecordingFactManager();
        const { answer, fail } = deferred();
        factManager.answerWith(answer);
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription, subscribed } = waking(factManager);

        const opened = subscription.open();
        // Reacts to the same settlement the request loop awaits, after it.
        const woke = answer.catch(() => factManager.name());
        fail();
        await expect(opened).rejects.toThrow(FeedTimeoutError);
        await woke;

        expect(factManager.timeouts).toHaveLength(2);
        expect(subscribed).toEqual([["feed"]]);
        subscription.stop();
    });

    // A wake-up joins the request in flight rather than opening a second one
    // beside it, so two facts naming the reader cannot register the same feeds
    // twice.
    it("starts no second request for a wake-up that arrives while one is in flight", async () => {
        const factManager = new RecordingFactManager();
        const { answer, fail } = deferred();
        factManager.answerWith(answer);
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription, subscribed } = waking(factManager);

        const opened = subscription.open();
        const woke = factManager.name();
        expect(factManager.timeouts).toHaveLength(1);
        fail();
        await expect(opened).rejects.toThrow(FeedTimeoutError);
        await woke;

        expect(factManager.timeouts).toHaveLength(1);
        expect(subscribed).toEqual([]);
        subscription.stop();
    });

    it("bounds every request by the subscription's feed timeout, a wake-up's included", async () => {
        const factManager = new RecordingFactManager();
        factManager.answerWith(timedOut());
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription } = waking(factManager, 5000);

        await expect(subscription.open()).rejects.toThrow(FeedTimeoutError);
        await factManager.name();

        expect(factManager.timeouts).toEqual([5000, 5000]);
        subscription.stop();
    });

    it("drops its listeners once the network accepts", async () => {
        const factManager = new RecordingFactManager();
        factManager.answerWith(timedOut());
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription } = waking(factManager);

        await expect(subscription.open()).rejects.toThrow(FeedTimeoutError);
        expect(factManager.added).toBeGreaterThan(0);
        expect(factManager.listeners.size).toBe(factManager.added);
        await factManager.name();

        expect(factManager.listeners.size).toBe(0);
        subscription.stop();
    });

    // A reactive reader is registered rather than refused, so the first request
    // normally succeeds and nothing waits (issue #503).
    it("holds its feeds from the first request, with no wake-up needed", async () => {
        const factManager = new RecordingFactManager();
        factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
        const { subscription, subscribed } = waking(factManager);

        await subscription.open();

        expect(factManager.timeouts).toHaveLength(1);
        expect(subscribed).toEqual([["feed"]]);
        expect(factManager.listeners.size).toBe(0);
        subscription.stop();
    });

    // A refusal is an answer the network will repeat for this reader, so the
    // subscription reports it to its caller and stops asking (issue #503).
    // Before this it was read as the answer the subscription was waiting on,
    // which left a reader no rule will ever name asking forever.
    describe("when the network refuses", () => {
        it("reports the refusal to the caller that opened it", async () => {
            const factManager = new RecordingFactManager();
            factManager.answerWith(refusal());
            const { subscription, subscribed } = waking(factManager);

            await expect(subscription.open()).rejects.toThrow(DistributionDeniedError);

            expect(subscribed).toEqual([]);
            subscription.stop();
        });

        it("stops asking, so naming the reader asks nothing more", async () => {
            const factManager = new RecordingFactManager();
            factManager.answerWith(refusal());
            const { subscription } = waking(factManager);

            await expect(subscription.open()).rejects.toThrow(DistributionDeniedError);
            expect(factManager.listeners.size).toBe(0);
            await factManager.name();

            expect(factManager.timeouts).toHaveLength(1);
            subscription.stop();
        });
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
            factManager.answerWith(timedOut());
            factManager.answerWith(timedOut());
            factManager.answerWith(Promise.resolve({ feeds: ["feed"], decisions: [] }));
            const { subscription, subscribed } = waking(factManager, 10);

            await expect(subscription.open()).rejects.toThrow(FeedTimeoutError);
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
            factManager.answerWith(timedOut());
            factManager.answerWith(timedOut());
            const { subscription } = waking(factManager, 10);

            await expect(subscription.open()).rejects.toThrow(FeedTimeoutError);
            await factManager.name();
            subscription.stop();
            await jest.advanceTimersByTimeAsync(DEFAULT_FEED_REFRESH_INTERVAL_SECONDS * 2000);

            expect(factManager.timeouts).toHaveLength(2);
            expect(jest.getTimerCount()).toBe(0);
        });
    });
});
