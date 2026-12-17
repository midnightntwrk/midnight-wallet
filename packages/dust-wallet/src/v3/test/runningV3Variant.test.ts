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
import {
  DustLocalState,
  DustSecretKey,
  DustStateChanges,
  type FinalizedTransaction,
  LedgerParameters,
  type QualifiedDustOutput,
} from '@midnightntwrk/ledger-v10';
import { InMemoryTransactionHistoryStorage, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import {
  Chunk,
  Clock,
  Context,
  Deferred,
  Duration,
  Array as EArray,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  pipe,
  Random,
  Ref,
  Schedule,
  Scope,
  Stream,
  SubscriptionRef,
  TestClock,
  TestContext,
} from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chooseCoin, makeDefaultCoinsAndBalancesCapability } from '../CoinsAndBalances.js';
import { CoreWallet, PublicKey } from '../CoreWallet.js';
import { makeDefaultKeysCapability } from '../Keys.js';
import { StateChange, VersionChangeType } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { RunningV3Variant, syncRetrySchedule } from '../RunningV3Variant.js';
import { makeDefaultV3SerializationCapability } from '../Serialization.js';
import { BackgroundRepeat, type ChangesResult, type SyncCapability, type SyncService } from '../Sync.js';
import { makeDefaultTransactingCapability } from '../Transacting.js';
import { drainHistory, historyOwedBy, historyChangeTrait } from '../HistoryDrain.js';
import {
  DustTransactionHistoryEntrySchema,
  type HistoryChange,
  makeDefaultTransactionHistoryService,
  type TransactionDetails,
  type TransactionHistoryService,
} from '../TransactionHistory.js';
import { type DefaultV3Configuration, V3Builder } from '../V3Builder.js';
import { type BlocklessFinalizedEntryError, TransactionHistoryError } from '../WalletError.js';
import { type OwedHistoryChange } from '../../SnapshotFormat.js';

const networkId = NetworkId.NetworkId.Undeployed;

/**
 * A sync update in this harness is simply the batch of tx hashes it carries; the fake sync capability below turns each
 * hash into a state change whose `source` is that hash. Only `source` is read by the variant's tx-history fan-out, so
 * the utxo arrays stay empty.
 */
type FakeSyncUpdate = readonly string[];

const changeOf = (source: string): DustStateChanges => ({
  source,
  receivedUtxos: [],
  spentUtxos: [],
});

const syncServiceOf = (batches: readonly FakeSyncUpdate[]): SyncService<CoreWallet, null, FakeSyncUpdate> => ({
  backgroundRepeat: BackgroundRepeat.Once(),
  updates: () => Stream.fromIterable(batches),
  blockData: () =>
    Effect.succeed({
      hash: 'block-hash',
      height: 1,
      protocolVersion: 0,
      ledgerParameters: LedgerParameters.initialParameters(),
      timestamp: new Date(0),
      zswapEndIndex: 0,
      dustCommitmentEndIndex: 0,
      dustGenerationEndIndex: 0,
      dustCommitmentMerkleTreeRoot: 'dust-commitment-root',
      dustGenerationMerkleTreeRoot: 'dust-generation-root',
    }),
});

const fakeSyncCapability: SyncCapability<CoreWallet, FakeSyncUpdate, ChangesResult> = {
  applyUpdate: (state, sources) => [state, { changes: sources.map(changeOf), protocolVersion: 1 }],
};

/** A tx-history service that records without parking, for the tests that run on the real clock. */
const immediateHistoryService = (recorded: Ref.Ref<number>): TransactionHistoryService => ({
  getTransactionDetails: (hash) =>
    Effect.succeed({
      hash,
      block: { hash: 'block-hash', height: 1, timestamp: 1_700_000_000 },
      status: 'SUCCESS' as const,
      identifiers: [],
      fees: null,
    }),
  put: () => Ref.update(recorded, (n) => n + 1),
});

/**
 * A sync service that counts how many times it was asked for updates and whose stream ends after a single batch.
 *
 * @remarks
 *   The shape of a source that hands over a snapshot rather than following the chain — which is what the projections sync
 *   service is. How often it was opened is therefore how many synchronization passes actually ran.
 */
const countingSyncService = (subscriptions: Ref.Ref<number>): SyncService<CoreWallet, null, FakeSyncUpdate> => ({
  backgroundRepeat: BackgroundRepeat.Once(),
  updates: () =>
    Stream.unwrap(
      Ref.update(subscriptions, (n) => n + 1).pipe(
        Effect.as(Stream.fromIterable([['a1']] as readonly FakeSyncUpdate[])),
      ),
    ),
  blockData: () => syncServiceOf([]).blockData(),
});

const variantContextOf = (
  batches: readonly FakeSyncUpdate[],
  transactionHistoryService: TransactionHistoryService,
  syncService: SyncService<CoreWallet, null, FakeSyncUpdate> = syncServiceOf(batches),
): RunningV3Variant.Context<string, FakeSyncUpdate, FinalizedTransaction, null> => {
  const keysCapability = makeDefaultKeysCapability();
  const coinsAndBalancesCapability = makeDefaultCoinsAndBalancesCapability(undefined, () => ({ keysCapability }));
  return {
    serializationCapability: makeDefaultV3SerializationCapability(),
    syncService,
    syncCapability: fakeSyncCapability,
    transactingCapability: makeDefaultTransactingCapability(
      { networkId, costParameters: { feeBlocksMargin: 5 } },
      () => ({ coinSelection: chooseCoin, coinsAndBalancesCapability, keysCapability }),
    ),
    coinsAndBalancesCapability,
    keysCapability,
    coinSelection: chooseCoin,
    transactionHistoryService,
  };
};

/** A sync update in the history tests: the ledger's changes it carries, which the fake capability reports as they are. */
type HistoryUpdate = readonly DustStateChanges[];

/** A transaction hash: 64 hex digits, as the ledger expects one. */
const txHash = (n: number): string => n.toString(16).padStart(64, '0');

const owner = DustSecretKey.fromSeed(Buffer.alloc(32, 1)).publicKey;

/** A dust UTxO worth one unit, in full, as the ledger reports one. */
const utxoOf = (nonce: bigint, mtIndex = 0n): QualifiedDustOutput => ({
  initialValue: 1n,
  owner,
  nonce,
  seq: 0,
  ctime: new Date('2026-03-01T12:00:00.000Z'),
  backingNight: 'ab'.repeat(32),
  mtIndex,
});

/** The changes sync reports for transaction `n`: by default, one UTxO received whose nonce is `n`. */
const txChanges = (n: number, receivedUtxos: readonly QualifiedDustOutput[] = [utxoOf(BigInt(n))]): DustStateChanges =>
  new DustStateChanges(txHash(n), [...receivedUtxos], []);

/** A sync update paying each of transactions `ns` one UTxO. */
const payments = (...ns: readonly number[]): HistoryUpdate => ns.map((n) => txChanges(n));

/** What the wallet owes for `changes`, applied at protocol version 1: every UTxO whole. */
const owedFor = (changes: DustStateChanges): OwedHistoryChange => ({
  hash: changes.source,
  protocolVersion: 1,
  dust: { receivedUtxos: changes.receivedUtxos, spentUtxos: changes.spentUtxos },
});

/** The fields of a dust UTxO the stored history section keeps. */
const asStored = ({ initialValue, nonce, seq, backingNight, mtIndex }: QualifiedDustOutput) => ({
  initialValue,
  nonce,
  seq,
  backingNight,
  mtIndex,
});

/** The section `write` is handed for `changes`, applied at protocol version 1. */
const writtenFor = (changes: DustStateChanges): HistoryChange => ({
  hash: changes.source,
  protocolVersion: 1,
  dust: { receivedUtxos: changes.receivedUtxos.map(asStored), spentUtxos: changes.spentUtxos.map(asStored) },
});

// Each update moves the cursor one step, so a state that has applied it can be told from one that has not.
const historySyncCapability: SyncCapability<CoreWallet, HistoryUpdate, ChangesResult> = {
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
  fees: null,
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
  handed?: DustStateChanges;
  metadata?: TransactionDetails;
  protocolVersion?: number;
}>;

type HistoryBehaviour = Readonly<{
  lookUp?: (hash: string) => Effect.Effect<void, TransactionHistoryError | BlocklessFinalizedEntryError>;
  write?: (change: HistoryChange) => Effect.Effect<void, TransactionHistoryError>;
  put?: (changes: DustStateChanges) => Effect.Effect<void, TransactionHistoryError>;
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
    const put = (changes: DustStateChanges, metadata: TransactionDetails, protocolVersion: number) =>
      record({ kind: 'put', hash: changes.source, handed: changes, metadata, protocolVersion }).pipe(
        Effect.zipRight(behaviour.put?.(changes) ?? Effect.void),
      );
    const withWrite: TransactionHistoryService = {
      getTransactionDetails,
      write: (change, metadata) =>
        record({ kind: 'write', hash: change.hash, written: change, metadata }).pipe(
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

const everyVersion = ProtocolVersion.makeRange(
  ProtocolVersion.MinSupportedVersion,
  ProtocolVersion.MaxSupportedVersion,
);

const emptyWallet = (): CoreWallet =>
  CoreWallet.initEmpty(
    LedgerParameters.initialParameters().dust,
    DustSecretKey.fromSeed(Buffer.alloc(32, 1)),
    networkId,
  );

const owedHashes = (wallet: CoreWallet): readonly string[] => historyOwedBy(wallet).map((owed) => owed.hash);

/** Seconds between consecutive calls. */
const gapsBetween = (calls: readonly HistoryCall[]): readonly number[] =>
  EArray.zipWith(EArray.drop(calls, 1), calls, (later, earlier) => (later.at - earlier.at) / 1000);

const letItRun = TestClock.adjust(Duration.zero);

const runTest = <A, E>(program: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestContext.TestContext)));

const historyContextOf = (
  updates: Stream.Stream<HistoryUpdate>,
  transactionHistoryService: TransactionHistoryService,
): RunningV3Variant.Context<string, HistoryUpdate, FinalizedTransaction, null> => ({
  ...variantContextOf([], transactionHistoryService),
  syncService: {
    backgroundRepeat: BackgroundRepeat.Once(),
    updates: () => updates,
    blockData: syncServiceOf([]).blockData,
  },
  syncCapability: historySyncCapability,
});

/**
 * A variant syncing `updates`, beside the drainer its builder starts with it, in a scope of its own. `sync` runs every
 * update. The drainer draws no jitter, so a retry falls exactly on its backoff. A test may close the scope itself;
 * otherwise it closes when the test ends.
 */
const startedVariant = (updates: Stream.Stream<HistoryUpdate>, transactionHistoryService: TransactionHistoryService) =>
  Effect.gen(function* () {
    const stateRef = yield* SubscriptionRef.make(emptyWallet());
    const scope = yield* Scope.make();
    // Closed without waiting: a write the test still holds in storage is released by the test's gates, which open
    // after this runs.
    yield* Effect.addFinalizer(() => Effect.forkDaemon(Scope.close(scope, Exit.void)));
    const variant = new RunningV3Variant(
      scope,
      { stateRef, activationRange: everyVersion },
      historyContextOf(updates, transactionHistoryService),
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
        const { stateRef, sync } = yield* startedVariant(Stream.make(payments(1, 2), payments(3)), history.withWrite);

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
          [1n, [txHash(1), txHash(2)]],
          [2n, [txHash(1), txHash(2), txHash(3)]],
        ]);
      }),
    ));

  it('should owe every UTxO whole, owner and creation time included, so a service that only offers put can still be handed it', () =>
    runTest(
      Effect.gen(function* () {
        const lookUpsHeld = yield* gate();
        const history = yield* recordingHistory({ lookUp: () => Deferred.await(lookUpsHeld) });
        const changes = new DustStateChanges(txHash(1), [utxoOf(11n, 2n)], [utxoOf(21n, 4n)]);
        const { stateRef, sync } = yield* startedVariant(Stream.make([changes]), history.withWrite);

        yield* sync;

        expect(historyOwedBy(yield* SubscriptionRef.get(stateRef))).toEqual([owedFor(changes)]);
      }),
    ));

  it('should write every owed transaction through write alone, as the section the history storage keeps with the transaction’s details, then owe nothing', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory();
        const update = payments(1, 2);
        const { stateRef, sync } = yield* startedVariant(Stream.make(update), history.withWrite);

        yield* sync;
        yield* letItRun;

        expect((yield* history.writes).map(({ written, metadata }) => [written, metadata])).toEqual(
          update.map((changes) => [writtenFor(changes), detailsOf(changes.source)]),
        );
        expect(yield* history.puts).toEqual([]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should hand a service that only offers the deprecated put the ledger’s own changes for every owed transaction, each UTxO whole, and owe each until its put lands', () =>
    runTest(
      Effect.gen(function* () {
        const putsLand = yield* gate();
        const history = yield* recordingHistory({ put: () => Deferred.await(putsLand) });
        const update = payments(1, 2);
        const { stateRef, sync } = yield* startedVariant(Stream.make(update), history.putOnly);

        yield* sync;
        yield* letItRun;
        // While both puts are in storage, the state still owes each transaction whole.
        expect(historyOwedBy(yield* SubscriptionRef.get(stateRef))).toEqual(update.map(owedFor));
        yield* Deferred.succeed(putsLand, undefined);
        yield* letItRun;

        const handed = (yield* history.puts).map(({ handed }) => handed);
        expect(handed.every((changes) => changes instanceof DustStateChanges)).toBe(true);
        expect(
          (yield* history.puts).map(({ handed, metadata, protocolVersion }) => [
            handed?.source,
            handed?.receivedUtxos,
            handed?.spentUtxos,
            metadata,
            protocolVersion,
          ]),
        ).toEqual(update.map((changes) => [changes.source, changes.receivedUtxos, [], detailsOf(changes.source), 1]));
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should merge a later part of a transaction into what it owes while the earlier part is in storage, and write the merged section once that write lands', () =>
    runTest(
      Effect.gen(function* () {
        const earlier = txChanges(1, [utxoOf(11n, 0n)]);
        const later = txChanges(1, [utxoOf(12n, 1n)]);
        const whole = txChanges(1, [utxoOf(11n, 0n), utxoOf(12n, 1n)]);
        const earlierWriteLands = yield* gate();
        const laterPartArrives = yield* gate();
        const history = yield* recordingHistory({
          write: (change) => (change.dust.receivedUtxos.length === 1 ? Deferred.await(earlierWriteLands) : Effect.void),
        });
        const updates = Stream.make([earlier]).pipe(
          Stream.concat(Stream.fromEffect(Deferred.await(laterPartArrives).pipe(Effect.as([later])))),
        );
        const { stateRef, sync } = yield* startedVariant(updates, history.withWrite);

        const syncing = yield* Effect.fork(sync);
        yield* letItRun;
        // The premise: the earlier part is in storage when the later part is applied.
        expect((yield* history.writes).map(({ written }) => written)).toEqual([writtenFor(earlier)]);
        yield* Deferred.succeed(laterPartArrives, undefined);
        yield* Fiber.join(syncing);

        expect(historyOwedBy(yield* SubscriptionRef.get(stateRef))).toEqual([owedFor(whole)]);
        yield* Deferred.succeed(earlierWriteLands, undefined);
        yield* letItRun;

        expect((yield* history.writes).map(({ written }) => written)).toEqual([writtenFor(earlier), writtenFor(whole)]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should look up at most 8 owed transactions at once across overlapping sync batches, and still write every one', () =>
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
        const batches = [EArray.makeBy(6, (i) => i + 1), EArray.makeBy(6, (i) => i + 11)];
        const { stateRef, sync } = yield* startedVariant(
          Stream.make(payments(...batches[0]), payments(...batches[1])),
          history.withWrite,
        );

        yield* sync;
        yield* TestClock.adjust(Duration.millis(1));
        const mostAtFirst = yield* Ref.get(mostInFlight);
        yield* TestClock.adjust(Duration.minutes(1));

        expect(mostAtFirst).toBe(8);
        expect((yield* history.writes).map(({ hash }) => hash).toSorted()).toEqual(
          batches.flat().map(txHash).toSorted(),
        );
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should cut every lookup when the variant closes, and leave each transaction owed in its state', () =>
    runTest(
      Effect.gen(function* () {
        const cut = yield* Ref.make(0);
        const history = yield* recordingHistory({
          lookUp: () => Effect.never.pipe(Effect.onInterrupt(() => Ref.update(cut, (n) => n + 1))),
        });
        const { stateRef, scope, sync } = yield* startedVariant(Stream.make(payments(1, 2)), history.withWrite);

        yield* sync;
        yield* letItRun;
        yield* Scope.close(scope, Exit.void);

        expect(yield* Ref.get(cut)).toBe(2);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([txHash(1), txHash(2)]);
      }),
    ));

  it('should wait for a write already in storage when the variant closes, and owe nothing for that transaction once closed', () =>
    runTest(
      Effect.gen(function* () {
        const storageAnswers = yield* gate();
        const history = yield* recordingHistory({ write: () => Deferred.await(storageAnswers) });
        const { stateRef, scope, sync } = yield* startedVariant(Stream.make(payments(1)), history.withWrite);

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

  it('should leave a transaction whose lookup is refused owed, without looking it up again', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory({ lookUp: (hash) => Effect.fail(refusing(hash)) });
        const { stateRef, sync } = yield* startedVariant(Stream.make(payments(1)), history.withWrite);

        yield* sync;
        yield* TestClock.adjust(Duration.minutes(30));

        expect(yield* history.lookUps).toHaveLength(1);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([txHash(1)]);
      }),
    ));

  it('should look a transaction up again a second after a temporary failure, and owe nothing once that lookup succeeds', () =>
    runTest(
      Effect.gen(function* () {
        const failedOnce = yield* Ref.make(false);
        const history = yield* recordingHistory({
          lookUp: (hash) =>
            Ref.getAndSet(failedOnce, true).pipe(
              Effect.flatMap((already) => (already ? Effect.void : Effect.fail(temporarily(hash)))),
            ),
        });
        const { stateRef, sync } = yield* startedVariant(Stream.make(payments(1)), history.withWrite);

        yield* sync;
        yield* TestClock.adjust(Duration.seconds(1));

        expect((yield* history.lookUps).map(({ at }) => at)).toEqual([0, 1000]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should write a transaction again a second after its write fails, even when the failure says a request was refused, because only a lookup can be refused', () =>
    runTest(
      Effect.gen(function* () {
        const failedOnce = yield* Ref.make(false);
        const history = yield* recordingHistory({
          write: (change) =>
            Ref.getAndSet(failedOnce, true).pipe(
              Effect.flatMap((already) => (already ? Effect.void : Effect.fail(refusing(change.hash)))),
            ),
        });
        const { stateRef, sync } = yield* startedVariant(Stream.make(payments(1)), history.withWrite);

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
    costParameters: { feeBlocksMargin: 5 },
    indexerClientConnection: { indexerHttpUrl: 'http://unused:0' },
    txHistoryStorage: new InMemoryTransactionHistoryStorage(DustTransactionHistoryEntrySchema),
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
      yield* variant.start({ stateRef, activationRange: everyVersion }).pipe(Effect.withRandom(Random.fixed([0])));
      return stateRef;
    });

  const owing = (...ns: readonly number[]): CoreWallet => ({
    ...emptyWallet(),
    historyBacklog: HistoryBacklog.fromEntries(
      historyChangeTrait,
      ns.map((n) => owedFor(txChanges(n))),
    ),
  });

  it('should hand a service that only offers the deprecated put what a restored state owes, each UTxO whole, with the protocol version it was applied at', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory();
        const [received, spent] = [utxoOf(11n, 2n), utxoOf(21n, 4n)];
        const owed: OwedHistoryChange = {
          hash: txHash(1),
          protocolVersion: 7,
          dust: { receivedUtxos: [received], spentUtxos: [spent] },
        };
        const stateRef = yield* startBuilt(history.putOnly, {
          ...emptyWallet(),
          historyBacklog: HistoryBacklog.fromEntries(historyChangeTrait, [owed]),
        });

        yield* letItRun;

        expect(
          (yield* history.puts).map(({ handed, metadata, protocolVersion }) => [
            handed?.source,
            handed?.receivedUtxos,
            handed?.spentUtxos,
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
        const stateRef = yield* startBuilt(history.withWrite, owing(1));

        yield* letItRun;

        expect((yield* history.writes).map(({ written }) => written)).toEqual([writtenFor(txChanges(1))]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should look a transaction up once a minute from the transactionDetailsRetryWindow its configuration sets', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingHistory({ lookUp: (hash) => Effect.fail(temporarily(hash)) });
        yield* startBuilt(history.withWrite, owing(1), { transactionDetailsRetryWindow: Duration.minutes(2) });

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
        yield* startBuilt(timed, owing(1));

        yield* TestClock.adjust(Duration.seconds(721));

        const seen = yield* Ref.get(lookUps);
        expect(gapsBetween(seen)).toEqual([1, 2, 4, 8, 16, ...EArray.replicate(30, 19), 60, 60]);
        expect(fetchStub).toHaveBeenCalledTimes(4 * seen.length);
      }),
    ));
});

describe('RunningV3Variant sync serialization', () => {
  const stateAndScope = () =>
    Effect.gen(function* () {
      const secretKey = DustSecretKey.fromSeed(Buffer.alloc(32, 1));
      const stateRef = yield* SubscriptionRef.make(
        CoreWallet.initEmpty(LedgerParameters.initialParameters().dust, secretKey, networkId),
      );
      const scope = yield* Scope.make();
      return { stateRef, scope };
    });

  const fullRange = ProtocolVersion.makeRange(ProtocolVersion.MinSupportedVersion, ProtocolVersion.MaxSupportedVersion);

  const blockData = () => syncServiceOf([]).blockData();

  it('ignores a second start while the first sync stream is still running', async () => {
    // The first subscription is held open by a gate; a second start must not open another one against the same
    // state, which would apply every update twice.
    const result = await Effect.gen(function* () {
      const subscriptions = yield* Ref.make(0);
      const recorded = yield* Ref.make(0);
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();

      const gatedSyncService: SyncService<CoreWallet, null, FakeSyncUpdate> = {
        backgroundRepeat: BackgroundRepeat.Once(),
        updates: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* Ref.updateAndGet(subscriptions, (n) => n + 1);
              if (subscription > 1) {
                // Only the first subscription is held open, so a missing lock shows up as a failed
                // assertion rather than a hang.
                return Stream.fromIterable([['b1']] as readonly FakeSyncUpdate[]);
              }
              yield* Deferred.succeed(started, undefined);
              return Stream.fromIterable([['a1']] as readonly FakeSyncUpdate[]).pipe(
                Stream.concat(Stream.fromEffect(Deferred.await(gate)).pipe(Stream.drain)),
              );
            }),
          ),
        blockData,
      };

      const { stateRef, scope } = yield* stateAndScope();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange: fullRange },
        {
          ...variantContextOf([], immediateHistoryService(recorded), gatedSyncService),
          // Each update applied moves the cursor one step, so the state says how many were applied.
          syncCapability: {
            applyUpdate: (state, sources, range) => {
              const [applied, changes] = fakeSyncCapability.applyUpdate(state, sources, range);
              return [
                CoreWallet.updateProgress(applied, { appliedIndex: applied.progress.appliedIndex + 1n }),
                changes,
              ];
            },
          },
        },
      );

      const first = yield* Effect.fork(
        variant.startSync(null).pipe(Stream.runDrain, Effect.provideService(Scope.Scope, scope)),
      );
      yield* Deferred.await(started);

      yield* variant.startSync(null).pipe(Stream.runDrain, Effect.provideService(Scope.Scope, scope));
      const subscriptionsDuringFirst = yield* Ref.get(subscriptions);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(first);
      yield* Scope.close(scope, Exit.void);

      const settled = yield* SubscriptionRef.get(stateRef);
      return { subscriptionsDuringFirst, applied: settled.progress.appliedIndex, owed: owedHashes(settled) };
    }).pipe(Effect.runPromise);

    expect(result.subscriptionsDuringFirst).toBe(1);
    // Only the first stream's one update was applied, once: the state owes its transaction and nothing of the second's.
    expect(result.applied).toBe(1n);
    expect(result.owed).toEqual(['a1']);
  });

  it('releases the lock when the stream ends, so a one-shot sync can be run again', async () => {
    // `sync` runs the same stream to completion instead of forking it into the background; the lock must not
    // outlive the run, or the second call would silently do nothing.
    const result = await Effect.gen(function* () {
      const subscriptions = yield* Ref.make(0);
      const recorded = yield* Ref.make(0);

      const { stateRef, scope } = yield* stateAndScope();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange: fullRange },
        variantContextOf([], immediateHistoryService(recorded), countingSyncService(subscriptions)),
      );

      yield* variant.sync(null);
      yield* variant.sync(null);
      yield* Scope.close(scope, Exit.void);

      return yield* Ref.get(subscriptions);
    }).pipe(Effect.runPromise);

    expect(result).toBe(2);
  });

  it('runs a further pass after a background drain whose stream ended', async () => {
    // The shape the projections source has: `doEventlessSync` emits its folded snapshot and calls `emit.end()`, so
    // the stream `startSyncInBackground` drains completes rather than following the chain. What `facade.doSync`
    // reaches through `stepSync` is this variant's `sync`, and it has to open a new pass — a lock still held from
    // the finished background run would make every later `doSync` silently do nothing.
    const result = await Effect.gen(function* () {
      const subscriptions = yield* Ref.make(0);
      const recorded = yield* Ref.make(0);

      const { stateRef, scope } = yield* stateAndScope();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange: fullRange },
        variantContextOf([], immediateHistoryService(recorded), countingSyncService(subscriptions)),
      );

      yield* variant.startSyncInBackground(null);
      // Nothing in the background pass waits on anything: once the source has been opened, the fiber only has to be
      // let run. Waiting for the count and then yielding the thread is enough for it to have finished.
      yield* Effect.repeat(Ref.get(subscriptions), { until: (count) => count > 0 });
      yield* Effect.sleep(Duration.millis(50));

      yield* variant.sync(null);
      const opened = yield* Ref.get(subscriptions);
      yield* Scope.close(scope, Exit.void);

      return opened;
    }).pipe(Effect.runPromise);

    expect(result).toBe(2);
  });
});

describe('RunningV3Variant.state protocol version signalling', () => {
  /** The variant under test owns `[0, 7)`; 7 and above belong to whatever variant comes next. */
  const activationRange = ProtocolVersion.makeRange(
    ProtocolVersion.MinSupportedVersion,
    ProtocolVersion.ProtocolVersion(7n),
  );

  const walletAtVersion = (protocolVersion: bigint): CoreWallet =>
    CoreWallet.restore(
      new DustLocalState(LedgerParameters.initialParameters().dust),
      PublicKey.fromSecretKey(DustSecretKey.fromSeed(Buffer.alloc(32, 1))),
      [],
      { appliedIndex: 0n, highestRelevantWalletIndex: 0n, highestIndex: 0n, highestRelevantIndex: 0n },
      protocolVersion,
      networkId,
      'events',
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
      const variant = new RunningV3Variant(scope, { stateRef, activationRange }, variantContextOf([], quietHistory));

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

/**
 * The projections sync service ends its `updates` stream after a single pass, where the event-based service's is a
 * long-lived subscription. Background sync must therefore re-run a finite `updates`, or a wallet built on the
 * projections service converges once and never observes anything again — and the existing `Stream.retry` does not help,
 * because it re-runs on failure, not on completion.
 *
 * A service declares that it needs this as `BackgroundRepeat.WithDelay`; one with a long-lived `updates` declares
 * `BackgroundRepeat.Once` and must be unaffected.
 */
describe('RunningV3Variant background sync of a finite updates stream', () => {
  /**
   * A service whose `updates` completes after emitting once. It records the `appliedIndex` of the state each pass was
   * handed, so a test can tell whether later passes see the state earlier ones produced or a stale snapshot.
   */
  const finiteSyncServiceOf = (
    seenAppliedIndexes: Ref.Ref<readonly number[]>,
    backgroundRepeat: BackgroundRepeat,
  ): SyncService<CoreWallet, null, FakeSyncUpdate> => ({
    ...syncServiceOf([]),
    backgroundRepeat,
    updates: (state) =>
      pipe(
        Ref.update(seenAppliedIndexes, (seen) => [...seen, Number(state.progress.appliedIndex)]),
        Stream.fromEffect,
        Stream.as(['tx'] as FakeSyncUpdate),
      ),
  });

  /** Stands in for a client an indexer layer hands the sync source for the duration of a pass. */
  class PassResource extends Context.Tag('PassResource')<PassResource, { readonly serial: number }>() {}

  /**
   * The shape every indexer client layer has: `Layer.effect` over an `acquireRelease`, so the layer declares `Scope` as
   * an input requirement rather than discharging one of its own, and its finalizer attaches to whichever scope the
   * stream is ultimately run in. A pass that does not get a scope of its own therefore leaves its client open.
   */
  const passResourceLayer = (
    acquired: Ref.Ref<number>,
    released: Ref.Ref<number>,
  ): Layer.Layer<PassResource, never, Scope.Scope> =>
    Layer.effect(
      PassResource,
      Effect.acquireRelease(Ref.updateAndGet(acquired, (n) => n + 1).pipe(Effect.map((serial) => ({ serial }))), () =>
        Ref.update(released, (n) => n + 1),
      ),
    );

  /**
   * A finite service that holds a scoped resource for the length of each pass, the way the projections service holds
   * its subscription and query clients. The stream reads the tag so the layer is genuinely built, not elided.
   */
  const resourceHoldingSyncServiceOf = (
    acquired: Ref.Ref<number>,
    released: Ref.Ref<number>,
    backgroundRepeat: BackgroundRepeat,
  ): SyncService<CoreWallet, null, FakeSyncUpdate> => ({
    ...syncServiceOf([]),
    backgroundRepeat,
    updates: () =>
      pipe(
        PassResource,
        Stream.fromEffect,
        Stream.as(['tx'] as FakeSyncUpdate),
        Stream.provideSomeLayer(passResourceLayer(acquired, released)),
      ),
  });

  /** The whole timeline: nothing in this block is about which versions the variant owns. */
  const wholeRange = ProtocolVersion.makeRange(
    ProtocolVersion.MinSupportedVersion,
    ProtocolVersion.MaxSupportedVersion,
  );

  /** Advances the applied index by one per pass, so the next pass can be seen to start from the new value. */
  const advancingCapability: SyncCapability<CoreWallet, FakeSyncUpdate, ChangesResult> = {
    applyUpdate: (state, sources) => [
      CoreWallet.updateProgress(state, { appliedIndex: state.progress.appliedIndex + 1n }),
      { changes: sources.map(changeOf), protocolVersion: 1 },
    ],
  };

  const runBackgroundFor = async (
    backgroundRepeat: BackgroundRepeat,
    elapsed: Duration.DurationInput,
  ): Promise<readonly number[]> =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<readonly number[]>([]);
      const secretKey = DustSecretKey.fromSeed(Buffer.alloc(32, 1));
      const stateRef = yield* SubscriptionRef.make(
        CoreWallet.initEmpty(LedgerParameters.initialParameters().dust, secretKey, networkId),
      );
      const scope = yield* Scope.make();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange: wholeRange },
        {
          ...variantContextOf([], { getTransactionDetails: () => Effect.die('unused'), put: () => Effect.void }),
          syncService: finiteSyncServiceOf(seen, backgroundRepeat),
          syncCapability: advancingCapability,
        },
      );

      yield* variant.startSyncInBackground(null);
      yield* TestClock.adjust(elapsed);
      const result = yield* Ref.get(seen);
      yield* Scope.close(scope, Exit.void);
      return result;
    }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

  it('re-runs the pass on the declared delay, each pass starting from the state the last one produced', async () => {
    // 5s delay over 12s of clock: the initial pass plus two repeats. Each pass must observe the applied index the
    // previous pass advanced, which is only true if the repeat re-reads state rather than reusing a snapshot.
    const seen = await runBackgroundFor(
      BackgroundRepeat.WithDelay({ delay: Duration.seconds(5) }),
      Duration.seconds(12),
    );

    expect(seen).toEqual([0, 1, 2]);
  });

  it('leaves a service that declares `Once` running exactly one pass', async () => {
    // Guards the event-based service: its `updates` never completes in production, and nothing here may start
    // re-running passes behind its back.
    const seen = await runBackgroundFor(BackgroundRepeat.Once(), Duration.minutes(5));

    expect(seen).toEqual([0]);
  });

  it('keeps an explicitly driven sync to a single pass even when a repeat is declared', async () => {
    // `sync()` backs `facade.doSync()`, which must return. If the repeat leaked into it, the caller would never be
    // handed control back.
    const seen = await Effect.gen(function* () {
      const seenRef = yield* Ref.make<readonly number[]>([]);
      const secretKey = DustSecretKey.fromSeed(Buffer.alloc(32, 1));
      const stateRef = yield* SubscriptionRef.make(
        CoreWallet.initEmpty(LedgerParameters.initialParameters().dust, secretKey, networkId),
      );
      const scope = yield* Scope.make();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange: wholeRange },
        {
          ...variantContextOf([], { getTransactionDetails: () => Effect.die('unused'), put: () => Effect.void }),
          syncService: finiteSyncServiceOf(seenRef, BackgroundRepeat.WithDelay({ delay: Duration.seconds(5) })),
          syncCapability: advancingCapability,
        },
      );

      yield* variant.sync(null);
      yield* TestClock.adjust(Duration.minutes(5));
      const result = yield* Ref.get(seenRef);
      yield* Scope.close(scope, Exit.void);
      return result;
    }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

    expect(seen).toEqual([0]);
  });

  it('releases each pass’s resources as the pass ends, rather than piling them on the variant scope', async () => {
    // Every repeat rebuilds the source's layers, so a repeat that has no scope of its own hands each pass's clients to
    // the variant scope, where they stay until the wallet stops. At a five-second interval that is a fresh websocket
    // and HTTP client every five seconds for the life of the wallet.
    const counts = await Effect.gen(function* () {
      const acquiredRef = yield* Ref.make(0);
      const releasedRef = yield* Ref.make(0);
      const secretKey = DustSecretKey.fromSeed(Buffer.alloc(32, 1));
      const stateRef = yield* SubscriptionRef.make(
        CoreWallet.initEmpty(LedgerParameters.initialParameters().dust, secretKey, networkId),
      );
      const scope = yield* Scope.make();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange: wholeRange },
        {
          ...variantContextOf([], { getTransactionDetails: () => Effect.die('unused'), put: () => Effect.void }),
          syncService: resourceHoldingSyncServiceOf(
            acquiredRef,
            releasedRef,
            BackgroundRepeat.WithDelay({ delay: Duration.seconds(5) }),
          ),
          syncCapability: advancingCapability,
        },
      );

      yield* variant.startSyncInBackground(null);
      yield* TestClock.adjust(Duration.seconds(12));
      const acquired = yield* Ref.get(acquiredRef);
      const released = yield* Ref.get(releasedRef);
      yield* Scope.close(scope, Exit.void);
      return { acquired, released };
    }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

    // Read before the variant scope closes, so a release that only happens at shutdown does not count. Three passes in
    // twelve seconds at a five-second delay; only a pass still in flight may still be holding anything.
    expect(counts.acquired).toBe(3);
    expect(counts.released).toBeGreaterThanOrEqual(counts.acquired - 1);
  });

  it('ignores a second background start instead of running a second worker', async () => {
    // The sync lock serialises passes, not workers: it is released at the end of every pass, so it cannot stop a
    // second `start()` forking a worker of its own that polls alongside the first until the wallet stops.
    const seen = await Effect.gen(function* () {
      const seenRef = yield* Ref.make<readonly number[]>([]);
      const secretKey = DustSecretKey.fromSeed(Buffer.alloc(32, 1));
      const stateRef = yield* SubscriptionRef.make(
        CoreWallet.initEmpty(LedgerParameters.initialParameters().dust, secretKey, networkId),
      );
      const scope = yield* Scope.make();
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange: wholeRange },
        {
          ...variantContextOf([], { getTransactionDetails: () => Effect.die('unused'), put: () => Effect.void }),
          syncService: finiteSyncServiceOf(seenRef, BackgroundRepeat.WithDelay({ delay: Duration.seconds(5) })),
          syncCapability: advancingCapability,
        },
      );

      // Offset so the two workers' passes cannot coincide and be hidden by the sync lock.
      yield* variant.startSyncInBackground(null);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* variant.startSyncInBackground(null);
      yield* TestClock.adjust(Duration.seconds(11));
      const result = yield* Ref.get(seenRef);
      yield* Scope.close(scope, Exit.void);
      return result;
    }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

    // One worker's three passes over twelve seconds. A second worker adds its own three, offset by a second.
    expect(seen).toEqual([0, 1, 2]);
  });
});

/**
 * A retry schedule is read far more often than it is measured, and the combinator that looks like it bounds the delay
 * may not touch it — `Schedule.map` rewrites a schedule's _output_ after the delay has been taken from it, so mapping
 * an exponential's output leaves the timing exactly as it was. These assert the delays themselves.
 */
describe('RunningV3Variant sync retry schedule', () => {
  /** The delays the schedule actually produces, in milliseconds, over its first `count` retries. */
  const delaysOf = (count: number): number[] =>
    Effect.runSync(
      pipe(
        Schedule.run(
          Schedule.delays(syncRetrySchedule),
          0,
          Array.from({ length: count }, (_, i) => i),
        ),
        Effect.map((delays) => Chunk.toArray(delays).map(Duration.toMillis)),
      ),
    );

  const CAP_MILLIS = 120_000;

  it('never backs off further than two minutes', () => {
    // 20 retries: unbounded doubling from one second reaches ~6 days here, so a wallet that cannot reach the indexer
    // stops retrying in any useful sense long before this — silently, because the pass fails into the retry rather
    // than out to the caller.
    const delays = delaysOf(20);

    expect(Math.max(...delays)).toBeLessThanOrEqual(CAP_MILLIS);
  });

  it('still backs off exponentially before it reaches the cap', () => {
    // The cap must not be bought by flattening the schedule: early retries stay close together so a transient
    // indexer blip is retried promptly.
    const delays = delaysOf(6);

    expect(delays[0]).toBeLessThan(2_000);
    expect(delays[5]).toBeGreaterThan(delays[0]);
    expect(delays[5]).toBeLessThanOrEqual(CAP_MILLIS);
  });

  it('jitters, so wallets retrying together do not resynchronize on the same instant', () => {
    // An unjittered schedule is deterministic, so two samplings match exactly — which is what puts a fleet of wallets
    // back in lockstep on the same instant after a shared outage. Jitter is what breaks that up, and the only
    // observable difference it makes is that two samplings disagree.
    expect(delaysOf(20)).not.toEqual(delaysOf(20));
  });
});
