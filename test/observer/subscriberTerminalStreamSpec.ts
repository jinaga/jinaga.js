import { FactEnvelope, FactReference, FeedResponse, FeedsResponse, ForbiddenError, HttpError, MemoryStore, Specification, Trace } from "@src";
import { Network, NetworkManager } from "../../src/managers/NetworkManager";
import { Subscriber } from "../../src/observer/subscriber";

// Issue #503: a 401 or a 403 stops the feed stream, because the replicator will
// answer the same way again. `Subscriber` refreshes its connection on an
// interval, so "stops" has to hold there too: reopening a stream the connection
// deliberately stopped asks the same question every interval, for as long as
// the subscription is held.

const REFRESH_SECONDS = 90;

/** Answers the first stream with a response and every later one with a 403. */
class RefusingOnReconnectNetwork implements Network {
    streamCalls = 0;

    async feeds(): Promise<FeedsResponse> {
        return { feeds: ["feed-one"] };
    }

    async fetchFeed(_feed: string, bookmark: string): Promise<FeedResponse> {
        return { references: [], bookmark };
    }

    streamFeed(_feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>, onError: (err: Error) => void): () => void {
        this.streamCalls++;
        if (this.streamCalls === 1) {
            void onResponse([], bookmark);
        }
        else {
            // Reported from a later turn, as a connection reports it: the
            // stream has to be open before it can fail.
            void Promise.resolve().then(() =>
                onError(new ForbiddenError("Not authorized: the stream", "the stream")));
        }
        return () => { };
    }

    async load(_factReferences: FactReference[]): Promise<FactEnvelope[]> {
        return [];
    }

    async intersectForSubscribe(start: FactReference[], specification: Specification) {
        return [{ start, specification }];
    }
}

describe("Subscriber when a stream stops for good after the first answer (issue #503)", () => {
    Trace.off();

    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("reports the refusal once and stops refreshing the connection", async () => {
        const network = new RefusingOnReconnectNetwork();
        const store = new MemoryStore();
        const errors: Error[] = [];
        const subscriber = new Subscriber("feed-one", network, store, async () => { }, REFRESH_SECONDS,
            undefined, err => { errors.push(err); });

        subscriber.addRef();
        await subscriber.start();
        expect(network.streamCalls).toBe(1);

        // Three refresh intervals. The first reopens the stream and is refused;
        // the rest must not reopen it at all.
        await jest.advanceTimersByTimeAsync(REFRESH_SECONDS * 3000);

        expect(network.streamCalls).toBe(2);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(ForbiddenError);
        expect(jest.getTimerCount()).toBe(0);

        subscriber.stop();
    });
});

/** Answers every stream with a response, and lets the test fail the latest one. */
class ExpiringNetwork extends RefusingOnReconnectNetwork {
    opened = 0;
    closed = 0;
    fail: (err: Error) => void = () => { };

    streamFeed(_feed: string, bookmark: string, onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>, onError: (err: Error) => void): () => void {
        this.opened++;
        this.fail = onError;
        void onResponse([], bookmark);
        return () => { this.closed++; };
    }
}

describe("Subscribing again to a feed whose stream stopped (issue #503)", () => {
    Trace.off();

    const start: FactReference[] = [{ type: "Blog", hash: "blog" }];
    const specification: Specification = {
        given: [{ label: { name: "blog", type: "Blog" }, conditions: [] }],
        matches: [],
        projection: { type: "composite", components: [] }
    };

    it("opens a new stream while an earlier subscription still holds the feed", async () => {
        const network = new ExpiringNetwork();
        const manager = new NetworkManager(network, new MemoryStore(), async () => { });

        const first = await manager.subscribe(start, specification);
        network.fail(new HttpError("expired", 401, "expired"));
        const second = await manager.subscribe(start, specification);

        expect(network.opened).toBe(2);

        manager.unsubscribe(first.feeds);
        manager.unsubscribe(second.feeds);
        expect(network.closed).toBe(2);
    });
});
