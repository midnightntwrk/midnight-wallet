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

/**
 * Restoring a snapshot into the variant that wrote it, through the wallet class an application holds.
 *
 * @remarks
 *   `restore.test.ts` pins the routing helpers on hand-built envelopes, and the runtime pins `startAtVariant` over
 *   synthetic variants. Neither says that the two meet correctly in a shipped forking wallet, which is the composition
 *   an application actually calls: peek at the snapshot, resolve the variant that owns the version it declares,
 *   deserialize with _that_ variant's deserializer, and start there.
 *
 *   Both epochs are pinned in one file on purpose. A router that always answered with the head variant would pass the
 *   ledger-v8 half and fail the ledger-v9 one; a router that always answered with the last registration would do the
 *   reverse. Only routing on the snapshot's own declared version passes both.
 *
 *   The third case is the awkward one: a snapshot taken _during_ a crossing. A migrated wallet holds its whole tree
 *   immediately, but not the hashes over it — those need secret keys the migration has none of — and an application may
 *   serialize in that window. Restoring must bring such a snapshot back rather than refusing it as inconsistent, and
 *   the resumed sync must finish the job.
 *
 *   The snapshots are the suite's own: each is written by a running wallet through `serializeState()`, so what is
 *   restored is what this package actually produces rather than a fixture that could drift from it.
 */

import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import {
  InMemoryTransactionHistoryStorage,
  NetworkId,
  type ProtocolState,
  ProtocolVersion,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { ForkSimulator, V8, V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { Deferred, Duration, Effect, Option, Ref, Schedule, Stream, pipe } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it } from 'vitest';
import { peekProtocolVersion } from '../Restore.js';
import { type CoreWallet as V1CoreWallet, V1Tag } from '../v1/index.js';
import { type CoreWallet, TransactionHistory, V2Tag } from '../v2/index.js';
import { type ForkWallet, makeForkWallet } from './forkHarness.js';
import {
  type MintedCoin,
  makePayingV9Chain,
  mintable,
  v9Payment,
  v8Payment,
  translationStub,
} from './translationStub.js';
import {
  awaitingCoinHashes,
  coinIndices,
  coinValues,
  eitherCoreStateOf,
  totalValue,
  treeSize,
} from './forkWalletAssertions.js';

const networkId = NetworkId.NetworkId.Undeployed;

/** Where the wallet registers its V2 variant. */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);
/** A chain that has already forked — past the boundary rather than exactly at it. */
const v9Version = ProtocolVersion.ProtocolVersion(9n);
/** A chain that has not — a version the V1 variant owns. */
const v8Version = ProtocolVersion.ProtocolVersion(5n);

const forkBlock = 4n;

const seed = Buffer.alloc(32, 42);
const otherSeed = Buffer.alloc(32, 43);

const walletValues = [100n, 200n] as const;
const walletTotal = walletValues.reduce((sum, value) => sum + value, 0n);

const walletRecipient = () => {
  const keys = ledgerV8.ZswapSecretKeys.fromSeed(seed);
  return { coinPublicKey: keys.coinPublicKey, encryptionPublicKey: keys.encryptionPublicKey };
};

const strangerRecipient = () => {
  const keys = ledgerV8.ZswapSecretKeys.fromSeed(otherSeed);
  return { coinPublicKey: keys.coinPublicKey, encryptionPublicKey: keys.encryptionPublicKey };
};

const chainCoins = (): readonly MintedCoin[] =>
  walletValues.map((value) => mintable(ledgerV8.shieldedToken().raw, value, walletRecipient()));

/**
 * The same coins with a stranger's between them, for the crossing case.
 *
 * @remarks
 *   Interleaved so the crossing has a stranger's leaf to carry over: with the wallet's own coins packed at the bottom of
 *   the tree, a state that lost everything it does not own would still land its coins at the right indices, and the
 *   round trip would prove the easy half of itself.
 */
const crossingCoins = (): readonly MintedCoin[] => [
  mintable(ledgerV8.shieldedToken().raw, walletValues[0], walletRecipient()),
  mintable(ledgerV8.shieldedToken().raw, 50n, strangerRecipient()),
  mintable(ledgerV8.shieldedToken().raw, walletValues[1], walletRecipient()),
];
const crossingIndices = [0n, 2n];
const treeSizeAtCrossing = 3n;

/** A ledger-v8 chain stamped with `version` from its genesis block, paying the wallet one coin per block. */
const chainAt = (version: ProtocolVersion.ProtocolVersion, coins: readonly MintedCoin[]) =>
  Effect.gen(function* () {
    const chain = yield* V8.Simulator.init({
      networkId,
      protocolVersion: version,
      blockProducer: V8.immediateBlockProducer(undefined, V8.genesisStrictness),
    });
    yield* Effect.forEach(coins, (coin) => chain.submitTransaction(v8Payment(networkId, coin)), {
      discard: true,
    });
    return chain;
  });

/**
 * The ledger-v9 source for a wallet that never crossed: a chain that simply pays it.
 *
 * @remarks
 *   Both non-crossing cases start on a chain already stamped with the version their probe reports, so nothing about a
 *   fork is being modelled — the wallet has to learn its coins the ordinary way, by being paid on the chain it reads.
 */
const payingChainFor = (coins: readonly MintedCoin[], chain: V8.Simulator) =>
  Effect.gen(function* () {
    const genesisTime = yield* chain.query((state) => state.currentTime);
    return yield* makePayingV9Chain({
      networkId,
      protocolVersion: v9Version,
      genesisBlockNumber: forkBlock,
      genesisTime,
      blockProducer: V9.immediateBlockProducer(undefined, V9.genesisStrictness),
      coins,
    });
  });

/** A probe answering as a chain on `version` would. */
const chainReporting =
  (version: ProtocolVersion.ProtocolVersion): ChainVersionProbe =>
  () =>
    Promise.resolve(version);

/** The tag of the variant a wallet is running, read the way the harness reads it of the wallet it started. */
const runningTag = (wallet: ForkWallet['shielded']): Effect.Effect<string | symbol> =>
  pipe(
    wallet.runtime.currentVariant,
    Effect.map((current) => current.runningVariant.__polyTag__),
  );

/** The first state a restored wallet publishes, which is the one it was restored onto. */
const restoredState = (wallet: ForkWallet['shielded']) => Effect.promise(() => rx.firstValueFrom(wallet.state));

/**
 * The first state a restored wallet publishes that satisfies `predicate`, read off the runtime.
 *
 * @remarks
 *   The runtime's emission rather than the facade's, because what the crossing case asserts on — the carried payload — is
 *   a property of the variant's own state and not one the facade projects. Monotone predicates only: the stream keeps
 *   just the latest value.
 */
const restoredStates = (
  wallet: ForkWallet['shielded'],
  predicate: (state: ProtocolState.ProtocolState<V1CoreWallet | CoreWallet>) => boolean,
) =>
  pipe(
    wallet.runtime.stateChanges,
    Stream.filter(predicate),
    Stream.take(1),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

describe('a shielded wallet restoring a snapshot through the class it was started from', () => {
  it('restores a snapshot written below the boundary onto the V1 variant, with what it held', async () =>
    Effect.gen(function* () {
      const coins = chainCoins();
      const chain = yield* chainAt(v8Version, coins);
      const v9 = yield* payingChainFor(coins, chain);

      const wallet = yield* makeForkWallet({
        v8: chain,
        v9: Effect.succeed(v9),
        networkId,
        forkVersion,
        seed,
        chainVersionProbe: chainReporting(v8Version),
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;

      const synced = yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
      expect(yield* wallet.activeTag).toBe(V1Tag);

      const snapshot = yield* Effect.promise(() => wallet.shielded.serializeState());
      // The snapshot names the epoch that wrote it, which is the only thing the restore has to go on.
      expect(Option.getOrThrow(peekProtocolVersion(snapshot))).toBe(synced.state.protocolVersion);
      expect(synced.state.protocolVersion).toBeLessThan(forkVersion);

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      expect(yield* runningTag(restored)).toBe(V1Tag);

      const state = yield* restoredState(restored);
      // Not merely on the right side of the boundary: at the version the snapshot recorded, which is where the chain was.
      expect(state.protocolVersion).toBe(Option.getOrThrow(peekProtocolVersion(snapshot)));
      expect(coinValues(eitherCoreStateOf(state))).toEqual([...walletValues]);
      expect(eitherCoreStateOf(state).publicKeys).toStrictEqual(synced.state.publicKeys);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('restores a snapshot written at or past the boundary onto the V2 variant, with what it held', async () =>
    Effect.gen(function* () {
      const coins = chainCoins();
      const chain = yield* chainAt(v9Version, coins);
      const v9 = yield* payingChainFor(coins, chain);

      const wallet = yield* makeForkWallet({
        v8: chain,
        v9: Effect.succeed(v9),
        networkId,
        forkVersion,
        seed,
        chainVersionProbe: chainReporting(v9Version),
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;

      const synced = yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
      expect(yield* wallet.activeTag).toBe(V2Tag);

      const snapshot = yield* Effect.promise(() => wallet.shielded.serializeState());
      expect(Option.getOrThrow(peekProtocolVersion(snapshot))).toBe(synced.state.protocolVersion);
      expect(synced.state.protocolVersion).toBeGreaterThanOrEqual(forkVersion);

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      expect(yield* runningTag(restored)).toBe(V2Tag);

      const state = yield* restoredState(restored);
      // Not merely on the right side of the boundary: at the version the snapshot recorded, which is where the chain was.
      expect(state.protocolVersion).toBe(Option.getOrThrow(peekProtocolVersion(snapshot)));
      expect(coinValues(eitherCoreStateOf(state))).toEqual([...walletValues]);
      expect(eitherCoreStateOf(state).publicKeys).toStrictEqual(synced.state.publicKeys);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('restores a snapshot written mid-crossing, and completes it on resume', async () =>
    Effect.gen(function* () {
      const coins = crossingCoins();
      const fork = yield* ForkSimulator.init({
        networkId,
        forkBlock,
        forkVersion,
        v8BlockProducer: V8.immediateBlockProducer(undefined, V8.genesisStrictness),
        v9BlockProducer: V9.immediateBlockProducer(undefined, V9.genesisStrictness),
        translator: translationStub({ networkId, coins }),
      });
      // Withholding the ledger-v9 source is what holds the wallet in the mid-crossing window: the hand-over happens,
      // and the first sync update that would complete it cannot arrive, because nothing is answering yet. That is the
      // second a snapshot may land in.
      const answering = yield* Deferred.make<V9.Simulator>();

      const wallet = yield* makeForkWallet({
        v8: fork.v8,
        v9: Deferred.await(answering),
        networkId,
        forkVersion,
        seed,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;

      yield* Effect.forEach(coins, (coin) => fork.v8.submitTransaction(v8Payment(networkId, coin)), {
        discard: true,
      });
      yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
      const v9 = yield* fork.advanceToFork();

      const migration = yield* wallet.awaitMigration;
      expect(migration.to.coinCount).toBe(walletValues.length);
      expect(migration.to.firstFree).toBe(treeSizeAtCrossing);

      // Mid-crossing: on the V2 variant, holding its whole tree, with no hashes over it yet.
      const crossing = yield* wallet.awaitState((state) => awaitingCoinHashes(state.state));
      expect(yield* wallet.activeTag).toBe(V2Tag);
      expect(coinValues(crossing.state)).toEqual([...walletValues]);
      expect(treeSize(crossing.state)).toBe(treeSizeAtCrossing);

      const snapshot = yield* Effect.promise(() => wallet.shielded.serializeState());
      expect(Option.getOrThrow(peekProtocolVersion(snapshot))).toBe(forkVersion);

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      expect(yield* runningTag(restored)).toBe(V2Tag);

      // The tree survived the round trip, hashes still declared pending. The declaration is what makes this snapshot
      // loadable at all: a full state beside an empty hash map is otherwise exactly what deserialization refuses.
      const asRestored = yield* restoredStates(restored, () => true);
      expect(coinValues(asRestored.state)).toEqual([...walletValues]);
      expect(coinIndices(asRestored.state)).toEqual(crossingIndices);
      expect(treeSize(asRestored.state)).toBe(treeSizeAtCrossing);
      expect(awaitingCoinHashes(asRestored.state)).toBe(true);

      // The chain answers, and the resumed wallet finishes what the snapshot interrupted.
      yield* Deferred.succeed(answering, v9);
      yield* Effect.promise(() =>
        restored.start({
          v8: ledgerV8.ZswapSecretKeys.fromSeed(seed),
          v9: ledgerV9.ZswapSecretKeys.fromSeed(seed),
        }),
      );

      const resumed = yield* restoredStates(restored, (state) => !awaitingCoinHashes(state.state));
      expect(coinValues(resumed.state)).toEqual([...walletValues]);
      expect(coinIndices(resumed.state)).toEqual(crossingIndices);
      expect(treeSize(resumed.state)).toBe(treeSizeAtCrossing);
      expect(totalValue(resumed.state)).toBe(walletTotal);

      // And it goes on: the next commitment the chain produces lands on top of the tree it just rebuilt.
      const block = yield* v9.submitTransaction(
        v9Payment(networkId, mintable(ledgerV9.shieldedToken().raw, 500n, walletRecipient())),
      );
      const advanced = yield* restoredStates(restored, (state) => totalValue(state.state) === walletTotal + 500n);
      expect(coinIndices(advanced.state)).toEqual([...crossingIndices, treeSizeAtCrossing]);
      expect(advanced.state.progress.appliedIndex).toBe(block.number + 1n);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('restores a snapshot the V1 variant wrote after annotating the fork version onto V1, and crosses on start', async () =>
    Effect.gen(function* () {
      const coins = chainCoins();
      const fork = yield* ForkSimulator.init({
        networkId,
        forkBlock,
        forkVersion: v9Version,
        v8BlockProducer: V8.immediateBlockProducer(undefined, V8.genesisStrictness),
        v9BlockProducer: V9.immediateBlockProducer(undefined, V9.genesisStrictness),
        translator: translationStub({ networkId, coins }),
      });
      const answering = yield* Deferred.make<V9.Simulator>();

      const wallet = yield* makeForkWallet({
        v8: fork.v8,
        v9: Deferred.await(answering),
        networkId,
        forkVersion,
        seed,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;

      yield* Effect.forEach(coins, (coin) => fork.v8.submitTransaction(v8Payment(networkId, coin)), {
        discard: true,
      });
      const synced = yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
      expect(yield* wallet.activeTag).toBe(V1Tag);
      expect(synced.state.protocolVersion).toBeLessThan(forkVersion);

      // The window this case is about: the V1 sync has seen the chain reach the boundary and annotated that version
      // onto its state, and the runtime has not yet handed over. A snapshot taken now is V1 bytes stamped with a version
      // the V2 variant owns. Routing must send it to V1, the variant that wrote it: read by V2 as a mere format upgrade,
      // it would skip the cross-ledger migration and load ledger-v8 state as if it were ledger-v9.
      const written = yield* Effect.promise(() => wallet.shielded.serializeState());
      const snapshot = JSON.stringify({
        // Type cast required because: JSON.parse returns `any`, and the envelope is only ever spread back unchanged.
        ...(JSON.parse(written) as Record<string, unknown>),
        protocolVersion: String(forkVersion),
      });
      expect(Option.getOrThrow(peekProtocolVersion(snapshot))).toBe(forkVersion);

      const v9 = yield* fork.advanceToFork();
      yield* Deferred.succeed(answering, v9);

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      yield* Effect.promise(() =>
        restored.start({
          v8: ledgerV8.ZswapSecretKeys.fromSeed(seed),
          v9: ledgerV9.ZswapSecretKeys.fromSeed(seed),
        }),
      );

      yield* pipe(
        runningTag(restored),
        Effect.repeat({ until: (tag) => tag === V2Tag, schedule: Schedule.spaced('10 millis') }),
      );

      const crossed = yield* restoredStates(
        restored,
        (state) => !awaitingCoinHashes(state.state) && totalValue(state.state) === walletTotal,
      );
      expect(crossed.version).toBeGreaterThanOrEqual(forkVersion);
      expect(coinValues(crossed.state)).toEqual([...walletValues]);
      expect(totalValue(crossed.state)).toBe(walletTotal);
      expect(crossed.state.publicKeys).toStrictEqual(synced.state.publicKeys);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/** The hashes of what a snapshot owes its transaction history. */
const owedIn = (snapshot: string): readonly string[] =>
  ((JSON.parse(snapshot) as { historyBacklog?: readonly { hash: string }[] }).historyBacklog ?? []).map(
    (owed) => owed.hash,
  );

type ShieldedEntry = TransactionHistory.ShieldedTransactionHistoryEntry;

/** Keeps each shielded coin of one transaction once, however often a part of it is written. */
const mergeShieldedEntries = (existing: ShieldedEntry, incoming: ShieldedEntry): ShieldedEntry => ({
  ...existing,
  ...incoming,
  shielded:
    existing.shielded !== undefined && incoming.shielded !== undefined
      ? TransactionHistory.mergeShieldedSections(existing.shielded, incoming.shielded)
      : (incoming.shielded ?? existing.shielded),
});

/** A shielded history storage: an empty one, or one restored from what an earlier one serialized. */
const shieldedStorage = (serialized?: string) =>
  serialized === undefined
    ? new InMemoryTransactionHistoryStorage(
        TransactionHistory.ShieldedTransactionHistoryEntrySchema,
        mergeShieldedEntries,
      )
    : InMemoryTransactionHistoryStorage.restore(
        serialized,
        TransactionHistory.ShieldedTransactionHistoryEntrySchema,
        mergeShieldedEntries,
      );

type ShieldedStorage = ReturnType<typeof shieldedStorage>;

/** The values each recorded transaction received, smallest first, one list per transaction. */
const receivedPerTransaction = (storage: ShieldedStorage) =>
  Effect.promise(() => storage.getAll()).pipe(
    Effect.map((entries) =>
      entries
        .map((entry) => (entry.shielded?.receivedCoins ?? []).map((coin) => coin.value))
        .toSorted((a, b) => Number((a[0] ?? 0n) - (b[0] ?? 0n))),
    ),
  );

/** Retries `check` every 10 ms for up to two seconds, then returns what it last saw. */
const eventually = <A>(check: Effect.Effect<A>, until: (value: A) => boolean): Effect.Effect<A> =>
  check.pipe(
    Effect.filterOrFail(until),
    Effect.retry(Schedule.spaced(Duration.millis(10)).pipe(Schedule.upTo(Duration.seconds(2)))),
    Effect.orElse(() => check),
  );

/** What a {@link historyInto} service has seen, and the gate its lookups wait on. */
type HistoryProbe = Readonly<{
  /** The storage writes go into; a test swaps it to restore one from what an earlier one serialized. */
  storage: Ref.Ref<ShieldedStorage>;
  /** Completed by the test once the indexer is to answer; every lookup waits on it until then. */
  answers: Deferred.Deferred<void>;
  lookUps: Ref.Ref<number>;
  /** Lookups cut off before the indexer answered. */
  cut: Ref.Ref<number>;
  writes: Ref.Ref<number>;
}>;

const historyProbe: Effect.Effect<HistoryProbe> = Effect.gen(function* () {
  return {
    storage: yield* Ref.make(shieldedStorage()),
    answers: yield* Deferred.make<void>(),
    lookUps: yield* Ref.make(0),
    cut: yield* Ref.make(0),
    writes: yield* Ref.make(0),
  };
});

/**
 * History whose lookups wait until `probe.answers` is completed, and which writes through the built-in service into
 * whichever storage `probe.storage` holds; `probe` counts the lookups started, those cut off, and the writes.
 */
const historyInto = (probe: HistoryProbe): TransactionHistory.TransactionHistoryService => {
  const builtInFor = (txHistoryStorage: ShieldedStorage) =>
    TransactionHistory.makeDefaultTransactionHistoryService(
      { txHistoryStorage, indexerClientConnection: { indexerHttpUrl: 'http://unused:0' } },
      () => undefined,
    );
  const counted = <E>(write: (builtIn: ReturnType<typeof builtInFor>) => Effect.Effect<void, E>) =>
    Ref.get(probe.storage).pipe(
      Effect.flatMap((current) => write(builtInFor(current))),
      Effect.zipRight(Ref.update(probe.writes, (n) => n + 1)),
    );
  return {
    getTransactionDetails: (hash) =>
      Ref.update(probe.lookUps, (n) => n + 1).pipe(
        Effect.zipRight(
          Deferred.await(probe.answers).pipe(Effect.onInterrupt(() => Ref.update(probe.cut, (n) => n + 1))),
        ),
        Effect.as({
          hash,
          block: { hash: 'block-hash', height: 1, timestamp: 1_700_000_000 },
          status: 'SUCCESS' as const,
          identifiers: [],
        }),
      ),
    write: (change, metadata) => counted((builtIn) => builtIn.write?.(change, metadata) ?? Effect.void),
    put: (changes, metadata, protocolVersion) => counted((builtIn) => builtIn.put(changes, metadata, protocolVersion)),
  };
};

describe('a shielded wallet that owes its transaction history when it is saved', () => {
  /** A wallet on the V2 variant from the start, paid {@link walletValues}, whose history goes through `history`. */
  const paidWallet = (history: TransactionHistory.TransactionHistoryService) =>
    Effect.gen(function* () {
      const coins = chainCoins();
      const chain = yield* chainAt(v9Version, coins);
      const v9 = yield* payingChainFor(coins, chain);
      const wallet = yield* makeForkWallet({
        v8: chain,
        v9: Effect.succeed(v9),
        networkId,
        forkVersion,
        seed,
        chainVersionProbe: chainReporting(v9Version),
        v2History: history,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;
      yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      return wallet;
    });

  /** The number of lookups `probe` has seen, once there are at least {@link walletValues}' many or two seconds passed. */
  const lookingUpEveryPayment = (probe: HistoryProbe) =>
    eventually(Ref.get(probe.lookUps), (started) => started >= walletValues.length);

  it('should cut its lookups on stop and keep what it owes, then write each owed transaction once restored, however often it is started', async () =>
    Effect.gen(function* () {
      const probe = yield* historyProbe;
      const wallet = yield* paidWallet(historyInto(probe));
      // The premise: the wallet is looking each payment up when it is stopped.
      expect(yield* lookingUpEveryPayment(probe)).toBe(walletValues.length);

      yield* wallet.stop;
      const snapshot = yield* Effect.promise(() => wallet.shielded.serializeState());

      expect(yield* Ref.get(probe.cut)).toBe(walletValues.length);
      expect(yield* Ref.get(probe.writes)).toBe(0);
      expect(owedIn(snapshot)).toHaveLength(walletValues.length);

      yield* Deferred.succeed(probe.answers, undefined);
      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      const secretKeys = wallet.keys;
      yield* Effect.promise(() => restored.start(secretKeys));
      yield* Effect.promise(() => restored.start(secretKeys));

      const recorded = yield* eventually(
        Ref.get(probe.storage).pipe(Effect.flatMap(receivedPerTransaction)),
        (perTransaction) => perTransaction.length === walletValues.length,
      );
      // Time for a second drainer, were there one, to write again.
      yield* Effect.sleep(Duration.millis(200));
      expect(recorded).toEqual(walletValues.map((value) => [value]));
      expect(yield* Ref.get(probe.writes)).toBe(walletValues.length);
      expect(owedIn(yield* Effect.promise(() => restored.serializeState()))).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should lose no transaction when the app stops between storing the history and storing the snapshot, restoring only what it had stored', async () =>
    Effect.gen(function* () {
      const probe = yield* historyProbe;
      const wallet = yield* paidWallet(historyInto(probe));
      // The premise: the wallet is looking each payment up.
      expect(yield* lookingUpEveryPayment(probe)).toBe(walletValues.length);

      // An earlier save, stored whole: the snapshot S0 owes every payment, and the history H0 holds none.
      const s0 = yield* Effect.promise(() => wallet.shielded.serializeState());
      expect(owedIn(s0)).toHaveLength(walletValues.length);

      // The indexer answers, and the drainer writes them.
      yield* Deferred.succeed(probe.answers, undefined);
      expect(
        yield* eventually(
          Ref.get(probe.storage).pipe(Effect.flatMap(receivedPerTransaction)),
          (perTransaction) => perTransaction.length === walletValues.length,
        ),
      ).toEqual(walletValues.map((value) => [value]));

      // A new save: the snapshot S1 first, then the history H1. H1 is stored, and the app stops before storing S1.
      const s1 = yield* eventually(
        Effect.promise(() => wallet.shielded.serializeState()),
        (s) => owedIn(s).length === 0,
      );
      expect(owedIn(s1)).toEqual([]);
      const h1 = yield* Ref.get(probe.storage).pipe(
        Effect.flatMap((current) => Effect.promise(() => current.serialize())),
      );
      yield* wallet.stop;

      // Restored from what was stored: S0, and a storage restored from H1.
      const writtenBeforeTheRestore = yield* Ref.get(probe.writes);
      const fromH1 = shieldedStorage(h1);
      yield* Ref.set(probe.storage, fromH1);
      const restored = wallet.walletClass.restore(s0);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      const rewritten = yield* eventually(
        Ref.get(probe.writes).pipe(Effect.map((n) => n - writtenBeforeTheRestore)),
        (n) => n === walletValues.length,
      );
      expect(rewritten).toBe(walletValues.length);
      expect(
        owedIn(
          yield* eventually(
            Effect.promise(() => restored.serializeState()),
            (s) => owedIn(s).length === 0,
          ),
        ),
      ).toEqual([]);
      expect(yield* receivedPerTransaction(fromH1)).toEqual(walletValues.map((value) => [value]));
    }).pipe(Effect.scoped, Effect.runPromise));
});
