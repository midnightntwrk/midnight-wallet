// This file is part of MIDNIGHT-WALLET-SDK.
// Copyright (C) Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
// http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import * as ledger from '@midnightntwrk/ledger-v10';
import { InMemoryTransactionHistoryStorage, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { StateChange, VersionChangeType } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import {
  Chunk,
  Clock,
  Deferred,
  Duration,
  Array as EArray,
  Effect,
  Exit,
  Fiber,
  Option,
  Random,
  Ref,
  Scope,
  Stream,
  SubscriptionRef,
  TestClock,
  TestContext,
} from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDefaultCoinsAndBalancesCapability } from '../CoinsAndBalances.js';
import { CoreWallet } from '../CoreWallet.js';
import { drainHistory, historyOwedBy, historyChangeTrait } from '../HistoryDrain.js';
import { makeDefaultKeysCapability } from '../Keys.js';
import { RunningV3Variant } from '../RunningV3Variant.js';
import { makeDefaultV2SerializationCapability } from '../Serialization.js';
import { type ChangesResult, type SyncCapability } from '../Sync.js';
import { makeDefaultTransactingCapability } from '../Transacting.js';
import {
  type HistoryChange,
  makeDefaultTransactionHistoryService,
  ShieldedTransactionHistoryEntrySchema,
  type TransactionDetails,
  type TransactionHistoryService,
} from '../TransactionHistory.js';
import { type DefaultV3Configuration, V3Builder } from '../V3Builder.js';
import { type BlocklessFinalizedEntryError, TransactionHistoryError } from '../WalletError.js';

const networkId = NetworkId.NetworkId.Undeployed;

/** A sync update in this harness is the changes it carries, which the fake sync capability below reports as they are. */
type FakeSyncUpdate = readonly ledger.ZswapStateChanges[];

/** A transaction hash: 64 hex digits, as the ledger expects one. */
const txHash = (n: number): string => n.toString(16).padStart(64, '0');

const token = ledger.shieldedToken().raw;

/** One unit of the shielded token received, as the ledger reports a coin. */
const coinOf = (nonce: string, mtIndex = 0n): ledger.QualifiedShieldedCoinInfo => ({
  type: token,
  nonce,
  value: 1n,
  mt_index: mtIndex,
});

/** The changes sync reports for `source`: by default, one coin received whose nonce is the transaction's hash. */
const changeOf = (
  source: string,
  receivedCoins: readonly ledger.QualifiedShieldedCoinInfo[] = [coinOf(source)],
): ledger.ZswapStateChanges => ({ source, receivedCoins: [...receivedCoins], spentCoins: [] });

/** A sync update paying each of `sources` one coin. */
const paying = (...sources: readonly string[]): FakeSyncUpdate => sources.map((source) => changeOf(source));

/** The section the wallet owes for `changes`, applied at protocol version 1. */
const owedFor = (changes: ledger.ZswapStateChanges): HistoryChange => ({
  hash: changes.source,
  protocolVersion: 1,
  shielded: {
    receivedCoins: changes.receivedCoins.map(({ mt_index, ...coin }) => ({ ...coin, mtIndex: mt_index })),
    spentCoins: [],
  },
});

/** The section the wallet owes for a payment of one coin to `source`. */
const owedForPayment = (source: string): HistoryChange => owedFor(changeOf(source));

// Each update moves the cursor one step, so a state that has applied it can be told from one that has not.
const fakeSyncCapability: SyncCapability<CoreWallet, FakeSyncUpdate, ChangesResult> = {
  applyUpdate: (state, changes) => [
    CoreWallet.updateProgress(state, { appliedIndex: state.progress.appliedIndex + 1n }),
    { changes: [...changes], protocolVersion: 1 },
  ],
};

const detailsOf = (hash: string): TransactionDetails => ({
  hash,
  block: { hash: 'block-hash', height: 1, timestamp: 1_700_000_000 },
  status: 'SUCCESS',
  identifiers: [],
});

/** A history service that answers every lookup and records nothing. */
const quietHistory: TransactionHistoryService = {
  getTransactionDetails: (hash) => Effect.succeed(detailsOf(hash)),
  put: () => Effect.void,
};

/** One call a history service received, and when. */
type HistoryCall = Readonly<{
  kind: 'lookUp' | 'write' | 'put';
  hash: string;
  at: number;
  written?: HistoryChange;
  handed?: ledger.ZswapStateChanges;
  metadata?: TransactionDetails;
  protocolVersion?: number;
}>;

type HistoryBehaviour = Readonly<{
  lookUp?: (hash: string) => Effect.Effect<void, TransactionHistoryError | BlocklessFinalizedEntryError>;
  write?: (change: HistoryChange) => Effect.Effect<void, TransactionHistoryError>;
}>;

/**
 * A history service recording each call as it starts, with when on the clock; `behaviour` can hold or fail a lookup or
 * a write. `withWrite` offers `write`; `putOnly` offers only the deprecated `put`, as a service written before
 * `write`.
 */
const recordingHistory = (behaviour: HistoryBehaviour = {}) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<readonly HistoryCall[]>([]);
    const record = (call: Omit<HistoryCall, 'at'>) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((at) => Ref.update(calls, EArray.append({ ...call, at }))));
    const callsOf = (kind: HistoryCall['kind']) =>
      Ref.get(calls).pipe(Effect.map(EArray.filter((call) => call.kind === kind)));
    const getTransactionDetails = (hash: string) =>
      record({ kind: 'lookUp', hash }).pipe(
        Effect.zipRight(behaviour.lookUp?.(hash) ?? Effect.void),
        Effect.as(detailsOf(hash)),
      );
    const put = (changes: ledger.ZswapStateChanges, metadata: TransactionDetails, protocolVersion: number) =>
      record({ kind: 'put', hash: changes.source, handed: changes, metadata, protocolVersion });
    const withWrite: TransactionHistoryService = {
      getTransactionDetails,
      write: (change) =>
        record({ kind: 'write', hash: change.hash, written: change }).pipe(
          Effect.zipRight(behaviour.write?.(change) ?? Effect.void),
        ),
      put,
    };
    const putOnly: TransactionHistoryService = { getTransactionDetails, put };
    return { withWrite, putOnly, lookUps: callsOf('lookUp'), writes: callsOf('write'), puts: callsOf('put') };
  });

/** A gate a test opens; it opens by itself when the test's scope closes, so a failed assertion cannot hang the test. */
const gate = () => Effect.acquireRelease(Deferred.make<void>(), (opened) => Deferred.succeed(opened, undefined));

const temporarily = (message: string) =>
  new TransactionHistoryError({ message, cause: new ServerError({ message: 'HTTP 503: Service Unavailable' }) });

const refusing = (message: string) =>
  new TransactionHistoryError({ message, cause: new ClientError({ message: 'HTTP 400: Bad Request' }) });

const fullRange = ProtocolVersion.makeRange(ProtocolVersion.MinSupportedVersion, ProtocolVersion.MaxSupportedVersion);

const emptyWallet = (): CoreWallet =>
  CoreWallet.init(new ledger.ZswapLocalState(), ledger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 1)), networkId);

const owedHashes = (wallet: CoreWallet): readonly string[] => historyOwedBy(wallet).map((owed) => owed.hash);

/** Seconds between consecutive calls. */
const gapsBetween = (calls: readonly HistoryCall[]): readonly number[] =>
  EArray.zipWith(EArray.drop(calls, 1), calls, (later, earlier) => (later.at - earlier.at) / 1000);

const letItRun = TestClock.adjust(Duration.zero);

const runTest = <A, E>(program: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestContext.TestContext)));

const variantContextOf = (
  updates: Stream.Stream<FakeSyncUpdate>,
  transactionHistoryService: TransactionHistoryService,
): RunningV3Variant.Context<string, FakeSyncUpdate, ledger.FinalizedTransaction, null> => {
  const coinsAndBalancesCapability = makeDefaultCoinsAndBalancesCapability();
  const keysCapability = makeDefaultKeysCapability();
  const coinSelection = () => undefined;
  return {
    serializationCapability: makeDefaultV2SerializationCapability(),
    syncService: { updates: () => updates },
    syncCapability: fakeSyncCapability,
    transactingCapability: makeDefaultTransactingCapability({ networkId }, () => ({
      coinSelection,
      coinsAndBalancesCapability,
      keysCapability,
    })),
    coinsAndBalancesCapability,
    keysCapability,
    coinSelection,
    transactionHistoryService,
  };
};

/**
 * A variant syncing `updates`, beside the drainer its builder starts with it, in a scope of its own. `sync` runs every
 * update. The drainer draws no jitter, so a retry falls exactly on its backoff. A test may close the scope itself;
 * otherwise it closes when the test ends.
 */
const startedVariant = (updates: Stream.Stream<FakeSyncUpdate>, transactionHistoryService: TransactionHistoryService) =>
  Effect.gen(function* () {
    const stateRef = yield* SubscriptionRef.make(emptyWallet());
    const scope = yield* Scope.make();
    // Closed without waiting: a write the test still holds in storage is released by the test's gates, which open
    // after this runs.
    yield* Effect.addFinalizer(() => Effect.forkDaemon(Scope.close(scope, Exit.void)));
    const variant = new RunningV3Variant(
      scope,
      { stateRef, activationRange: fullRange },
      variantContextOf(updates, transactionHistoryService),
    );
    yield* Effect.forkIn(
      drainHistory({ stateRef, transactionHistoryService }).pipe(Effect.withRandom(Random.fixed([0]))),
      scope,
    );
    const sync = variant.startSync(null).pipe(Stream.runDrain, Effect.provideService(Scope.Scope, scope));
    return { stateRef, scope, sync };
  });

describe('RunningV3Variant owing its transaction history', () => {
  it('should owe each transaction in the same state update that applies it, so no state has applied a transaction it neither wrote nor owes', () =>
    runTest(
      Effect.gen(function* () {
        const lookUpsHeld = yield* gate();
        const history = yield* recordingHistory({ lookUp: () => Deferred.await(lookUpsHeld) });
        const [first, second, third] = [txHash(1), txHash(2), txHash(3)];
        const { stateRef, sync } = yield* startedVariant(
          Stream.make(paying(first, second), paying(third)),
          history.withWrite,
        );

        const observed = yield* Effect.fork(
          stateRef.changes.pipe(
            Stream.takeUntil((state) => state.progress.appliedIndex >= 2n),
            Stream.runCollect,
          ),
        );
        yield* letItRun;
        yield* sync;

        expect(
          Chunk.toArray(yield* Fiber.join(observed)).map((state) => [state.progress.appliedIndex, owedHashes(state)]),
        ).toEqual([
          [0n, []],
          [1n, [first, second]],
          [2n, [first, second, third]],
        ]);
      }),
    ));

  it('should write every owed section through write, with its coins and the protocol version it was applied at, then owe nothing', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory();
        const sources = [txHash(1), txHash(2)];
        const { stateRef, sync } = yield* startedVariant(Stream.make(paying(...sources)), history.withWrite);

        yield* sync;
        yield* letItRun;

        expect((yield* history.writes).map(({ written }) => written)).toEqual(sources.map(owedForPayment));
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should hand a service that only offers the deprecated put the ledger’s own changes for every owed section', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory();
        const sources = [txHash(1), txHash(2)];
        const { stateRef, sync } = yield* startedVariant(Stream.make(paying(...sources)), history.putOnly);

        yield* sync;
        yield* letItRun;

        const handed = (yield* history.puts).map(({ handed }) => handed);
        expect(handed.every((changes) => changes instanceof ledger.ZswapStateChanges)).toBe(true);
        expect(handed.map((changes) => [changes?.source, changes?.receivedCoins, changes?.spentCoins])).toEqual(
          sources.map((source) => [source, changeOf(source).receivedCoins, []]),
        );
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should merge a later part of a transaction into the section it owes while the earlier part is in storage, and write the merged section once that write lands', () =>
    runTest(
      Effect.gen(function* () {
        const hash = txHash(1);
        const earlier = changeOf(hash, [coinOf(txHash(11), 0n)]);
        const later = changeOf(hash, [coinOf(txHash(12), 1n)]);
        const whole = changeOf(hash, [coinOf(txHash(11), 0n), coinOf(txHash(12), 1n)]);
        const earlierWriteLands = yield* gate();
        const laterPartArrives = yield* gate();
        const history = yield* recordingHistory({
          write: (change) =>
            change.shielded.receivedCoins.length === 1 ? Deferred.await(earlierWriteLands) : Effect.void,
        });
        const updates = Stream.make([earlier]).pipe(
          Stream.concat(Stream.fromEffect(Deferred.await(laterPartArrives).pipe(Effect.as([later])))),
        );
        const { stateRef, sync } = yield* startedVariant(updates, history.withWrite);

        const syncing = yield* Effect.fork(sync);
        yield* letItRun;
        // The premise: the earlier part is in storage when the later part is applied.
        expect((yield* history.writes).map(({ written }) => written)).toEqual([owedFor(earlier)]);
        yield* Deferred.succeed(laterPartArrives, undefined);
        yield* Fiber.join(syncing);

        expect(historyOwedBy(yield* SubscriptionRef.get(stateRef))).toEqual([owedFor(whole)]);
        yield* Deferred.succeed(earlierWriteLands, undefined);
        yield* letItRun;

        expect((yield* history.writes).map(({ written }) => written)).toEqual([owedFor(earlier), owedFor(whole)]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should look up at most 8 owed sections at once across overlapping sync batches, and still write every one', () =>
    runTest(
      Effect.gen(function* () {
        // Two batches of 6: each alone is below the limit of 8, so any excess can only come from the batches failing to
        // share one limit.
        const inFlight = yield* Ref.make(0);
        const mostInFlight = yield* Ref.make(0);
        const history = yield* recordingHistory({
          lookUp: () =>
            Ref.updateAndGet(inFlight, (n) => n + 1).pipe(
              Effect.flatMap((now) => Ref.update(mostInFlight, (most) => Math.max(most, now))),
              Effect.zipRight(Effect.sleep(Duration.seconds(10))),
              Effect.zipRight(Ref.update(inFlight, (n) => n - 1)),
            ),
        });
        const batches = [EArray.makeBy(6, (i) => txHash(i + 1)), EArray.makeBy(6, (i) => txHash(i + 11))];
        const { stateRef, sync } = yield* startedVariant(
          Stream.make(paying(...batches[0]), paying(...batches[1])),
          history.withWrite,
        );

        yield* sync;
        yield* TestClock.adjust(Duration.millis(1));
        const mostAtFirst = yield* Ref.get(mostInFlight);
        yield* TestClock.adjust(Duration.minutes(1));

        expect(mostAtFirst).toBe(8);
        expect((yield* history.writes).map(({ hash }) => hash).toSorted()).toEqual(batches.flat().toSorted());
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should cut every lookup when the variant closes, and leave each section owed in its state', () =>
    runTest(
      Effect.gen(function* () {
        const cut = yield* Ref.make(0);
        const history = yield* recordingHistory({
          lookUp: () => Effect.never.pipe(Effect.onInterrupt(() => Ref.update(cut, (n) => n + 1))),
        });
        const sources = [txHash(1), txHash(2)];
        const { stateRef, scope, sync } = yield* startedVariant(Stream.make(paying(...sources)), history.withWrite);

        yield* sync;
        yield* letItRun;
        yield* Scope.close(scope, Exit.void);

        expect(yield* Ref.get(cut)).toBe(sources.length);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual(sources);
      }),
    ));

  it('should wait for a write already in storage when the variant closes, and owe nothing for that section once closed', () =>
    runTest(
      Effect.gen(function* () {
        const storageAnswers = yield* gate();
        const history = yield* recordingHistory({ write: () => Deferred.await(storageAnswers) });
        const { stateRef, scope, sync } = yield* startedVariant(Stream.make(paying(txHash(1))), history.withWrite);

        yield* sync;
        yield* letItRun;
        const closing = yield* Effect.fork(Scope.close(scope, Exit.void));
        yield* letItRun;
        const closedBeforeTheWriteEnded = Option.isSome(yield* Fiber.poll(closing));
        yield* Deferred.succeed(storageAnswers, undefined);
        yield* Fiber.join(closing);

        expect((yield* history.writes).map(({ hash }) => hash)).toEqual([txHash(1)]);
        expect(closedBeforeTheWriteEnded).toBe(false);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should leave a section whose lookup is refused owed, without looking it up again', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory({ lookUp: (hash) => Effect.fail(refusing(hash)) });
        const { stateRef, sync } = yield* startedVariant(Stream.make(paying(txHash(1))), history.withWrite);

        yield* sync;
        yield* TestClock.adjust(Duration.minutes(30));

        expect(yield* history.lookUps).toHaveLength(1);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([txHash(1)]);
      }),
    ));

  it('should look a section up again a second after a temporary failure, and owe nothing once that lookup succeeds', () =>
    runTest(
      Effect.gen(function* () {
        const failedOnce = yield* Ref.make(false);
        const history = yield* recordingHistory({
          lookUp: (hash) =>
            Ref.getAndSet(failedOnce, true).pipe(
              Effect.flatMap((already) => (already ? Effect.void : Effect.fail(temporarily(hash)))),
            ),
        });
        const { stateRef, sync } = yield* startedVariant(Stream.make(paying(txHash(1))), history.withWrite);

        yield* sync;
        yield* TestClock.adjust(Duration.seconds(1));

        expect((yield* history.lookUps).map(({ at }) => at)).toEqual([0, 1000]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should write a section again a second after its write fails, even when the failure says a request was refused, because only a lookup can be refused', () =>
    runTest(
      Effect.gen(function* () {
        const failedOnce = yield* Ref.make(false);
        const history = yield* recordingHistory({
          write: (change) =>
            Ref.getAndSet(failedOnce, true).pipe(
              Effect.flatMap((already) => (already ? Effect.void : Effect.fail(refusing(change.hash)))),
            ),
        });
        const { stateRef, sync } = yield* startedVariant(Stream.make(paying(txHash(1))), history.withWrite);

        yield* sync;
        yield* TestClock.adjust(Duration.seconds(1));

        expect((yield* history.writes).map(({ at }) => at)).toEqual([0, 1000]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));
});

describe('the V3 variant as its builder starts it', () => {
  const configuration: DefaultV3Configuration = {
    networkId,
    indexerClientConnection: { indexerHttpUrl: 'http://unused:0' },
    txHistoryStorage: new InMemoryTransactionHistoryStorage(ShieldedTransactionHistoryEntrySchema),
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Starts a variant built with `transactionHistoryService` on `initial`, without starting its sync. */
  const startBuilt = (
    transactionHistoryService: TransactionHistoryService,
    initial: CoreWallet,
    extra: Partial<DefaultV3Configuration> = {},
  ) =>
    Effect.gen(function* () {
      const stateRef = yield* SubscriptionRef.make(initial);
      const variant = new V3Builder()
        .withDefaults()
        .withTransactionHistory(() => transactionHistoryService)
        .build({ ...configuration, ...extra });
      yield* variant.start({ stateRef, activationRange: fullRange }).pipe(Effect.withRandom(Random.fixed([0])));
      return stateRef;
    });

  const owing = (...sources: readonly string[]): CoreWallet => ({
    ...emptyWallet(),
    historyBacklog: HistoryBacklog.fromEntries(historyChangeTrait, sources.map(owedForPayment)),
  });

  it('should hand a service that only offers the deprecated put each section a restored state owes, with the protocol version it was applied at', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory();
        const [received, spent] = [coinOf(txHash(11), 2n), coinOf(txHash(21), 4n)];
        const asOwed = ({ mt_index, ...coin }: ledger.QualifiedShieldedCoinInfo) => ({ ...coin, mtIndex: mt_index });
        const owed: HistoryChange = {
          hash: txHash(1),
          protocolVersion: 7,
          shielded: { receivedCoins: [asOwed(received)], spentCoins: [asOwed(spent)] },
        };
        const stateRef = yield* startBuilt(history.putOnly, {
          ...emptyWallet(),
          historyBacklog: HistoryBacklog.fromEntries(historyChangeTrait, [owed]),
        });

        yield* letItRun;

        expect(
          (yield* history.puts).map(({ handed, metadata, protocolVersion }) => [
            handed?.source,
            handed?.receivedCoins,
            handed?.spentCoins,
            metadata,
            protocolVersion,
          ]),
        ).toEqual([[txHash(1), [received], [spent], detailsOf(txHash(1)), 7]]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should write what a restored state owes as soon as the variant starts, before its sync is started', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory();
        const stateRef = yield* startBuilt(history.withWrite, owing(txHash(1)));

        yield* letItRun;

        expect((yield* history.writes).map(({ written }) => written)).toEqual([owedForPayment(txHash(1))]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should look a section up once a minute from the transactionDetailsRetryWindow its configuration sets', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory({ lookUp: (hash) => Effect.fail(temporarily(hash)) });
        yield* startBuilt(history.withWrite, owing(txHash(1)), { transactionDetailsRetryWindow: Duration.minutes(2) });

        yield* TestClock.adjust(Duration.seconds(240));

        expect(gapsBetween(yield* history.lookUps)).toEqual([1, 2, 4, 8, 16, 30, 30, 30, 60]);
      }),
    ));

  it('should, against an indexer answering 503, wait at most 30 s between lookups for ten minutes after the first failure, then look up once a minute, each lookup being 4 requests', () =>
    runTest(
      Effect.gen(function* () {
        const fetchStub = vi.fn(() =>
          Promise.resolve(new Response(null, { status: 503, statusText: 'Service Unavailable' })),
        );
        vi.stubGlobal('fetch', fetchStub);
        const lookUps = yield* Ref.make<readonly HistoryCall[]>([]);
        const builtIn = makeDefaultTransactionHistoryService(configuration, () => undefined);
        const timed: TransactionHistoryService = {
          ...builtIn,
          getTransactionDetails: (hash) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((at) => Ref.update(lookUps, EArray.append({ kind: 'lookUp' as const, hash, at }))),
              Effect.zipRight(builtIn.getTransactionDetails(hash)),
            ),
        };
        yield* startBuilt(timed, owing(txHash(1)));

        yield* TestClock.adjust(Duration.seconds(721));

        const seen = yield* Ref.get(lookUps);
        expect(gapsBetween(seen)).toEqual([1, 2, 4, 8, 16, ...EArray.replicate(30, 19), 60, 60]);
        expect(fetchStub).toHaveBeenCalledTimes(4 * seen.length);
      }),
    ));
});

describe('RunningV3Variant.state protocol version signalling', () => {
  /** The variant under test owns `[0, 7)`; 7 and above belong to whatever variant comes next. */
  const activationRange = ProtocolVersion.makeRange(
    ProtocolVersion.MinSupportedVersion,
    ProtocolVersion.ProtocolVersion(7n),
  );

  const walletAtVersion = (protocolVersion: bigint): CoreWallet =>
    CoreWallet.restore(
      new ledger.ZswapLocalState(),
      ledger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 1)),
      { appliedIndex: 0n, highestRelevantWalletIndex: 0n, highestIndex: 0n, highestRelevantIndex: 0n },
      protocolVersion,
      networkId,
    );

  const versionChangesOf = (changes: Chunk.Chunk<StateChange.StateChange<CoreWallet>>): readonly bigint[] =>
    Chunk.toArray(changes)
      .filter(StateChange.isVersionChange)
      .map(({ change }) => {
        expect(VersionChangeType.isVersion(change)).toBe(true);
        return VersionChangeType.isVersion(change) ? change.version : -1n;
      });

  /**
   * Drains the variant's state stream for a fixed window and returns everything it emitted. A bounded window rather
   * than `Stream.take(n)` on purpose: the point of these tests is _how many_ version changes appear, so a missing one
   * has to surface as a failed assertion, not as a hang.
   */
  const emissionsWithin = (
    initialState: CoreWallet,
    act: (stateRef: SubscriptionRef.SubscriptionRef<CoreWallet>) => Effect.Effect<void> = () => Effect.void,
  ): Promise<Chunk.Chunk<StateChange.StateChange<CoreWallet>>> =>
    Effect.gen(function* () {
      const stateRef = yield* SubscriptionRef.make(initialState);
      const scope = yield* Scope.make();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange },
        variantContextOf(Stream.empty, quietHistory),
      );

      const collector = yield* Effect.fork(
        variant.state.pipe(Stream.interruptAfter(Duration.millis(300)), Stream.runCollect),
      );
      yield* Effect.sleep(Duration.millis(50));
      yield* act(stateRef);
      const collected = yield* Fiber.join(collector);
      yield* Scope.close(scope, Exit.void);
      return collected;
    }).pipe(Effect.runPromise);

  it('emits exactly one VersionChange when the state transitions to a new protocol version', async () => {
    const collected = await emissionsWithin(walletAtVersion(0n), (stateRef) =>
      SubscriptionRef.set(stateRef, walletAtVersion(5n)),
    );

    expect(versionChangesOf(collected)).toEqual([5n]);
  });

  it('emits an immediate healing VersionChange when the initial state is outside the activation range', async () => {
    // A snapshot serialized after the version was annotated but before the runtime migrated restores here. Without a
    // healing emission the wallet would sit on a version it does not own and never hand over.
    const collected = await emissionsWithin(walletAtVersion(9n));

    expect(versionChangesOf(collected)).toEqual([9n]);
  });

  it('emits no VersionChange when the initial state is inside the activation range', async () => {
    const collected = await emissionsWithin(walletAtVersion(3n));

    expect(versionChangesOf(collected)).toEqual([]);
    // The stream still reports the state itself, so an empty result would be a false pass.
    expect(Chunk.toArray(collected).filter(StateChange.isState).length).toBeGreaterThan(0);
  });
});
