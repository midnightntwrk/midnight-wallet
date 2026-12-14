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
 *   The snapshots are the suite's own: each is written by a running wallet through `serializeState()`, so what is
 *   restored is what this package actually produces rather than a fixture that could drift from it.
 */

import { InMemoryTransactionHistoryStorage, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { Array as Arr, Deferred, Duration, Effect, Option, Ref, Schedule, type Scope, pipe } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it } from 'vitest';
import { peekProtocolVersion } from '../Restore.js';
import { V1Tag } from '../v1/RunningV1Variant.js';
import { V2Tag } from '../v2/RunningV2Variant.js';
import {
  makeDefaultTransactionHistoryService,
  type TransactionHistoryService as V2History,
  UnshieldedTransactionHistoryEntrySchema,
} from '../v2/TransactionHistory.js';
import { TransactionHistoryError } from '../v2/WalletError.js';
import { type CarriedUtxo, type ForkWallet, makeForkWallet, utxosOf, eitherCoreStateOf } from './forkHarness.js';
import { v2Identity, timelineTransaction } from './forkTimeline.js';

const networkId = NetworkId.NetworkId.Undeployed;

/** Where the wallet registers its V2 variant. */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);
/** A chain that has already forked — past the boundary rather than exactly at it. */
const v9Version = 9;
/** A chain that has not — a version the V1 variant owns. */
const v8Version = 5;

const v2Owner = v2Identity(networkId);

/** The whole history of a chain sitting on one side of the boundary: every message reported at the same version. */
const chainAt = (protocolVersion: number) => [
  timelineTransaction({ id: 1, protocolVersion, owner: v2Owner.addressHex, value: 100n }),
  timelineTransaction({ id: 2, protocolVersion, owner: v2Owner.addressHex, value: 200n }),
];

const valuesOf = (utxos: readonly CarriedUtxo[]): readonly bigint[] => utxos.map((u) => u.value);

/** A probe answering as a chain on `version` would. */
const chainReporting =
  (version: number): ChainVersionProbe =>
  () =>
    Promise.resolve(ProtocolVersion.ProtocolVersion(BigInt(version)));

/** A started wallet that has consumed the whole of a chain reported at `protocolVersion`. */
const syncedWalletOnChainAt = (protocolVersion: number): Effect.Effect<ForkWallet, never, Scope.Scope> =>
  Effect.gen(function* () {
    const wallet = yield* makeForkWallet({
      timeline: chainAt(protocolVersion),
      forkVersion,
      publicKey: v2Owner,
      chainVersionProbe: chainReporting(protocolVersion),
    });
    yield* Effect.addFinalizer(() => wallet.stop);
    yield* wallet.start;
    yield* wallet.awaitState((state) => state.state.progress.appliedId === 2n).pipe(Effect.orDie);
    return wallet;
  });

/** The tag of the variant a wallet is running, read the way the harness reads it of the wallet it started. */
const runningTag = (wallet: ForkWallet['unshielded']): Effect.Effect<string | symbol> =>
  pipe(
    wallet.runtime.currentVariant,
    Effect.map((current) => current.runningVariant.__polyTag__),
  );

/** The first state a restored wallet publishes, which is the one it was restored onto. */
const restoredState = (wallet: ForkWallet['unshielded']) => Effect.promise(() => rx.firstValueFrom(wallet.state));

describe('an unshielded wallet restoring a snapshot through the class it was started from', () => {
  it('restores a snapshot written below the boundary onto the V1 variant, with what it held', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWalletOnChainAt(v8Version);
      expect(yield* wallet.activeTag).toBe(V1Tag);
      const synced = yield* wallet.currentState;

      const snapshot = yield* Effect.promise(() => wallet.unshielded.serializeState());
      // The snapshot names the epoch that wrote it, which is the only thing the restore has to go on.
      expect(peekProtocolVersion(snapshot)).toStrictEqual(
        Option.some(ProtocolVersion.ProtocolVersion(BigInt(v8Version))),
      );

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      expect(yield* runningTag(restored)).toBe(V1Tag);

      const state = yield* restoredState(restored);
      // Not merely on the right side of the boundary: at the version the snapshot recorded, which is where the chain was.
      expect(state.protocolVersion).toBe(Option.getOrThrow(peekProtocolVersion(snapshot)));
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([100n, 200n]);
      expect(eitherCoreStateOf(state).publicKey.address).toBe(synced.state.publicKey.address);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('restores a snapshot written at or past the boundary onto the V2 variant, with what it held', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWalletOnChainAt(v9Version);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      const synced = yield* wallet.currentState;

      const snapshot = yield* Effect.promise(() => wallet.unshielded.serializeState());
      expect(peekProtocolVersion(snapshot)).toStrictEqual(
        Option.some(ProtocolVersion.ProtocolVersion(BigInt(v9Version))),
      );

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      expect(yield* runningTag(restored)).toBe(V2Tag);

      const state = yield* restoredState(restored);
      // Not merely on the right side of the boundary: at the version the snapshot recorded, which is where the chain was.
      expect(state.protocolVersion).toBe(Option.getOrThrow(peekProtocolVersion(snapshot)));
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([100n, 200n]);
      expect(eitherCoreStateOf(state).publicKey.address).toBe(synced.state.publicKey.address);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/** An unshielded history storage: an empty one, or one restored from what an earlier one serialized. */
const unshieldedStorage = (serialized?: string) =>
  serialized === undefined
    ? new InMemoryTransactionHistoryStorage(UnshieldedTransactionHistoryEntrySchema)
    : InMemoryTransactionHistoryStorage.restore(serialized, UnshieldedTransactionHistoryEntrySchema);

/**
 * What a test sees of a wallet's history: the storage its puts land in, whether the storage takes them, and the hash of
 * each put that started and of each that landed. The storage can be swapped, as an app that restores it would.
 */
type HistoryProbe = Readonly<{
  storage: Ref.Ref<ReturnType<typeof unshieldedStorage>>;
  /** Opened when the storage answers; until then every put waits. A test may hold later puts behind a fresh one. */
  answers: Ref.Ref<Deferred.Deferred<void>>;
  /** Whether the storage refuses every put it answers. */
  failing: Ref.Ref<boolean>;
  attempts: Ref.Ref<readonly string[]>;
  landed: Ref.Ref<readonly string[]>;
}>;

const historyProbe = (options: Readonly<{ answering: boolean; failing: boolean }>) =>
  Effect.gen(function* () {
    const answers = yield* Deferred.make<void>();
    if (options.answering) yield* Deferred.succeed(answers, undefined);
    return {
      storage: yield* Ref.make(unshieldedStorage()),
      answers: yield* Ref.make(answers),
      failing: yield* Ref.make(options.failing),
      attempts: yield* Ref.make<readonly string[]>([]),
      landed: yield* Ref.make<readonly string[]>([]),
    } satisfies HistoryProbe;
  });

/** The V2 variant's built-in history service over the probe's storage, as the probe lets it answer. */
const historyInto = (probe: HistoryProbe): V2History => ({
  put: (update) =>
    Effect.gen(function* () {
      yield* Ref.update(probe.attempts, Arr.append(update.transaction.hash));
      yield* Ref.get(probe.answers).pipe(Effect.flatMap(Deferred.await));
      if (yield* Ref.get(probe.failing)) {
        return yield* new TransactionHistoryError({ message: 'The storage is unavailable' });
      }
      const storage = yield* Ref.get(probe.storage);
      yield* makeDefaultTransactionHistoryService({ txHistoryStorage: storage }, () => undefined).put(update);
      yield* Ref.update(probe.landed, Arr.append(update.transaction.hash));
    }),
});

/** Lets the storage answer every put waiting on it, and every later one. */
const answer = (probe: HistoryProbe) =>
  Ref.get(probe.answers).pipe(Effect.flatMap((answers) => Deferred.succeed(answers, undefined)));

/** Holds every put from now on until the storage answers again. */
const holdLaterPuts = (probe: HistoryProbe) =>
  Deferred.make<void>().pipe(Effect.flatMap((held) => Ref.set(probe.answers, held)));

/**
 * Lets the storage answer once the test ends, before any wallet stops: a wallet stopping waits for every put already in
 * storage, so a failed assertion while a put is held would otherwise hang the test.
 */
const answerWhenTheTestEnds = (probe: HistoryProbe) => Effect.addFinalizer(() => answer(probe));

/** The hash of every transaction the probe's storage records, in order. */
const recordedIn = (probe: HistoryProbe) =>
  Ref.get(probe.storage).pipe(
    Effect.flatMap((storage) => Effect.promise(() => storage.getAll())),
    Effect.map((entries) => entries.map((entry) => entry.hash).toSorted()),
  );

/** What `check` gives once `until` holds of it, or after two seconds, whichever comes first. */
const eventually = <A>(check: Effect.Effect<A>, until: (value: A) => boolean): Effect.Effect<A> =>
  check.pipe(
    Effect.filterOrFail(until),
    Effect.retry(Schedule.spaced(Duration.millis(10)).pipe(Schedule.upTo(Duration.seconds(2)))),
    Effect.orElse(() => check),
  );

/** The hashes of what a snapshot owes its transaction history, in order. */
const owedIn = (snapshot: string): readonly string[] =>
  (
    (JSON.parse(snapshot) as { historyBacklog?: readonly { transaction: { hash: string } }[] }).historyBacklog ?? []
  ).map((owed) => owed.transaction.hash);

const serialized = (wallet: ForkWallet['unshielded']) => Effect.promise(() => wallet.serializeState());

describe('an unshielded wallet that owes its transaction history when it is saved', () => {
  const everyTransaction = ['hash-1', 'hash-2'];

  /** A wallet on the V2 variant from the start, holding both of the chain's transactions, whose history is `history`. */
  const syncedWallet = (history: V2History) =>
    Effect.gen(function* () {
      const wallet = yield* makeForkWallet({
        timeline: chainAt(v9Version),
        forkVersion,
        publicKey: v2Owner,
        chainVersionProbe: chainReporting(v9Version),
        v2History: history,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;
      yield* wallet.awaitState((state) => state.state.progress.appliedId === 2n).pipe(Effect.orDie);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      return wallet;
    });

  it('should keep what it owes when stopped while its storage refuses every put, then put each owed transaction once restored, however often it is started', async () =>
    Effect.gen(function* () {
      const probe = yield* historyProbe({ answering: true, failing: true });
      const wallet = yield* syncedWallet(historyInto(probe));
      yield* answerWhenTheTestEnds(probe);
      // The premise: the storage has refused a put of each transaction.
      expect(new Set(yield* eventually(Ref.get(probe.attempts), (attempts) => new Set(attempts).size === 2))).toEqual(
        new Set(everyTransaction),
      );

      yield* wallet.stop;
      const snapshot = yield* serialized(wallet.unshielded);

      expect(owedIn(snapshot)).toEqual(everyTransaction);
      expect(yield* Ref.get(probe.landed)).toEqual([]);

      // The storage takes puts again, once it answers. Restored and started twice while it does not yet answer, the
      // wallet puts each transaction once.
      yield* Ref.set(probe.failing, false);
      yield* holdLaterPuts(probe);
      const attemptedBeforeTheRestore = (yield* Ref.get(probe.attempts)).length;
      const attemptedSinceTheRestore = Ref.get(probe.attempts).pipe(
        Effect.map((attempts) => attempts.slice(attemptedBeforeTheRestore).toSorted()),
      );
      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      yield* answerWhenTheTestEnds(probe);
      yield* Effect.promise(() => restored.start());
      yield* Effect.promise(() => restored.start());
      const heldOnceRestored = yield* eventually(attemptedSinceTheRestore, (attempts) => attempts.length >= 2);

      yield* answer(probe);
      const owedOnceAnswered = owedIn(yield* eventually(serialized(restored), (s) => owedIn(s).length === 0));
      // Stopped, it puts nothing more: every put it ever started is counted below.
      yield* Effect.promise(() => restored.stop());

      expect(heldOnceRestored).toEqual(everyTransaction);
      expect(owedOnceAnswered).toEqual([]);
      expect(yield* attemptedSinceTheRestore).toEqual(everyTransaction);
      expect((yield* Ref.get(probe.landed)).toSorted()).toEqual(everyTransaction);
      expect(yield* recordedIn(probe)).toEqual(everyTransaction);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should lose no transaction when the app stops between storing the history and storing the snapshot, restoring only what it had stored', async () =>
    Effect.gen(function* () {
      const probe = yield* historyProbe({ answering: false, failing: false });
      const wallet = yield* syncedWallet(historyInto(probe));
      yield* answerWhenTheTestEnds(probe);

      // An earlier save, stored whole: the snapshot S0 owes both transactions, and the history H0 holds neither.
      const s0 = yield* serialized(wallet.unshielded);
      expect(owedIn(s0)).toEqual(everyTransaction);

      // The storage answers, and the drainer puts both.
      yield* answer(probe);
      expect(yield* eventually(recordedIn(probe), (recorded) => recorded.length === 2)).toEqual(everyTransaction);

      // A new save: the snapshot S1 first, then the history H1. H1 is stored, and the app stops before storing S1.
      const s1 = yield* eventually(serialized(wallet.unshielded), (s) => owedIn(s).length === 0);
      expect(owedIn(s1)).toEqual([]);
      const h1 = yield* Ref.get(probe.storage).pipe(
        Effect.flatMap((storage) => Effect.promise(() => storage.serialize())),
      );
      yield* wallet.stop;

      // Restored from what was stored: S0, and a storage restored from H1.
      const landedBeforeTheRestore = (yield* Ref.get(probe.landed)).length;
      yield* Ref.set(probe.storage, unshieldedStorage(h1));
      const restored = wallet.walletClass.restore(s0);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      const rewritten = yield* eventually(
        Ref.get(probe.landed).pipe(Effect.map((landed) => landed.slice(landedBeforeTheRestore).toSorted())),
        (hashes) => hashes.length === 2,
      );
      const storedEntries = yield* Ref.get(probe.storage).pipe(
        Effect.flatMap((storage) => Effect.promise(() => storage.getAll())),
      );
      const h1Entries = yield* Effect.promise(() => unshieldedStorage(h1).getAll());

      expect(rewritten).toEqual(everyTransaction);
      expect(storedEntries).toEqual(h1Entries);
      expect(owedIn(yield* eventually(serialized(restored), (s) => owedIn(s).length === 0))).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise));
});
