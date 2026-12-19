import { HttpError, isStreamTermination } from "../http/errors";
import { Network } from "../managers/NetworkManager";
import { Storage, FactEnvelope, FactReference, saveAndNotify, takeBookmark } from "../storage";
import { Trace } from "../util/trace";

export class Subscriber {
  private refCount: number = 0;
  private bookmark: string = "";
  private resolved: boolean = false;
  private disconnect: (() => void) | undefined;
  private timer: NodeJS.Timer | undefined;
  private reject: ((reason?: any) => void) | undefined;
  private reregistering: boolean = false;
  /**
   * The stream reported an answer the replicator will repeat, so it stopped
   * for good (issue #503). The refresh interval must not reopen it: a
   * connection the replicator refused answers the same way every interval.
   * A new subscription to the feed does reopen it, because the reader may have
   * logged in again since.
   */
  private terminal: boolean = false;

  constructor(
    private readonly feed: string,
    private readonly network: Network,
    private readonly store: Storage,
    private readonly notifyFactsAdded: (envelopes: FactEnvelope[]) => Promise<void>,
    private readonly refreshIntervalSeconds: number,
    /**
     * Ask the owner to register this feed with the replicator again, because
     * the replicator says it no longer holds it (issue #243). Optional so a
     * Subscriber can still be constructed without one; a subscription that has
     * no way to re-register simply keeps its old retry behavior.
     */
    private readonly reregisterFeed?: () => Promise<void>,
    /**
     * Report a stream that stopped for good to the application, once this
     * subscription has already delivered an answer (issue #503). Before the
     * first answer the failure rejects `start()` instead, which is the caller
     * that is still waiting on it; after it there is no such caller, so the
     * error would otherwise be logged and nothing more.
     */
    private readonly reportError?: (err: Error) => void
  ) {}

  /**
   * Count one more holder, and report whether the caller has to `start()` the
   * stream: it is the first holder, or the stream stopped for good while
   * earlier holders still held the feed.
   */
  addRef() {
    this.refCount++;
    return this.refCount === 1 || this.terminal;
  }

  release() {
    this.refCount--;
    return this.refCount === 0;
  }

  async start(): Promise<void> {
    // Cleared before the first await, so that a second caller arriving while
    // this one restarts a stopped stream does not start it again.
    this.stopStreaming();
    this.terminal = false;
    this.bookmark = await this.store.loadBookmark(this.feed);
    try {
      await new Promise<void>((resolve, reject) => {
        this.resolved = false;
        this.reject = reject;
        // Refresh the connection at the configured interval.
        this.disconnect = this.connectToFeed(resolve, reject);
        this.timer = setInterval(() => {
          // A terminal answer can arrive before the timer it stops is
          // assigned, so the guard is here as well as in `stopStreaming`.
          if (this.terminal) {
            return;
          }
          if (this.disconnect) {
            this.disconnect();
          }
          this.disconnect = this.connectToFeed(resolve, reject);
        }, this.refreshIntervalSeconds * 1000);
      });
    } finally {
      // Clear the reject reference so we don't hold a closure after start() settles.
      this.reject = undefined;
    }
  }

  stop() {
    this.stopStreaming();
    // If the start() promise is still pending (no successful response yet),
    // reject it so the awaiting caller is not permanently suspended.
    if (!this.resolved && this.reject) {
      this.reject(new Error('Subscriber stopped before first successful connection'));
      this.reject = undefined;
    }
  }

  /**
   * Stop streaming this feed, leaving `start()` to be settled by the caller.
   * `stop()` releases the subscription this way, and a terminal answer takes
   * the same path with the real error in hand.
   */
  private stopStreaming() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.disconnect) {
      this.disconnect();
      this.disconnect = undefined;
    }
  }

  private connectToFeed(resolve: (value: void | PromiseLike<void>) => void, reject: (reason?: any) => void) {
    return this.network.streamFeed(this.feed, this.bookmark, async (factReferences, nextBookmark) => {
      const knownFactReferences: FactReference[] = await this.store.whichExist(factReferences);
      const unknownFactReferences: FactReference[] = factReferences.filter(fr => !knownFactReferences.includes(fr));
      if (unknownFactReferences.length > 0) {
        const graph = await this.network.load(unknownFactReferences);
        // The graph is a predecessor closure, so it carries facts this store
        // already holds; notify only what the save reports as added
        // (issue #337). The bookmark advances afterwards, and it advances
        // whether or not anything was added: a response of entirely known
        // facts is still a response this subscription has processed.
        await saveAndNotify(this.store, graph, added => this.notifyFactsAdded(added));
        await this.store.saveBookmark(this.feed, nextBookmark);
        this.bookmark = nextBookmark;
      } else {
        // Treat empty-reference responses as bookmark advance from WS graph
        // transport, by the rule `takeBookmark` states for every transport
        // path (issue #482).
        this.bookmark = await takeBookmark(this.store, this.feed, this.bookmark, nextBookmark);
      }
      if (!this.resolved) {
        this.resolved = true;
        resolve();
      }
    }, err => {
      // Do not reject on errors to allow FetchConnection's retry logic to work.
      // The promise will resolve when the first successful data is received.
      // Don't log AbortError as it's expected during periodic reconnection.
      if (err.name !== 'AbortError') {
        Trace.warn(`Subscriber connection error: ${err}`);
      }
      // A 404 on GET /feeds/:hash is the replicator's documented way of saying
      // the route is known but the registration is gone -- it restarted, or a
      // policy reload rebuilt its feed cache. Retrying the same URL can never
      // fix that, so ask the owner to register the feed again (issue #243).
      // Before this the subscription just retried forever and went quiet: the
      // one path that re-registered was start()'s promise rejecting, which
      // only happens before the first delivery ever arrives, so a subscription
      // that had been running a while could never take it.
      if (err instanceof HttpError && err.statusCode === 404) {
        this.reregister();
        return;
      }
      // The stream stops on a refusal and on an authentication challenge it
      // could not cure, so there is no retry left to wait for (issue #503).
      // Logging it and returning, as every other error here is, left
      // `subscribe` never settling when the refusal came before the first
      // answer, and told the application nothing when it came after.
      if (err instanceof HttpError && isStreamTermination(err.statusCode)) {
        // The refresh interval would otherwise reopen the stream and collect
        // the same answer every interval, which is the unbounded retry this
        // change exists to end, moved one layer up.
        this.terminal = true;
        this.stopStreaming();
        if (!this.resolved && this.reject) {
          const reject = this.reject;
          this.reject = undefined;
          reject(err);
        }
        else if (this.reportError) {
          this.reportError(err);
        }
      }
    }, this.refreshIntervalSeconds);
  }

  /**
   * Re-register this feed, at most once at a time. Every attempt in the
   * stream's backoff loop reports the same 404, so an unguarded call here
   * would turn one lost registration into a POST storm.
   */
  private reregister() {
    if (this.reregistering || !this.reregisterFeed) {
      return;
    }
    this.reregistering = true;
    this.reregisterFeed()
      .catch(err => {
        Trace.warn(`Could not re-register feed ${this.feed}: ${err}`);
      })
      .then(() => {
        this.reregistering = false;
      });
  }
}