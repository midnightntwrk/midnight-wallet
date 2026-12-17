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
 *   `tryRestore.test.ts` pins what a snapshot the wallet cannot read does, and the runtime pins `startAtVariant` over
 *   synthetic variants. Neither says that the pieces meet correctly in a shipped forking wallet, which is the
 *   composition an application actually calls: peek at the snapshot, resolve the variant that owns the version it
 *   declares, deserialize with _that_ variant's deserializer, and start there.
 *
 *   Both epochs are pinned in one file on purpose. A router that always answered with the head variant would pass the
 *   ledger-v8 half and fail the ledger-v9 one; a router that always answered with the last registration would do the
 *   reverse. Only routing on the snapshot's own declared version passes both.
 *
 *   The snapshots are the suite's own: each is written by a running wallet through `serializeState()`, so what is
 *   restored is what this package actually produces rather than a fixture that could drift from it.
 */

import { DustSecretKey as V8SecretKey, LedgerParameters as V8LedgerParameters } from '@midnightntwrk/ledger-v8';
import { DustSecretKey as V9SecretKey } from '@midnightntwrk/ledger-v9';
import { DustSecretKey as V10SecretKey } from '@midnightntwrk/ledger-v10';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { Deferred, Duration, Effect, Option, Queue, Ref, Schedule, type Scope, Stream, pipe } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { peekProtocolVersion } from '../Restore.js';
import { V1Tag } from '../v1/RunningV1Variant.js';
import { DUST_EVENT_COUNT, type DustChain, buildDustChain, dustSeed } from '../v1/test/dustEvents.js';
import { V2Tag } from '../v2/RunningV2Variant.js';
import * as V2TransactionHistory from '../v2/TransactionHistory.js';
import { dustParameters as v9DustParameters } from '../v2/test/dustEvents.js';
import { type ForkWallet, makeForkWallet } from './forkHarness.js';
import { type TimelineEvent, numberedFrom } from './forkReplay.js';
import { balanceAt, dustCount, eitherCoreStateOf } from './forkWalletAssertions.js';
import { type DustStorage, dustStorage, receivedPerTransaction } from './historyStorage.js';

// Building a real dust chain (rewards + registrations through WASM) does not fit vitest's 5s default on a CI runner.
vi.setConfig({ testTimeout: 60_000 });

const networkId = NetworkId.NetworkId.Undeployed;

/** Where the wallet registers its V2 variant. */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);
/** A chain that has already forked — past the boundary rather than exactly at it. */
const v9Version = ProtocolVersion.ProtocolVersion(9n);
/** A chain that has not — a version the V1 variant owns. */
const v8Version = ProtocolVersion.ProtocolVersion(5n);

const dustParameters = {
  v8: V8LedgerParameters.initialParameters().dust,
  v9: v9DustParameters(),
};

/** A wallet pointed at a timeline every event of which is reported at `version`. */
const walletOnChainAt = (
  chain: DustChain,
  version: ProtocolVersion.ProtocolVersion,
  chainVersionProbe: ChainVersionProbe,
): Effect.Effect<ForkWallet, never, Scope.Scope> =>
  Effect.gen(function* () {
    const history: readonly TimelineEvent[] = numberedFrom(chain.eventBytes, 1, Number(version));
    const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
    const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

    const wallet = yield* makeForkWallet({
      v8: Stream.fromQueue(wire),
      replayed: Deferred.await(replayed),
      networkId,
      forkVersion,
      seed: dustSeed(),
      dustParameters,
      syncTime: chain.syncTime,
      chainVersionProbe,
    });
    yield* Effect.addFinalizer(() => wallet.stop);
    yield* wallet.start;

    yield* Queue.offer(wire, history);
    yield* Deferred.succeed(replayed, history);

    return wallet;
  });

/** A probe answering as a chain on `version` would. */
const chainReporting =
  (version: ProtocolVersion.ProtocolVersion): ChainVersionProbe =>
  () =>
    Promise.resolve(version);

/** The tag of the variant a wallet is running, read the way the harness reads it of the wallet it started. */
const runningTag = (wallet: ForkWallet['dust']): Effect.Effect<string | symbol> =>
  pipe(
    wallet.runtime.currentVariant,
    Effect.map((current) => current.runningVariant.__polyTag__),
  );

/** The first state a restored wallet publishes, which is the one it was restored onto. */
const restoredState = (wallet: ForkWallet['dust']) => Effect.promise(() => rx.firstValueFrom(wallet.state));

describe('a dust wallet restoring a snapshot through the class it was started from', () => {
  it('restores a snapshot written below the boundary onto the V1 variant, with what it held', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v8Version, chainReporting(v8Version));

      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V1Tag);

      const snapshot = yield* Effect.promise(() => wallet.dust.serializeState());
      // The snapshot names the epoch that wrote it, which is the only thing the restore has to go on.
      expect(Option.getOrThrow(peekProtocolVersion(snapshot))).toBe(synced.state.protocolVersion);
      expect(synced.state.protocolVersion).toBeLessThan(forkVersion);

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      expect(yield* runningTag(restored)).toBe(V1Tag);

      const state = yield* restoredState(restored);
      // Not merely on the right side of the boundary: at the version the snapshot recorded, which is where the chain was.
      expect(state.protocolVersion).toBe(Option.getOrThrow(peekProtocolVersion(snapshot)));
      expect(dustCount(eitherCoreStateOf(state))).toBe(DUST_EVENT_COUNT);
      expect(balanceAt(eitherCoreStateOf(state), chain.syncTime)).toBe(balanceAt(synced.state, chain.syncTime));
      expect(eitherCoreStateOf(state).publicKey.publicKey).toBe(synced.state.publicKey.publicKey);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('restores a snapshot written at or past the boundary onto the V2 variant, with what it held', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v9Version, chainReporting(v9Version));

      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V2Tag);

      const snapshot = yield* Effect.promise(() => wallet.dust.serializeState());
      expect(Option.getOrThrow(peekProtocolVersion(snapshot))).toBe(synced.state.protocolVersion);
      expect(synced.state.protocolVersion).toBeGreaterThanOrEqual(forkVersion);

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      expect(yield* runningTag(restored)).toBe(V2Tag);

      const state = yield* restoredState(restored);
      // Not merely on the right side of the boundary: at the version the snapshot recorded, which is where the chain was.
      expect(state.protocolVersion).toBe(Option.getOrThrow(peekProtocolVersion(snapshot)));
      expect(dustCount(eitherCoreStateOf(state))).toBe(DUST_EVENT_COUNT);
      expect(balanceAt(eitherCoreStateOf(state), chain.syncTime)).toBe(balanceAt(synced.state, chain.syncTime));
      expect(eitherCoreStateOf(state).publicKey.publicKey).toBe(synced.state.publicKey.publicKey);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('restores a snapshot the V1 variant wrote after annotating the fork version onto V1, and crosses on start', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
      const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

      const wallet = yield* makeForkWallet({
        v8: Stream.fromQueue(wire),
        replayed: Deferred.await(replayed),
        networkId,
        forkVersion,
        seed: dustSeed(),
        dustParameters,
        syncTime: chain.syncTime,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;
      yield* Queue.offer(wire, numberedFrom(chain.eventBytes, 1, Number(v8Version)));

      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V1Tag);
      expect(synced.state.protocolVersion).toBeLessThan(forkVersion);

      // The window this case is about: the V1 sync has seen the chain reach the boundary and annotated that version
      // onto its state, and the runtime has not yet handed over. A snapshot taken now is V1 bytes stamped with a version
      // the V2 variant owns. Routing must send it to V1, the variant that wrote it: read by V2 as a mere format upgrade,
      // it would skip the cross-ledger migration and keep ledger-v8 dust that the replay is about to deliver again.
      const written = yield* Effect.promise(() => wallet.dust.serializeState());
      const snapshot = JSON.stringify({
        // Type cast required because: JSON.parse returns `any`, and the envelope is only ever spread back unchanged.
        ...(JSON.parse(written) as Record<string, unknown>),
        protocolVersion: String(forkVersion),
      });
      expect(Option.getOrThrow(peekProtocolVersion(snapshot))).toBe(forkVersion);

      // The chain past the fork: the indexer's replay, numbered on from the boundary and reported at the v9 version.
      const boundaryId = DUST_EVENT_COUNT + 1;
      yield* Deferred.succeed(replayed, numberedFrom(chain.eventBytes, boundaryId, Number(v9Version)));

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      yield* Effect.promise(() =>
        restored.start({
          v8: V8SecretKey.fromSeed(dustSeed()),
          v9: V9SecretKey.fromSeed(dustSeed()),
          v10: V10SecretKey.fromSeed(dustSeed()),
        }),
      );

      yield* pipe(
        runningTag(restored),
        Effect.repeat({ until: (tag) => tag === V2Tag, schedule: Schedule.spaced('10 millis') }),
      );

      const crossed = yield* pipe(
        restored.runtime.stateChanges,
        Stream.filter((state) => dustCount(state.state) === DUST_EVENT_COUNT),
        Stream.take(1),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(crossed.version).toBeGreaterThanOrEqual(forkVersion);
      // Read from the replay, not carried: the cursor ends where the replay does.
      expect(crossed.state.progress.appliedIndex).toBe(BigInt(boundaryId + DUST_EVENT_COUNT - 1));
      expect(balanceAt(crossed.state, chain.syncTime)).toBe(balanceAt(synced.state, chain.syncTime));
      expect(crossed.state.publicKey.publicKey).toBe(synced.state.publicKey.publicKey);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/** The hashes of what a snapshot owes its transaction history. */
const owedIn = (snapshot: string): readonly string[] =>
  ((JSON.parse(snapshot) as { historyBacklog?: readonly { hash: string }[] }).historyBacklog ?? []).map(
    (owed) => owed.hash,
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
  storage: Ref.Ref<DustStorage>;
  /** Completed by the test once the indexer is to answer; every lookup waits on it until then. */
  answers: Deferred.Deferred<void>;
  lookUps: Ref.Ref<number>;
  /** Lookups cut off before the indexer answered. */
  cut: Ref.Ref<number>;
  writes: Ref.Ref<number>;
}>;

const historyProbe: Effect.Effect<HistoryProbe> = Effect.gen(function* () {
  return {
    storage: yield* Ref.make(dustStorage()),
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
const historyInto = (probe: HistoryProbe): V2TransactionHistory.TransactionHistoryService => {
  const builtInFor = (txHistoryStorage: DustStorage) =>
    V2TransactionHistory.makeDefaultTransactionHistoryService(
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
          fees: null,
        }),
      ),
    write: (change, metadata) => counted((builtIn) => builtIn.write?.(change, metadata) ?? Effect.void),
    put: (changes, metadata, protocolVersion) => counted((builtIn) => builtIn.put(changes, metadata, protocolVersion)),
  };
};

describe('a dust wallet that owes its transaction history when it is saved', () => {
  /**
   * A wallet on the V2 variant from the start, holding the chain's {@link DUST_EVENT_COUNT} dust, one per registration
   * transaction, whose history goes through `history`.
   */
  const syncedWallet = (history: V2TransactionHistory.TransactionHistoryService) =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
      const wallet = yield* makeForkWallet({
        v8: Stream.fromQueue(wire),
        replayed: Effect.succeed(numberedFrom(chain.eventBytes, 1, Number(v9Version))),
        networkId,
        forkVersion,
        seed: dustSeed(),
        dustParameters,
        syncTime: chain.syncTime,
        chainVersionProbe: chainReporting(v9Version),
        v2History: history,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;
      yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      return wallet;
    });

  /** The number of lookups `probe` has seen, once there are at least one per transaction or two seconds passed. */
  const lookingUpEveryTransaction = (probe: HistoryProbe) =>
    eventually(Ref.get(probe.lookUps), (started) => started >= DUST_EVENT_COUNT);

  /** Each of `hashes` recorded once, with the one dust UTxO its registration gave the wallet. */
  const eachRecordedOnce = (hashes: readonly string[]) =>
    hashes.toSorted((a, b) => a.localeCompare(b)).map((hash) => [hash, 1] as const);

  it('should cut its lookups on stop and keep what it owes, then write each owed transaction once restored, however often it is started', async () =>
    Effect.gen(function* () {
      const probe = yield* historyProbe;
      const wallet = yield* syncedWallet(historyInto(probe));
      // The premise: the wallet is looking each transaction up when it is stopped.
      expect(yield* lookingUpEveryTransaction(probe)).toBe(DUST_EVENT_COUNT);

      yield* wallet.stop;
      const snapshot = yield* Effect.promise(() => wallet.dust.serializeState());
      const owed = owedIn(snapshot);

      expect(yield* Ref.get(probe.cut)).toBe(DUST_EVENT_COUNT);
      expect(yield* Ref.get(probe.writes)).toBe(0);
      expect(new Set(owed).size).toBe(DUST_EVENT_COUNT);

      // Restored and started twice while every lookup is still held: one drainer looks each transaction up once.
      const lookedUpBeforeTheRestore = yield* Ref.get(probe.lookUps);
      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      yield* Effect.promise(() => restored.start(wallet.keys));
      yield* Effect.promise(() => restored.start(wallet.keys));
      const lookedUpOnceRestored = yield* eventually(
        Ref.get(probe.lookUps).pipe(Effect.map((n) => n - lookedUpBeforeTheRestore)),
        (n) => n >= DUST_EVENT_COUNT,
      );
      // Time for a second drainer, were there one, to look them up again.
      yield* Effect.sleep(Duration.millis(200));
      expect(yield* Ref.get(probe.lookUps)).toBe(lookedUpBeforeTheRestore + DUST_EVENT_COUNT);
      expect(lookedUpOnceRestored).toBe(DUST_EVENT_COUNT);

      yield* Deferred.succeed(probe.answers, undefined);
      const recorded = yield* eventually(
        Ref.get(probe.storage).pipe(Effect.flatMap(receivedPerTransaction)),
        (perTransaction) => perTransaction.length === DUST_EVENT_COUNT,
      );
      // Time for any write beyond one per transaction to land.
      yield* Effect.sleep(Duration.millis(200));
      expect(recorded).toEqual(eachRecordedOnce(owed));
      expect(yield* Ref.get(probe.writes)).toBe(DUST_EVENT_COUNT);
      expect(owedIn(yield* Effect.promise(() => restored.serializeState()))).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should lose no transaction when the app stops between storing the history and storing the snapshot, restoring only what it had stored', async () =>
    Effect.gen(function* () {
      const probe = yield* historyProbe;
      const wallet = yield* syncedWallet(historyInto(probe));
      // The premise: the wallet is looking each transaction up.
      expect(yield* lookingUpEveryTransaction(probe)).toBe(DUST_EVENT_COUNT);

      // An earlier save, stored whole: the snapshot S0 owes every transaction, and the history H0 holds none.
      const s0 = yield* Effect.promise(() => wallet.dust.serializeState());
      const owed = owedIn(s0);
      expect(new Set(owed).size).toBe(DUST_EVENT_COUNT);

      // The indexer answers, and the drainer writes them.
      yield* Deferred.succeed(probe.answers, undefined);
      expect(
        yield* eventually(
          Ref.get(probe.storage).pipe(Effect.flatMap(receivedPerTransaction)),
          (perTransaction) => perTransaction.length === DUST_EVENT_COUNT,
        ),
      ).toEqual(eachRecordedOnce(owed));

      // A new save: the snapshot S1 first, then the history H1. H1 is stored, and the app stops before storing S1.
      const s1 = yield* eventually(
        Effect.promise(() => wallet.dust.serializeState()),
        (s) => owedIn(s).length === 0,
      );
      expect(owedIn(s1)).toEqual([]);
      const h1 = yield* Ref.get(probe.storage).pipe(
        Effect.flatMap((current) => Effect.promise(() => current.serialize())),
      );
      yield* wallet.stop;

      // Restored from what was stored: S0, and a storage restored from H1.
      const writtenBeforeTheRestore = yield* Ref.get(probe.writes);
      const fromH1 = dustStorage(h1);
      yield* Ref.set(probe.storage, fromH1);
      const restored = wallet.walletClass.restore(s0);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      const rewritten = yield* eventually(
        Ref.get(probe.writes).pipe(Effect.map((n) => n - writtenBeforeTheRestore)),
        (n) => n === DUST_EVENT_COUNT,
      );
      expect(rewritten).toBe(DUST_EVENT_COUNT);
      expect(
        owedIn(
          yield* eventually(
            Effect.promise(() => restored.serializeState()),
            (s) => owedIn(s).length === 0,
          ),
        ),
      ).toEqual([]);
      expect(yield* receivedPerTransaction(fromH1)).toEqual(eachRecordedOnce(owed));
    }).pipe(Effect.scoped, Effect.runPromise));
});
