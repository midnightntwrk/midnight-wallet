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
//
// Three things about the running variant. The version signals it puts on its state stream: an ordinary transition,
// and the healing emission that rescues a snapshot restored at a version this variant does not own. How it runs sync:
// the connection flag follows the subscription, and the liveness feed lives at wallet scope. And that balancing keeps
// the coins it books, so calls queued on the same wallet never select the same coin.
import * as ledger from '@midnightntwrk/ledger-v10';
import {
  IndexerLiveness,
  InMemoryTransactionHistoryStorage,
  NetworkId,
  ProtocolVersion,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { chooseCoin, HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { StateChange, type Variant, VersionChangeType } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { DateOps } from '@midnightntwrk/wallet-sdk-utilities';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import {
  Array as Arr,
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Either,
  Exit,
  Fiber,
  HashMap,
  Option,
  Random,
  Ref,
  Schedule,
  Scope,
  Stream,
  SubscriptionRef,
  TestClock,
  TestContext,
} from 'effect';
import { describe, expect, it } from 'vitest';
import { makeDefaultCoinsAndBalancesCapability } from '../CoinsAndBalances.js';
import { CoreWallet } from '../CoreWallet.js';
import { makeDefaultKeysCapability } from '../Keys.js';
import { RunningV3Variant } from '../RunningV3Variant.js';
import { makeDefaultSyncCapability, type SyncService } from '../Sync.js';
import { type SyncUpdate, type UnshieldedUpdate } from '../SyncSchema.js';
import { makeDefaultTransactingCapability } from '../Transacting.js';
import { type TransactionHistoryService, UnshieldedTransactionHistoryEntrySchema } from '../TransactionHistory.js';
import { UnshieldedState } from '../UnshieldedState.js';
import { type DefaultV3Configuration, V3Builder } from '../V3Builder.js';
import { InsufficientFundsError, SyncWalletError, TransactionHistoryError, type WalletError } from '../WalletError.js';
import { fixtureOwner, fixtureTransaction, fixtureUtxo } from './syncFixtures.js';
import { historyOwedBy, historyUpdateTrait } from '../HistoryDrain.js';

const owner = fixtureOwner();

/** The variant owns versions 0..6. */
const activationRange = ProtocolVersion.makeRange(
  ProtocolVersion.MinSupportedVersion,
  ProtocolVersion.ProtocolVersion(7n),
);

const walletAt = (protocolVersion: bigint): CoreWallet =>
  CoreWallet.restore(
    UnshieldedState.empty(),
    owner,
    { appliedId: 0n, highestTransactionId: 0n },
    ProtocolVersion.ProtocolVersion(protocolVersion),
    NetworkId.NetworkId.Undeployed,
  );

/**
 * Drains the variant's state stream for a bounded window and returns the versions it announced.
 *
 * @remarks
 *   Bounded by time rather than by `Stream.take(n)` on purpose: a missing emission has to surface as a failed assertion
 *   on an empty list, not as a hung test.
 */
const announcedVersions = (
  initial: CoreWallet,
  drive: (ref: SubscriptionRef.SubscriptionRef<CoreWallet>) => Effect.Effect<void>,
): Promise<readonly bigint[]> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const stateRef = yield* SubscriptionRef.make(initial);
    const context: Variant.VariantContext<CoreWallet> = { stateRef, activationRange };
    const variant = new RunningV3Variant(scope, context, {} as never);

    const collected = yield* Effect.fork(
      variant.state.pipe(
        Stream.interruptAfter(Duration.millis(300)),
        Stream.filter(StateChange.isVersionChange),
        Stream.map((change) =>
          VersionChangeType.isVersion(change.change) ? change.change.version : ProtocolVersion.ProtocolVersion(-1n),
        ),
        Stream.runCollect,
      ),
    );

    // Let the collector's subscription attach before driving the change: `SubscriptionRef.changes` replays only the
    // value current at subscription time, so a change published first would be indistinguishable from no change.
    yield* Effect.sleep(Duration.millis(50));
    yield* drive(stateRef);
    const chunk = yield* collected.await;
    return chunk._tag === 'Success' ? Array.from(chunk.value) : [];
  }).pipe(Effect.scoped, Effect.runPromise);

describe('unshielded running variant version signals', () => {
  it('announces a version transition observed on the state', async () => {
    const versions = await announcedVersions(walletAt(0n), (ref) => SubscriptionRef.set(ref, walletAt(5n)));

    expect(versions).toEqual([5n]);
  });

  it('heals a state restored outside the activation range by announcing it immediately', async () => {
    const versions = await announcedVersions(walletAt(9n), () => Effect.void);

    expect(versions).toEqual([9n]);
  });

  it('announces nothing for a state restored inside the activation range', async () => {
    const emissions = await Effect.gen(function* () {
      const scope = yield* Scope.make();
      const stateRef = yield* SubscriptionRef.make(walletAt(3n));
      const context: Variant.VariantContext<CoreWallet> = { stateRef, activationRange };
      const variant = new RunningV3Variant(scope, context, {} as never);

      const chunk = yield* variant.state.pipe(Stream.interruptAfter(Duration.millis(300)), Stream.runCollect);
      return Array.from(chunk);
    }).pipe(Effect.scoped, Effect.runPromise);

    // No version announcement...
    expect(emissions.filter(StateChange.isVersionChange)).toEqual([]);
    // ...but the stream was genuinely live, so the empty result above is not a false pass.
    expect(emissions.filter(StateChange.isState).length).toBeGreaterThan(0);
  });
});

const noOpHistory: TransactionHistoryService = { put: () => Effect.void };

const syncCapability = makeDefaultSyncCapability(
  { indexerClientConnection: { indexerHttpUrl: 'http://localhost:8088/api/v1/graphql' } },
  () => ({ transactionHistoryService: noOpHistory }),
);

/**
 * A liveness feed for doubles whose test is about the indexer subscription rather than the check.
 *
 * @remarks
 *   Every service supplies a feed, so one with no check to run says so. `Skipped` does not gate completion, which keeps
 *   these tests measuring the subscription behaviour they are about.
 */
const noCheck = () =>
  Stream.make<SyncUpdate[]>({
    type: 'IndexerLiveness',
    verdict: IndexerLiveness.Skipped({ reason: 'no-liveness-feed' }),
  });

/** A subscription that reports a fully synchronized wallet, then dies — an indexer WebSocket dropping mid-session. */
const dyingSyncService: SyncService<CoreWallet, SyncUpdate> = {
  livenessUpdates: noCheck,
  updates: () =>
    Stream.concat(
      Stream.make<SyncUpdate[]>(
        {
          type: 'IndexerLiveness',
          verdict: IndexerLiveness.InSync({ indexerHeight: 1_000n, finalizedHeight: 1_000n }),
        },
        { type: 'UnshieldedTransactionsProgress', highestTransactionId: 0, protocolVersion: 0 },
      ),
      Stream.fail(new SyncWalletError({ message: 'websocket closed' })),
    ),
};

/** One put a history service received, and when on the clock. */
type PutCall = Readonly<{ update: UnshieldedUpdate; at: number }>;

/** A history service recording each put as it starts, with when on the clock; `land` can hold or fail a put. */
const recordingPuts = (
  land: (update: UnshieldedUpdate) => Effect.Effect<void, TransactionHistoryError> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<readonly PutCall[]>([]);
    const service: TransactionHistoryService = {
      put: (update) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => Ref.update(calls, Arr.append({ update, at }))),
          Effect.zipRight(land(update)),
        ),
    };
    return { service, puts: Ref.get(calls) };
  });

/** A gate a test opens; it opens by itself when the test's scope closes, so a failed assertion cannot hang the test. */
const gate = () => Effect.acquireRelease(Deferred.make<void>(), (opened) => Deferred.succeed(opened, undefined));

const temporarily = (update: UnshieldedUpdate) =>
  new TransactionHistoryError({
    message: `Failed to record ${update.transaction.hash}`,
    cause: new ServerError({ message: 'HTTP 503: Service Unavailable' }),
  });

const refusing = (update: UnshieldedUpdate) =>
  new TransactionHistoryError({
    message: `Failed to record ${update.transaction.hash}`,
    cause: new ClientError({ message: 'HTTP 400: Bad Request' }),
  });

const everyVersion = ProtocolVersion.makeRange(
  ProtocolVersion.MinSupportedVersion,
  ProtocolVersion.MaxSupportedVersion,
);

const paid = (id: number): UnshieldedUpdate =>
  fixtureTransaction({ id, protocolVersion: 9, createdUtxos: [fixtureUtxo(owner, BigInt(id) * 100n, id)] });

const failed = (id: number): UnshieldedUpdate =>
  fixtureTransaction({ id, protocolVersion: 9, createdUtxos: [fixtureUtxo(owner, 5n, id)], status: 'FAILURE' });

const owing = (...owed: readonly UnshieldedUpdate[]): CoreWallet => ({
  ...walletAt(0n),
  historyBacklog: HistoryBacklog.fromEntries(historyUpdateTrait, owed),
});

const owedHashes = (wallet: CoreWallet): readonly string[] =>
  historyOwedBy(wallet).map((owed) => owed.transaction.hash);

/** Seconds between consecutive puts. */
const gapsBetween = (calls: readonly PutCall[]): readonly number[] =>
  Arr.zipWith(Arr.drop(calls, 1), calls, (later, earlier) => (later.at - earlier.at) / 1000);

const letItRun = TestClock.adjust(Duration.zero);

const runTest = <A, E>(program: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestContext.TestContext)));

/** A sync service that delivers nothing, for a variant whose sync a test does not start. */
const silentSync: SyncService<CoreWallet, SyncUpdate> = {
  updates: () => Stream.never,
  livenessUpdates: () => Stream.never,
};

const builtConfiguration: DefaultV3Configuration = {
  networkId: NetworkId.NetworkId.Undeployed,
  indexerClientConnection: { indexerHttpUrl: 'http://unused:0' },
  txHistoryStorage: new InMemoryTransactionHistoryStorage(UnshieldedTransactionHistoryEntrySchema),
};

/**
 * Starts a variant its builder built with `transactionHistoryService` and `sync` on `initial`, in a scope of its own,
 * without starting its sync. The drainer draws no jitter, so a retry falls exactly on its backoff. A test may close the
 * scope itself; otherwise it closes when the test ends.
 */
const startBuilt = (
  transactionHistoryService: TransactionHistoryService,
  initial: CoreWallet,
  sync: SyncService<CoreWallet, SyncUpdate> = silentSync,
) =>
  Effect.gen(function* () {
    const stateRef = yield* SubscriptionRef.make(initial);
    const scope = yield* Scope.make();
    // Closed without waiting: a put the test still holds in storage is released by the test's gates, which open after
    // this runs.
    yield* Effect.addFinalizer(() => Effect.forkDaemon(Scope.close(scope, Exit.void)));
    const variant = new V3Builder()
      .withDefaults()
      .withSync(() => sync, makeDefaultSyncCapability)
      .withTransactionHistory(() => transactionHistoryService)
      .build(builtConfiguration);
    const running = yield* variant
      .start({ stateRef, activationRange: everyVersion })
      .pipe(Effect.withRandom(Random.fixed([0])), Effect.provideService(Scope.Scope, scope));
    return { stateRef, scope, running };
  });

describe('the V3 variant writing the history its state owes', () => {
  it('should put every transaction a restored state owes as soon as the variant starts, oldest first, exactly as owed, before its sync is started, then owe nothing', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingPuts();
        const owed = [paid(1), failed(2)];
        const { stateRef } = yield* startBuilt(history.service, owing(...owed));

        yield* letItRun;

        expect((yield* history.puts).map(({ update }) => update)).toEqual(owed);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should owe each transaction until its own put lands, so a snapshot taken meanwhile still holds it', () =>
    runTest(
      Effect.gen(function* () {
        const firstLands = yield* gate();
        const secondLands = yield* gate();
        const history = yield* recordingPuts((update) =>
          Deferred.await(update.transaction.hash === 'hash-1' ? firstLands : secondLands),
        );
        const owed = [paid(1), paid(2)];
        const { stateRef } = yield* startBuilt(history.service, owing(...owed));

        yield* letItRun;
        // The premise: both puts are in storage.
        expect((yield* history.puts).map(({ update }) => update.transaction.hash)).toEqual(['hash-1', 'hash-2']);
        expect(historyOwedBy(yield* SubscriptionRef.get(stateRef))).toEqual(owed);
        yield* Deferred.succeed(secondLands, undefined);
        yield* letItRun;
        const owedOnceTheSecondLanded = owedHashes(yield* SubscriptionRef.get(stateRef));
        yield* Deferred.succeed(firstLands, undefined);
        yield* letItRun;

        expect(owedOnceTheSecondLanded).toEqual(['hash-1']);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should put a transaction again a second after its put fails, even when the failure says a request was refused, because the storage may take it later, and owe nothing once a put lands', () =>
    runTest(
      Effect.gen(function* () {
        const failedOnce = yield* Ref.make(false);
        const history = yield* recordingPuts((update) =>
          Ref.getAndSet(failedOnce, true).pipe(
            Effect.flatMap((already) => (already ? Effect.void : Effect.fail(refusing(update)))),
          ),
        );
        const { stateRef } = yield* startBuilt(history.service, owing(paid(1)));

        yield* letItRun;
        yield* TestClock.adjust(Duration.seconds(1));

        expect((yield* history.puts).map(({ at }) => at)).toEqual([0, 1000]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should keep putting a transaction whose puts fail, at most 30 s apart for ten minutes after the first failure, then once a minute, and keep owing it', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingPuts((update) => Effect.fail(temporarily(update)));
        const { stateRef } = yield* startBuilt(history.service, owing(paid(1)));

        yield* TestClock.adjust(Duration.seconds(721));

        expect(gapsBetween(yield* history.puts)).toEqual([1, 2, 4, 8, 16, ...Arr.replicate(30, 19), 60, 60]);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual(['hash-1']);
      }),
    ));

  it('should wait for a put already in storage when the variant closes, and owe nothing for that transaction once closed', () =>
    runTest(
      Effect.gen(function* () {
        const storageAnswers = yield* gate();
        const history = yield* recordingPuts(() => Deferred.await(storageAnswers));
        const { stateRef, scope } = yield* startBuilt(history.service, owing(paid(1)));

        yield* letItRun;
        const closing = yield* Effect.fork(Scope.close(scope, Exit.void));
        yield* letItRun;
        const closedBeforeThePutEnded = Option.isSome(yield* Fiber.poll(closing));
        yield* Deferred.succeed(storageAnswers, undefined);
        yield* Fiber.join(closing);

        expect((yield* history.puts).map(({ update }) => update.transaction.hash)).toEqual(['hash-1']);
        expect(closedBeforeThePutEnded).toBe(false);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));

  it('should stop waiting to put a transaction again when the variant closes, and leave it owed in its state', () =>
    runTest(
      Effect.gen(function* () {
        const history = yield* recordingPuts((update) => Effect.fail(temporarily(update)));
        const { stateRef, scope } = yield* startBuilt(history.service, owing(paid(1)));

        yield* letItRun;
        yield* Scope.close(scope, Exit.void);
        yield* TestClock.adjust(Duration.minutes(5));

        expect(yield* history.puts).toHaveLength(1);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual(['hash-1']);
      }),
    ));

  it('should owe each transaction its sync applies in the state that applies it, then put it exactly as delivered, so the history gets every one', () =>
    runTest(
      Effect.gen(function* () {
        const delivered = [paid(1), failed(2), paid(3)];
        const putsLand = yield* gate();
        const history = yield* recordingPuts(() => Deferred.await(putsLand));
        const sync: SyncService<CoreWallet, SyncUpdate> = {
          updates: (state) =>
            Stream.fromIterable(
              delivered.filter((update) => BigInt(update.transaction.id) > state.progress.appliedId),
            ).pipe(Stream.concat(Stream.never)),
          livenessUpdates: () => Stream.never,
        };
        const { stateRef, running } = yield* startBuilt(history.service, walletAt(0n), sync);

        yield* running.startSyncInBackground();
        yield* letItRun;
        const applied = yield* SubscriptionRef.get(stateRef);
        yield* Deferred.succeed(putsLand, undefined);
        yield* letItRun;

        expect(applied.progress.appliedId).toBe(3n);
        expect(historyOwedBy(applied)).toEqual(delivered);
        expect((yield* history.puts).map(({ update }) => update)).toEqual(delivered);
        expect(owedHashes(yield* SubscriptionRef.get(stateRef))).toEqual([]);
      }),
    ));
});

describe('RunningV3Variant.startSync', () => {
  it('should clear isConnected when the sync stream fails, so a dead subscription cannot keep reporting synced', async () => {
    // `isConnected` was written true on every progress update and cleared nowhere: it latched. When the subscription
    // dropped, the stream failed into its retry backoff with the wallet still holding isConnected: true, a caught-up
    // cursor, and the last liveness verdict — so `isCompleteWithin()` reported a wallet connected to nothing as
    // synchronized, for up to the full backoff (capped at two minutes) or an entire indexer outage. The liveness check
    // cannot catch this one: the indexer itself may be healthy — it is this wallet's subscription that is dead — so
    // the connection flag is the only truthful signal, and it must go false the moment the stream does.
    const program = Effect.gen(function* () {
      const stateRef = yield* SubscriptionRef.make(CoreWallet.init(owner, 'undeployed'));
      const scope = yield* Scope.make();

      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange },
        // Type cast required because: startSync exercises only the sync service and capability; building the full
        // context would drag transacting, serialization and key material into a test about a connection flag.
        {
          syncService: dyingSyncService,
          syncCapability,
          transactionHistoryService: noOpHistory,
        } as unknown as RunningV3Variant.Context<string, SyncUpdate>,
      );

      // Subscribed before sync starts, so no intermediate state can slip past between replay and live changes.
      const firstDisconnectAfterConnect = yield* Effect.fork(
        stateRef.changes.pipe(
          Stream.map((wallet) => wallet.progress),
          // Drop everything up to and including the moment the update latched the flag true...
          Stream.dropUntil((progress) => progress.isConnected),
          // ...then wait for it to be cleared. Carrying the whole progress out, so completion is asserted on the same
          // state the flag was observed on.
          Stream.filter((progress) => !progress.isConnected),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow();

      yield* variant.startSyncInBackground().pipe(Effect.provideService(Scope.Scope, scope));

      const progressAfterFailure = yield* firstDisconnectAfterConnect.await.pipe(
        Effect.flatten,
        // Both abnormal endings are defects, not expected failures: the state stream cannot end while its ref lives,
        // and the timeout firing is precisely the bug under test.
        Effect.flatMap(Option.match({ onNone: () => Effect.dieMessage('state stream ended'), onSome: Effect.succeed })),
        Effect.timeoutFailCause({
          duration: Duration.seconds(3),
          onTimeout: () => Cause.die(new Error('isConnected was never cleared after the sync stream failed')),
        }),
      );

      yield* Scope.close(scope, Exit.void);

      return progressAfterFailure;
    });

    const progress = await Effect.runPromise(Effect.scoped(program));

    expect(progress.isConnected).toBe(false);
    // The cursor is caught up and the last verdict is InSync — without the cleared flag, this wallet would count as
    // fully synchronized while connected to nothing. This is the assertion the whole feature's premise implies.
    expect(progress.isStrictlyComplete()).toBe(false);
  });

  it(
    'should build the liveness feed once at wallet scope, so an indexer-stream retry does not restart the poller',
    { timeout: 10_000 },
    async () => {
      // `updates()` fails and is rebuilt by the variant's retry — that is its contract. The liveness feed must not be
      // torn down with it: rebuilding it on every retry reconnects its node client each time and silences verdicts
      // during exactly the windows — indexer outages — the check exists for. The feed's lifetime is the wallet's.
      const builds = { indexer: 0, liveness: 0 };

      const retryingSyncService: SyncService<CoreWallet, SyncUpdate> = {
        updates: () => {
          builds.indexer += 1;
          return Stream.concat(
            Stream.make<SyncUpdate[]>({
              type: 'UnshieldedTransactionsProgress',
              highestTransactionId: 0,
              protocolVersion: 0,
            }),
            Stream.fail(new SyncWalletError({ message: 'websocket closed' })),
          );
        },
        livenessUpdates: () => {
          builds.liveness += 1;
          return Stream.concat(
            Stream.make<SyncUpdate[]>({
              type: 'IndexerLiveness',
              verdict: IndexerLiveness.InSync({ indexerHeight: 1_000n, finalizedHeight: 1_000n }),
            }),
            // Held open: a real verdict stream never ends, and an ending one would mask a feed that was rebuilt.
            Stream.never,
          );
        },
      };

      const program = Effect.gen(function* () {
        const stateRef = yield* SubscriptionRef.make(CoreWallet.init(owner, 'undeployed'));
        const scope = yield* Scope.make();

        const variant = new RunningV3Variant(
          scope,
          { stateRef, activationRange },
          // Type cast required because: startSync exercises only the sync service and capability; building the full
          // context would drag transacting, serialization and key material into a test about feed ownership.
          {
            syncService: retryingSyncService,
            syncCapability,
            transactionHistoryService: noOpHistory,
          } as unknown as RunningV3Variant.Context<string, SyncUpdate>,
        );

        const verdictArrived = yield* Effect.fork(
          stateRef.changes.pipe(
            Stream.filter((wallet) => IndexerLiveness.isInSync(wallet.progress.indexerLiveness)),
            Stream.runHead,
          ),
        );
        yield* Effect.yieldNow();

        yield* variant.startSyncInBackground().pipe(Effect.provideService(Scope.Scope, scope));

        // Wait through at least one retry of the indexer stream — the rebuild the liveness feed must survive.
        yield* Effect.sync(() => builds.indexer).pipe(
          Effect.repeat({ until: (count) => count >= 2, schedule: Schedule.spaced(Duration.millis(50)) }),
          Effect.timeoutFailCause({
            duration: Duration.seconds(8),
            onTimeout: () => Cause.die(new Error('the indexer stream was never retried')),
          }),
        );

        yield* verdictArrived.await.pipe(
          Effect.flatten,
          Effect.flatMap(
            Option.match({ onNone: () => Effect.dieMessage('state stream ended'), onSome: Effect.succeed }),
          ),
          Effect.timeoutFailCause({
            duration: Duration.seconds(3),
            onTimeout: () => Cause.die(new Error('no liveness verdict ever reached the wallet state')),
          }),
        );

        yield* Scope.close(scope, Exit.void);

        return builds;
      });

      const observed = await Effect.runPromise(Effect.scoped(program));

      expect(observed.indexer).toBeGreaterThanOrEqual(2);
      expect(observed.liveness).toBe(1);
    },
  );

  it('should report Skipped when the sync service runs no check, so a custom source can still report synced', async () => {
    // `Unknown` is the progress default and gates completion, so a source that will never be checked has to say so or
    // the wallet is blocked forever, with no error and no log. Every service supplies a feed — the field is required —
    // so one with no check to run reports it through that feed rather than by leaving the field out, and the variant
    // has no absence to interpret.
    const feedlessSyncService: SyncService<CoreWallet, SyncUpdate> = {
      updates: () =>
        Stream.concat(
          Stream.make<SyncUpdate[]>({
            type: 'UnshieldedTransactionsProgress',
            highestTransactionId: 0,
            protocolVersion: 0,
          }),
          // Held open: a live subscription does not end.
          Stream.never,
        ),
      livenessUpdates: () =>
        Stream.make<SyncUpdate[]>({
          type: 'IndexerLiveness',
          verdict: IndexerLiveness.Skipped({ reason: 'no-liveness-feed' }),
        }),
    };

    const program = Effect.gen(function* () {
      const stateRef = yield* SubscriptionRef.make(CoreWallet.init(owner, 'undeployed'));
      const scope = yield* Scope.make();

      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange },
        // Type cast required because: the test exercises only the sync service and capability; building the full
        // context would drag transacting, serialization and key material into a test about the liveness default.
        {
          syncService: feedlessSyncService,
          syncCapability,
          transactionHistoryService: noOpHistory,
        } as unknown as RunningV3Variant.Context<string, SyncUpdate>,
      );

      const connected = yield* Effect.fork(
        stateRef.changes.pipe(
          Stream.filter((wallet) => wallet.progress.isConnected),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow();

      yield* variant.startSyncInBackground().pipe(Effect.provideService(Scope.Scope, scope));

      yield* connected.await.pipe(
        Effect.flatten,
        Effect.timeoutFailCause({
          duration: Duration.seconds(3),
          onTimeout: () => Cause.die(new Error('the progress update never reached the wallet state')),
        }),
      );

      const wallet = yield* SubscriptionRef.get(stateRef);
      yield* Scope.close(scope, Exit.void);

      return wallet.progress;
    });

    const progress = await Effect.runPromise(Effect.scoped(program));

    expect(progress.indexerLiveness).toStrictEqual(IndexerLiveness.Skipped({ reason: 'no-liveness-feed' }));
    // The user-visible symptom: connected, caught up, and still never "synced".
    expect(progress.isStrictlyComplete()).toBe(true);
  });

  it('should build the liveness feed from the verdict the wallet holds when sync starts, so a carried Behind survives', async () => {
    // A hand-over starts the next variant on the state the migration carried, `Behind` included. The sync service seeds
    // its feed from the state it is handed, so the variant must hand over that state as it stands: handed a fresh one,
    // the feed would start at `Unknown`, and its first failed poll would publish `Unavailable`, which does not gate,
    // releasing `waitForSyncedState` and the facade's `isSynced` over an indexer already proven stale.
    const behind = IndexerLiveness.Behind({ indexerHeight: 900n, finalizedHeight: 1_000n, lag: 100n });

    const program = Effect.gen(function* () {
      const handed = yield* Deferred.make<IndexerLiveness.IndexerLiveness>();

      const recordingSyncService: SyncService<CoreWallet, SyncUpdate> = {
        updates: () => Stream.never,
        livenessUpdates: (state) =>
          Stream.fromEffect(Deferred.succeed(handed, state.progress.indexerLiveness)).pipe(
            Stream.flatMap(() => Stream.never),
          ),
      };

      // Set after the variant is built, as the runtime's state is by the time sync starts, so a variant that read the
      // state any earlier would hand over the fresh wallet's `Unknown`.
      const stateRef = yield* SubscriptionRef.make(CoreWallet.init(owner, 'undeployed'));
      const scope = yield* Scope.make();

      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange },
        // Type cast required because: the test exercises only the sync service and capability; building the full
        // context would drag transacting, serialization and key material into a test about the feed's seed.
        {
          syncService: recordingSyncService,
          syncCapability,
          transactionHistoryService: noOpHistory,
        } as unknown as RunningV3Variant.Context<string, SyncUpdate>,
      );

      yield* SubscriptionRef.update(stateRef, (wallet) =>
        CoreWallet.updateProgress(wallet, { indexerLiveness: behind }),
      );

      yield* variant.startSyncInBackground().pipe(Effect.provideService(Scope.Scope, scope));

      const seed = yield* Deferred.await(handed).pipe(
        Effect.timeoutFailCause({
          duration: Duration.seconds(3),
          onTimeout: () => Cause.die(new Error('the liveness feed was never built')),
        }),
      );

      yield* Scope.close(scope, Exit.void);

      return seed;
    });

    expect(await Effect.runPromise(Effect.scoped(program))).toStrictEqual(behind);
  });

  it('should treat a subscription that ends cleanly as dropped, clearing isConnected and rebuilding it', async () => {
    // The indexer closes a subscription with a graphql-ws `complete` when its own stream ends; the client turns that
    // into a clean stream end. A live wallet's update source has no legitimate end — every source is open-ended — so an
    // end is a dropped connection by another name. Without this, the sync fiber simply finished: no retry, no flag
    // reset, and the wallet went on reporting itself synchronized while no further transaction could ever reach it.
    const builds = { indexer: 0 };

    const endingSyncService: SyncService<CoreWallet, SyncUpdate> = {
      livenessUpdates: noCheck,
      updates: () => {
        builds.indexer += 1;
        return builds.indexer === 1
          ? // The first subscription reports a caught-up wallet, then the indexer completes it.
            Stream.make<SyncUpdate[]>({
              type: 'UnshieldedTransactionsProgress',
              highestTransactionId: 0,
              protocolVersion: 0,
            })
          : // The rebuilt one says nothing, so the flag the retry cleared stays observable.
            Stream.never;
      },
    };

    const program = Effect.gen(function* () {
      const stateRef = yield* SubscriptionRef.make(CoreWallet.init(owner, 'undeployed'));
      const scope = yield* Scope.make();

      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange },
        // Type cast required because: the test exercises only the sync service and capability; building the full
        // context would drag transacting, serialization and key material into a test about subscription lifetime.
        {
          syncService: endingSyncService,
          syncCapability,
          transactionHistoryService: noOpHistory,
        } as unknown as RunningV3Variant.Context<string, SyncUpdate>,
      );

      yield* variant.startSyncInBackground().pipe(Effect.provideService(Scope.Scope, scope));

      // Give the retry a bounded chance to rebuild the subscription; the assertions below decide the outcome.
      yield* Effect.sync(() => builds.indexer).pipe(
        Effect.repeat({ until: (count) => count >= 2, schedule: Schedule.spaced(Duration.millis(50)) }),
        Effect.timeoutOption(Duration.seconds(5)),
      );

      const wallet = yield* SubscriptionRef.get(stateRef);
      yield* Scope.close(scope, Exit.void);

      return { progress: wallet.progress, builds: builds.indexer };
    });

    const observed = await Effect.runPromise(Effect.scoped(program));

    expect(observed.builds).toBeGreaterThanOrEqual(2);
    expect(observed.progress.isConnected).toBe(false);
    expect(observed.progress.isStrictlyComplete()).toBe(false);
  });
});

describe('RunningV3Variant balancing', () => {
  const NIGHT = ledger.nativeToken().raw;
  const ttl = DateOps.addSeconds(new Date(), 1800);
  const receiver = Buffer.alloc(32, 7).toString('hex');

  /** A transaction whose fallible section owes `value` Night, so balancing it must select a coin. */
  const payment = (value: bigint): ledger.UnprovenTransaction => {
    const intent = ledger.Intent.new(ttl);
    intent.fallibleUnshieldedOffer = ledger.UnshieldedOffer.new([], [{ owner: receiver, type: NIGHT, value }], []);
    return ledger.Transaction.fromParts(NetworkId.NetworkId.Undeployed, undefined, undefined, intent);
  };

  const inputIdsOf = (
    transaction: ledger.Transaction<ledger.SignatureEnabled, ledger.Proofish, ledger.Bindingish> | undefined,
  ): ReadonlyArray<string> =>
    Arr.fromIterable(transaction?.intents?.values() ?? []).flatMap((intent) =>
      (intent.fallibleUnshieldedOffer?.inputs ?? []).map((input) => `${input.intentHash}#${input.outputNo}`),
    );

  /**
   * A prover for transactions with no shielded or contract parts, which have no proofs to make. Proving through it
   * leaves the intent unbound, so the result can still be balanced in place, unlike `mockProve`, which binds it.
   */
  const noProofsToMake: ledger.ProvingProvider = {
    check: () => Promise.reject(new Error('an unshielded-only transaction has nothing to check')),
    prove: () => Promise.reject(new Error('an unshielded-only transaction has nothing to prove')),
    lookupKey: () => Promise.resolve(undefined),
  };

  type BalanceCall = (
    variant: RunningV3Variant<string, SyncUpdate>,
  ) => Effect.Effect<
    ledger.Transaction<ledger.SignatureEnabled, ledger.Proofish, ledger.Bindingish> | undefined,
    WalletError
  >;

  /** Each way to balance in place, with the transaction it takes built up front so only the balancing is queued. */
  const balancings: ReadonlyArray<{ method: string; prepare: (value: bigint) => Promise<BalanceCall> }> = [
    {
      method: 'balanceUnprovenTransaction',
      prepare: (value) => Promise.resolve((variant) => variant.balanceUnprovenTransaction(payment(value))),
    },
    {
      method: 'balanceUnboundTransaction',
      prepare: (value) =>
        payment(value)
          .prove(noProofsToMake, ledger.CostModel.initialCostModel())
          .then((unbound) => (variant) => variant.balanceUnboundTransaction(unbound)),
    },
  ];

  /** Runs `use` against a variant holding one 100-Night coin per entry of `coinCount`, and returns its final state. */
  const withVariantHolding = <A, E>(
    coinCount: number,
    use: (variant: RunningV3Variant<string, SyncUpdate>) => Effect.Effect<A, E>,
  ): Promise<{ result: Exit.Exit<A, E>; finalState: CoreWallet }> =>
    Effect.gen(function* () {
      const utxos = Arr.makeBy(coinCount, (outputNo) => fixtureUtxo(owner, 100n, outputNo));
      const stateRef = yield* SubscriptionRef.make(
        CoreWallet.restore(
          UnshieldedState.restore(utxos, []),
          owner,
          { appliedId: 0n, highestTransactionId: 0n },
          ProtocolVersion.ProtocolVersion(1n),
          NetworkId.NetworkId.Undeployed,
        ),
      );
      const scope = yield* Scope.make();
      const transactingCapability = makeDefaultTransactingCapability(
        { networkId: NetworkId.NetworkId.Undeployed },
        () => ({
          coinSelection: chooseCoin,
          coinsAndBalancesCapability: makeDefaultCoinsAndBalancesCapability(),
          keysCapability: makeDefaultKeysCapability(),
        }),
      );
      const variant = new RunningV3Variant(
        scope,
        { stateRef, activationRange },
        // Type cast required because: balancing reads only the transacting capability; building the full context
        // would drag sync, serialization and signing into a test about bookings.
        { transactingCapability } as unknown as RunningV3Variant.Context<string, SyncUpdate>,
      );
      const result = yield* Effect.exit(use(variant));
      const finalState = yield* SubscriptionRef.get(stateRef);
      yield* Scope.close(scope, Exit.void);
      return { result, finalState };
    }).pipe(Effect.runPromise);

  describe.each(balancings)('through $method', ({ prepare }) => {
    it('should keep the coins each balance books, so two balances queued on one wallet never spend the same coin', async () => {
      const [first, second] = await Promise.all([prepare(50n), prepare(50n)]);
      const { result, finalState } = await withVariantHolding(2, (variant) =>
        Effect.all([first(variant), second(variant)], { concurrency: 'unbounded' }),
      );

      const [firstBalanced, secondBalanced] = Exit.getOrElse(result, (cause) => {
        throw Cause.squash(cause);
      });
      const firstIds = inputIdsOf(firstBalanced);
      const secondIds = inputIdsOf(secondBalanced);

      // Both balances must have selected a coin, or an empty intersection would prove nothing.
      expect(firstIds).toHaveLength(1);
      expect(secondIds).toHaveLength(1);
      expect(Arr.intersection(firstIds, secondIds)).toEqual([]);
      expect(HashMap.size(finalState.state.availableUtxos)).toBe(0);
      expect(HashMap.size(finalState.state.pendingUtxos)).toBe(2);
    });

    it('should fail a queued balance with insufficient funds once the other has booked the only coin', async () => {
      const [first, second] = await Promise.all([prepare(50n), prepare(50n)]);
      const { result, finalState } = await withVariantHolding(1, (variant) =>
        Effect.all([first(variant), second(variant)], { concurrency: 'unbounded', mode: 'either' }),
      );

      const outcomes = Exit.getOrElse(result, (cause) => {
        throw Cause.squash(cause);
      });

      expect(outcomes.filter(Either.isRight)).toHaveLength(1);
      expect(outcomes.filter(Either.isLeft).map((outcome) => outcome.left)).toEqual([
        expect.any(InsufficientFundsError),
      ]);
      expect(HashMap.size(finalState.state.availableUtxos)).toBe(0);
      expect(HashMap.size(finalState.state.pendingUtxos)).toBe(1);
    });
  });
});
