import { Authentication } from './authentication/authentication';
import { AuthenticationTest } from './authentication/authentication-test';
import { AuthorizationRules } from './authorization/authorizationRules';
import { DistributionEngine } from './distribution/distribution-engine';
import { DistributionRules } from './distribution/distribution-rules';
import { dehydrateFact, Dehydration } from './fact/hydrate';
import { Fork } from './fork/fork';
import { PassThroughFork } from './fork/pass-through-fork';
import { ProgressNotifier } from './fork/progress';
import { SyncStatusNotifier } from './http/web-client';
import { Jinaga } from './jinaga';
import { FactManager } from './managers/factManager';
import { Network, NetworkDistribution, NetworkNoOp } from './managers/NetworkManager';
import { MemoryStore } from './memory/memory-store';
import { ObservableSource } from './observable/observable';
import { PurgeConditions } from "./purge/purgeConditions";
import { Model } from './specification/model';
import { Specification } from "./specification/specification";
import { FactEnvelope, FactReference, Storage } from './storage';
import { Trace } from './util/trace';

export type JinagaTestConfig = {
  model?: Model,
  authorization?: (a: AuthorizationRules) => AuthorizationRules,
  distribution?: (d: DistributionRules) => DistributionRules,
  user?: {},
  device?: {},
  initialState?: {}[],
  purgeConditions?: (p: PurgeConditions) => PurgeConditions,
  feedRefreshIntervalSeconds?: number,
  /**
   * Maximum milliseconds to wait for a single watch or subscribe callback to
   * settle before continuing without it (issue #246). Set to 0 to wait
   * indefinitely. Defaults to `DEFAULT_LISTENER_TIMEOUT_MS`.
   */
  listenerTimeoutMs?: number,
  /**
   * Produces the store that backs the test instance. Defaults to a new
   * `MemoryStore`. Supply a factory to run a `JinagaTest`-based suite against
   * another implementation of `Storage`, the way the storage conformance kit
   * runs one suite against several stores (issue #252).
   *
   * Supplying this together with a non-empty `initialState` requires
   * `createAsync`, because `create` cannot await the save; `create` refuses
   * the combination rather than dropping the result (issue #274). `create`
   * still accepts the factory on its own, for a suite that seeds its facts
   * through the instance.
   *
   * The factory itself is synchronous, unlike the conformance kit's
   * `StorageFactory`, because `create` is synchronous and both entry points
   * read this one field. Asynchronous *construction* is not the same thing as
   * asynchronous writes: `MemoryStore` and `IndexedDBStore` are both built
   * synchronously and defer their work to their methods.
   */
  store?: () => Storage
}

export class JinagaTest {
  static create(config: JinagaTestConfig) {
    // `create` cannot await the save, so a supplied store carrying initial
    // state is a misuse (issue #274): a store whose writes complete
    // asynchronously returns an instance that does not hold the state yet, and
    // a save that fails is detached from this call site — an unhandled
    // rejection, or a failure Jest attributes to whichever test the microtask
    // lands in. Refuse it here, where the caller can see it. The factory is
    // opt-in as of issue #252, so no caller predating it is affected.
    //
    // Only where the supplied store is the one that receives the seed. With
    // distribution rules the seed goes to the replicator's own `MemoryStore`,
    // which applies writes synchronously, and the supplied store receives none
    // of it (issue #230), so there is nothing here for `create` to get wrong.
    // Resolved before the factory runs, so a refusal builds no store.
    const replicatorStore = this.createReplicatorStore(config);
    if (config.store && !replicatorStore && config.initialState && config.initialState.length > 0) {
      throw new Error("JinagaTest.create cannot save initial state into a store from the `store` factory, because it does not await the save. Use JinagaTest.createAsync instead.");
    }
    const store = this.createStore(config);
    // The initial state is saved without awaiting, so it is readable on return
    // only for a store that applies writes synchronously, as `MemoryStore`
    // does. `createAsync` is the entry point for any store that does not.
    //
    // What reaches the save from here is the default `MemoryStore`, or a
    // supplied store with an empty `initialState`. A rejection from either
    // should not happen, but must not escape as an unhandled rejection, so
    // report it. A *synchronous* throw is untouched: `saveInitialState` is not
    // `async`, so it propagates out of `create` before there is a promise to
    // attach this handler to.
    this.saveInitialState(config, replicatorStore ?? store).catch(error => Trace.error(error));
    return this.assemble(config, store, replicatorStore);
  }

  /**
   * Creates a test instance, awaiting the initial state before returning.
   * Use this whenever `config.store` produces a store whose `save` completes
   * asynchronously.
   */
  static async createAsync(config: JinagaTestConfig): Promise<Jinaga> {
    const store = this.createStore(config);
    const replicatorStore = this.createReplicatorStore(config);
    await this.saveInitialState(config, replicatorStore ?? store);
    return this.assemble(config, store, replicatorStore);
  }

  private static createStore(config: JinagaTestConfig): Storage {
    return config.store ? config.store() : new MemoryStore();
  }

  /**
   * The simulated replicator's own graph, or `null` when there is no
   * replicator to simulate (issue #230).
   *
   * With distribution rules set the harness is two peers, so the seeded facts
   * belong to the replicator: the test client starts with none of them and
   * holds only the facts it saves and the facts an authorized feed delivers.
   * That is what lets a test say what a deployed client receives, rather than
   * reading facts the rules withhold out of a store that is both peers' at
   * once.
   *
   * Without distribution rules nothing changes: the seeded facts are the test
   * client's own, and `config.store` backs the only graph there is.
   */
  private static createReplicatorStore(config: JinagaTestConfig): Storage | null {
    return config.distribution ? new MemoryStore() : null;
  }

  private static assemble(config: JinagaTestConfig, store: Storage, replicatorStore: Storage | null) {
    const observableSource = new ObservableSource(store, {
      listenerTimeoutMs: config.listenerTimeoutMs
    });
    const syncStatusNotifier = new SyncStatusNotifier();
    const authentication = this.createAuthentication(config, store);
    const network = this.createNetwork(config, replicatorStore ?? store);
    const fork = this.createFork(store, network);
    const purgeConditions = this.createPurgeConditions(config);
    const factManager = new FactManager(fork, observableSource, store, network, purgeConditions, config.feedRefreshIntervalSeconds);
    return new Jinaga(authentication, factManager, syncStatusNotifier);
  }

  /**
   * The channel from the test client to its one peer.
   *
   * With a simulated replicator the fork is what carries a saved fact to it,
   * exactly as a deployed client's fork sends to a replicator (issue #230).
   * `FactManager` calls it with the envelopes the client's own authorization
   * check accepted, so a fact the rules refuse never reaches the replicator,
   * and one they accept is there for every later feed and for the rules' user
   * queries. With no replicator there is nowhere to send, which is what
   * `PassThroughFork` says.
   */
  private static createFork(store: Storage, network: Network): Fork {
    if (network instanceof NetworkDistribution) {
      return new ReplicatorFork(store, network);
    }
    return new PassThroughFork(store);
  }

  // Deliberately not `async`. `create` calls this without awaiting, so an
  // async body would convert every synchronous throw in it — a malformed fact
  // out of `dehydrate`, or a store whose `save` throws before returning —
  // into a rejected promise that `create` drops. That would turn a clear
  // synchronous failure into an unhandled rejection, on the default
  // `MemoryStore` path as much as any other. Returning the promise instead
  // keeps those throws propagating out of `create` as they always have.
  static saveInitialState(config: JinagaTestConfig, store: Storage): Promise<void> {
    if (config.initialState) {
      const dehydrate = new Dehydration();
      config.initialState.forEach(obj => dehydrate.dehydrate(obj));
      return store.save(dehydrate.factRecords().map(f => <FactEnvelope>{
        fact: f,
        signatures: []
      })).then(() => { });
    }
    return Promise.resolve();
  }

  static createAuthentication(config: JinagaTestConfig, store: Storage): Authentication {
    const authorizationRules = config.authorization ?
      config.authorization(new AuthorizationRules(config.model)) : null;
    const userFact = JinagaTest.getUserFact(config);
    const deviceFact = JinagaTest.getDeviceFact(config);
    
    return new AuthenticationTest(store, authorizationRules, userFact, deviceFact);
  }

  /**
   * Build the network the test client talks to. `store` is the graph the
   * simulated replicator answers from, which is its own rather than the
   * client's whenever there are distribution rules (issue #230).
   */
  static createNetwork(config: JinagaTestConfig, store: Storage): Network {
    if (config.distribution) {
      const distributionRules = config.distribution(new DistributionRules([]));
      const distributionEngine = new DistributionEngine(distributionRules, store, true);
      return new NetworkDistribution(distributionEngine, this.getUserFact(config), store);
    }
    else {
      return new NetworkNoOp();
    }
  }

  static createPurgeConditions(config: JinagaTestConfig): Specification[] {
    if (config.purgeConditions) {
      return config.purgeConditions(new PurgeConditions([])).specifications;
    }
    else {
      return [];
    }
  }

  private static getUserFact(config: JinagaTestConfig) {
    return config.user ? dehydrateFact(config.user)[0] : null;
  }

  private static getDeviceFact(config: JinagaTestConfig) {
    return config.device ? dehydrateFact(config.device)[0] : null;
  }
}

/**
 * Sends what the test client saves to the simulated replicator (issue #230).
 *
 * `TransientFork` is the same shape over HTTP: the fork is the one channel a
 * client has to its peer, so a save goes out through it and a load that the
 * client's own graph cannot answer is what the feeds are for.
 */
class ReplicatorFork implements Fork {
  private readonly progress = new ProgressNotifier();

  constructor(
    private readonly storage: Storage,
    private readonly replicator: NetworkDistribution
  ) { }

  async close(): Promise<void> {
  }

  async save(envelopes: FactEnvelope[]): Promise<void> {
    await this.replicator.receive(envelopes);
    // The send is awaited, so nothing is ever left waiting (issue #306).
    this.progress.notify(0);
  }

  onProgress(listener: (count: number) => void): () => void {
    return this.progress.onProgress(listener);
  }

  load(references: FactReference[]): Promise<FactEnvelope[]> {
    return this.storage.load(references);
  }

  async processQueueNow(): Promise<void> {
  }
}
