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
// The unshielded hard-fork crossing, end to end.
//
// The load-bearing claim is narrower and sharper than the shielded and dust proofs make, because unshielded's design
// is: THE BOUNDARY TRANSACTION IS APPLIED EXACTLY ONCE, BY THE NEW VARIANT. The old variant sees it, records its
// version and refuses to apply any part of it; the cursor consequently does not move; the migration parks that cursor;
// and the new variant, subscribing from it, is served that same transaction and applies it. Every step of that chain is
// asserted separately, because each one alone is satisfiable by a wrong implementation.
//
// The second claim is the structural carry: unlike shielded and dust, which start the new variant empty and wait for
// the indexer's replay to hand their coins back, unshielded carries every UTXO across. So the wallet never passes
// through a state in which it has forgotten what it owns.
//
// Tier: unit. There is no WASM translation anywhere in this path and none is warranted — unshielded state is public
// data and the wire format is JSON, so there is no ledger encoding for a translation to be faithful to. The two
// variants are nonetheless the genuine ledger-v8 and ledger-v9 trees, each with its own ledger module, and the
// identities are derived through each version's real keystore.
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import {
  InMemoryTransactionHistoryStorage,
  NetworkId,
  ProtocolVersion,
  type UnprovenTx,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { UnshieldedAddress } from '@midnightntwrk/wallet-sdk-address-format';
import { type WalletRuntimeError } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { ArrayOps } from '@midnightntwrk/wallet-sdk-utilities';
import {
  Array as Arr,
  Deferred,
  Duration,
  Effect,
  identity,
  Option,
  pipe,
  Ref,
  Schedule,
  type Scope,
  Stream,
} from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it } from 'vitest';
import { type UnshieldedWalletState } from '../UnshieldedWalletAPI.js';
import { V1Tag } from '../v1/index.js';
import { V2Tag } from '../v2/index.js';
import * as V1TransactionHistory from '../v1/TransactionHistory.js';
import { TransactionHistoryError as V1TransactionHistoryError } from '../v1/WalletError.js';
import { type UnshieldedUpdate as V2Update } from '../v2/SyncSchema.js';
import * as V2TransactionHistory from '../v2/TransactionHistory.js';
import {
  forkSeed,
  v2Identity,
  v1Identity,
  timelineTokenType,
  timelineTransaction,
  type TimelineItem,
} from './forkTimeline.js';
import {
  bookedUtxosOf,
  type CarriedUtxo,
  type ForkedState,
  type ForkWallet,
  makeForkWallet,
  utxosOf,
  eitherCoreStateOf,
} from './forkHarness.js';

const networkId = NetworkId.NetworkId.Undeployed;
/** The V1 variant owns everything below this; the V2 variant takes over at it. */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);
const v8Version = 1;

const v1Owner = v1Identity(networkId);
const v2Owner = v2Identity(networkId);

/**
 * Three ledger-v8 transactions, the boundary transaction, and two beyond it.
 *
 * @remarks
 *   Ids run continuously across the boundary, which is the confirmed indexer semantics: the ledger-v9 timeline continues
 *   the numbering rather than restarting it.
 */
const timeline = [
  timelineTransaction({ id: 1, protocolVersion: v8Version, owner: v1Owner.addressHex, value: 100n }),
  timelineTransaction({ id: 2, protocolVersion: v8Version, owner: v1Owner.addressHex, value: 200n }),
  timelineTransaction({ id: 3, protocolVersion: v8Version, owner: v1Owner.addressHex, value: 300n }),
  // The boundary transaction: reported at the fork version, so the V1 variant must not apply it.
  timelineTransaction({ id: 4, protocolVersion: Number(forkVersion), owner: v1Owner.addressHex, value: 444n }),
  timelineTransaction({ id: 5, protocolVersion: Number(forkVersion), owner: v1Owner.addressHex, value: 500n }),
  timelineTransaction({ id: 6, protocolVersion: Number(forkVersion), owner: v1Owner.addressHex, value: 600n }),
];

const valuesOf = (utxos: readonly CarriedUtxo[]): readonly bigint[] => utxos.map((u) => u.value);

describe('unshielded hard-fork crossing', () => {
  it('carries every UTXO across and applies the boundary transaction exactly once, in the new variant', async () => {
    const wallet = await Effect.runPromise(makeForkWallet({ timeline, forkVersion, publicKey: v2Owner }));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        // Subscribed BEFORE starting: `stateChanges` does not replay, so a settled state reached while nobody was
        // listening would be missed and the wait would hang rather than fail.
        const settled = yield* Effect.fork(wallet.awaitState((state) => state.state.progress.appliedId === 6n));
        yield* wallet.start;
        const migration = yield* wallet.awaitMigration;
        const final = yield* settled.await.pipe(Effect.flatMap(identity));
        const tag = yield* wallet.activeTag;
        yield* wallet.stop;
        return { migration, final: final.state, tag };
      }),
    );

    // --- the old variant stopped exactly at the boundary ---
    // It applied 1..3 and refused the whole of 4, so its cursor sits at 3 and it holds three UTXOs.
    expect(result.migration.from.appliedId).toBe(3n);
    expect(valuesOf(result.migration.from.utxos)).toEqual([100n, 200n, 300n]);
    // It DID record the boundary version — that is what triggered the hand-over.
    expect(result.migration.from.protocolVersion).toBe(7n);
    // And it did NOT take the boundary transaction's UTXO.
    expect(valuesOf(result.migration.from.utxos)).not.toContain(444n);

    // --- the migration is a structural carry, not a fresh state ---
    // This is the assertion that distinguishes unshielded from shielded and dust: everything crosses.
    expect(result.migration.to.utxos).toEqual(result.migration.from.utxos);
    // Identity and network cross too, with the key widened to the tagged form.
    expect(result.migration.to.address).toBe(v1Owner.address);
    expect(result.migration.to.networkId).toBe(networkId);
    expect(result.migration.to.protocolVersion).toBe(7n);
    // The cursor is PARKED. Asserted on the state the migration produced, before any sync has touched it, which is the
    // only place parking is distinguishable from rewinding: a cursor reset to 0 would re-read 1..3 and still end up
    // looking correct, and a cursor advanced past the boundary would silently lose transaction 4.
    expect(result.migration.to.appliedId).toBe(result.migration.from.appliedId);
    expect(result.migration.to.appliedId).toBe(3n);

    // --- the new variant is running and consumed the rest of the timeline ---
    expect(result.tag).toBe(V2Tag);
    expect(result.final.progress.appliedId).toBe(6n);

    // --- the boundary transaction was applied EXACTLY once ---
    const finalUtxos = utxosOf(result.final);
    expect(valuesOf(finalUtxos).filter((v) => v === 444n)).toEqual([444n]);
    // ...and the wallet holds the ledger-v8 three plus the three from the boundary onwards. Six, not nine: nothing was
    // applied twice, and nothing was dropped.
    expect(valuesOf(finalUtxos)).toEqual([100n, 200n, 300n, 444n, 500n, 600n]);
  });

  it('carries the ledger-v8 UTXOs field for field, not merely by count', async () => {
    const wallet = await Effect.runPromise(makeForkWallet({ timeline, forkVersion, publicKey: v2Owner }));

    const { before, after } = await Effect.runPromise(
      Effect.gen(function* () {
        const settled = yield* Effect.fork(wallet.awaitState((state) => state.state.progress.appliedId === 6n));
        yield* wallet.start;
        const migration = yield* wallet.awaitMigration;
        const final = yield* settled.await.pipe(Effect.flatMap(identity));
        yield* wallet.stop;
        return { before: migration.from.utxos, after: utxosOf(final.state) };
      }),
    );

    // UTXO for UTXO: value, owner, token type, intent hash, output number and creation time all survive the crossing.
    const carried = after.filter((u) => before.some((b) => b.value === u.value));
    expect(carried).toEqual(before);
  });

  it('derives the same address from the same secret on both sides of the boundary', () => {
    // The lemma the structural carry rests on: the two ledger versions disagree about the SHAPE of a verifying key,
    // but not about the address it derives to. If they ever diverge here, carrying the address across is a fiction and
    // this test retires the model loudly.
    expect(v2Owner.addressHex).toBe(v1Owner.addressHex);
    expect(v2Owner.address).toBe(v1Owner.address);
    // The keys themselves are shaped differently, which is exactly what the migration widens.
    expect(typeof v1Owner.publicKey).toBe('string');
    expect(v2Owner.publicKey).toEqual({ tag: 'schnorr', value: v1Owner.publicKey });
    expect(forkSeed()).toHaveLength(32);
  });

  it('does not migrate on a version bump that stays inside the running variant range', async () => {
    const withinRange = [
      timelineTransaction({ id: 1, protocolVersion: 1, owner: v1Owner.addressHex, value: 100n }),
      // 5 is still below the boundary of 7, so this must be applied, not deferred.
      timelineTransaction({ id: 2, protocolVersion: 5, owner: v1Owner.addressHex, value: 200n }),
    ];
    const wallet = await Effect.runPromise(makeForkWallet({ timeline: withinRange, forkVersion, publicKey: v2Owner }));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const settledFiber = yield* Effect.fork(wallet.awaitState((state) => state.state.progress.appliedId === 2n));
        yield* wallet.start;
        const settled = yield* settledFiber.await.pipe(Effect.flatMap(identity));
        const tag = yield* wallet.activeTag;
        const migration = yield* wallet.migration;
        yield* wallet.stop;
        return { settled: settled.state, tag, migration };
      }),
    );

    expect(result.tag).toBe(V1Tag);
    expect(Option.isNone(result.migration)).toBe(true);
    // Applied, not deferred: the cursor moved and the UTXO is held.
    expect(result.settled.progress.appliedId).toBe(2n);
    expect(valuesOf(utxosOf(result.settled))).toEqual([100n, 200n]);
    expect(result.settled.protocolVersion).toBe(5n);
  });

  it('reaches the same end state from a wallet whose first sync already contains the fork', async () => {
    // Scenario 2: a fresh wallet syncing a timeline that already straddles the boundary. It still syncs the ledger-v8
    // prefix with the old variant, hands over, and consumes the rest — double work by design, correct by construction.
    const wallet = await Effect.runPromise(makeForkWallet({ timeline, forkVersion, publicKey: v2Owner }));

    const final = await Effect.runPromise(
      Effect.gen(function* () {
        const settledFiber = yield* Effect.fork(wallet.awaitState((state) => state.state.progress.appliedId === 6n));
        yield* wallet.start;
        yield* wallet.awaitMigration;
        const settled = yield* settledFiber.await.pipe(Effect.flatMap(identity));
        yield* wallet.stop;
        return settled.state;
      }),
    );

    expect(valuesOf(utxosOf(final))).toEqual([100n, 200n, 300n, 444n, 500n, 600n]);
    expect(final.progress.appliedId).toBe(6n);
  });
});

// =============================================================================
// A transfer the wallet was still holding UTXOs for when the boundary arrived
// =============================================================================

/**
 * The ledger-v8 prefix of the timeline, with nothing at or past the boundary.
 *
 * @remarks
 *   A wallet reading only this settles on the V1 variant and stays there, which is what makes "build a transfer while
 *   ledger-v8 is still the current one" a fact rather than a race against the hand-over.
 */
const beforeTheFork = timeline.filter((item) => item.protocolVersion < Number(forkVersion));

/** Somebody else's address, so a transfer really takes value out of the wallet. */
const stranger = new UnshieldedAddress(Buffer.alloc(32, 7));

/** Far enough ahead that nothing here expires. */
const ttl = new Date(2_000_000_000_000);

/**
 * More than any two of the wallet's three ledger-v8 UTXOs cover, so all three are booked whatever order coin selection
 * considers them in — and less than all three, so the transfer also produces change.
 */
const transferAmount = 550n;

/** What the transfer hands back to the wallet: 600 held, 550 sent. */
const changeAmount = 50n;

/** The wallet's current state, as its public API projects it. */
const publicState = (wallet: ForkWallet['unshielded']): Effect.Effect<UnshieldedWalletState<string>> =>
  Effect.promise(() => rx.firstValueFrom(wallet.state));

/**
 * The harness's own settle-wait, for a wallet the harness did not start.
 *
 * @remarks
 *   A wallet restored from a snapshot comes from the wallet _class_, not from `makeForkWallet`, so it arrives without the
 *   harness's observation channels. This is the one of them these proofs need. Same caveat as the harness's: fork it
 *   before starting, and use monotone predicates only.
 */
const awaitStateOf = (
  wallet: ForkWallet['unshielded'],
  predicate: (state: ForkedState) => boolean,
): Effect.Effect<ForkedState, WalletRuntimeError> =>
  pipe(
    wallet.runtime.stateChanges,
    Stream.filter(predicate),
    Stream.take(1),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

/** The value of every coin in a projection, however the wallet is holding it. */
const totalOf = (coins: readonly { readonly utxo: { readonly value: bigint } }[]): bigint =>
  ArrayOps.sumBigInt(coins.map((coin) => coin.utxo.value));

/**
 * A V1 wallet that has built a transfer and never gets to submit it.
 *
 * @remarks
 *   The wallet is the shipped one and the transfer is built through its public API, so the booking is the real one: the
 *   inputs coin selection picked have moved out of the available set and into the pending one, exactly as they would
 *   while the application waited for the transaction to be included.
 *
 *   It is handed on as a **snapshot** rather than as a running wallet because the hand-over is what has to be observed
 *   next, and a wallet whose timeline already contains the boundary would cross it the moment it caught up — long
 *   before a test could build anything. Saving a wallet with a transaction in flight and reopening it is also the
 *   ordinary way an application meets this: the transfer is built, the process restarts, and the chain has forked by
 *   the time the wallet syncs again.
 */
const walletWithATransferInFlight: Effect.Effect<
  { readonly handle: UnprovenTx; readonly snapshot: string; readonly state: UnshieldedWalletState<string> },
  never,
  Scope.Scope
> = Effect.gen(function* () {
  const wallet = yield* makeForkWallet({ timeline: beforeTheFork, forkVersion, publicKey: v2Owner });
  yield* Effect.addFinalizer(() => wallet.stop);

  const settled = yield* Effect.fork(wallet.awaitState((state) => state.state.progress.appliedId === 3n));
  yield* wallet.start;
  yield* settled.await.pipe(Effect.flatMap(identity), Effect.orDie);

  const handle = yield* Effect.promise(() =>
    wallet.unshielded.transferTransaction(
      [{ amount: transferAmount, type: timelineTokenType, receiverAddress: stranger }],
      ttl,
    ),
  );

  const state = yield* publicState(wallet.unshielded);
  return { handle, snapshot: state.serialize(), state };
});

/** A wallet reopened from `snapshot` onto a timeline that forks, run until it has consumed all of it. */
const crossTheFork = (params: {
  readonly snapshot: string;
  readonly timeline: readonly TimelineItem[];
  readonly settleAt: bigint;
}): Effect.Effect<{ readonly crossed: ForkWallet['unshielded']; readonly host: ForkWallet }, never, Scope.Scope> =>
  Effect.gen(function* () {
    // Restoring is a class-level entry point, so the class has to come from somewhere: this host wallet is built only
    // to supply it — and its capturing migration, which is what lets the crossing be awaited rather than guessed at.
    const host = yield* makeForkWallet({ timeline: params.timeline, forkVersion, publicKey: v2Owner });
    yield* Effect.addFinalizer(() => host.stop);

    const crossed = host.walletClass.restore(params.snapshot);
    yield* Effect.addFinalizer(() => Effect.promise(() => crossed.stop()));

    const settled = yield* Effect.fork(
      awaitStateOf(crossed, (state) => state.state.progress.appliedId === params.settleAt),
    );
    yield* Effect.promise(() => crossed.start());
    yield* host.awaitMigration;
    yield* settled.await.pipe(Effect.flatMap(identity), Effect.orDie);

    return { crossed, host };
  });

describe('an unshielded wallet crossing the boundary with a transfer still in flight', () => {
  it('releases the UTXOs that transfer had booked back into the available set', async () =>
    Effect.gen(function* () {
      const inFlight = yield* walletWithATransferInFlight;

      // The premise, asserted rather than assumed: building the transfer really did book all three UTXOs, leaving the
      // wallet with nothing available to spend.
      expect(valuesOf(bookedUtxosOf(eitherCoreStateOf(inFlight.state)))).toEqual([100n, 200n, 300n]);
      expect(valuesOf(utxosOf(eitherCoreStateOf(inFlight.state)))).toEqual([]);

      const { crossed } = yield* crossTheFork({ snapshot: inFlight.snapshot, timeline, settleAt: 6n });
      const state = yield* publicState(crossed);

      // That transfer was built for the ledger-v8 and can never be included past the boundary, so the
      // UTXOs it reserved are the wallet's to spend again — and nobody had to call anything for that to happen.
      expect(valuesOf(bookedUtxosOf(eitherCoreStateOf(state)))).toEqual([]);
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([100n, 200n, 300n, 444n, 500n, 600n]);
      // Nothing is merely hidden: every coin the wallet holds after the crossing, it can spend.
      expect(state.balances[timelineTokenType]).toBe(totalOf(state.totalCoins));
    }).pipe(Effect.scoped, Effect.runPromise));

  it('has nothing left to do when the ledger-v8 transaction is reverted after the crossing', async () =>
    Effect.gen(function* () {
      const inFlight = yield* walletWithATransferInFlight;
      const { crossed } = yield* crossTheFork({ snapshot: inFlight.snapshot, timeline, settleAt: 6n });

      const before = yield* publicState(crossed);
      const reverted = yield* Effect.promise(() => crossed.revertTransaction(inFlight.handle));
      const after = yield* publicState(crossed);

      // The claim `revertTransaction` makes about a handle from the other side of the boundary — that there is nothing
      // of this variant's booked against it — is true because the crossing already released it. So the call is a
      // genuine no-op rather than a silently skipped release.
      expect(reverted).toBeUndefined();
      expect(valuesOf(utxosOf(eitherCoreStateOf(after)))).toEqual(valuesOf(utxosOf(eitherCoreStateOf(before))));
      expect(valuesOf(bookedUtxosOf(eitherCoreStateOf(after)))).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('writes a snapshot that reopens with nothing booked', async () =>
    Effect.gen(function* () {
      const inFlight = yield* walletWithATransferInFlight;
      const { crossed, host } = yield* crossTheFork({ snapshot: inFlight.snapshot, timeline, settleAt: 6n });

      const snapshot = yield* Effect.promise(() => crossed.serializeState());
      const reopened = host.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => reopened.stop()));

      // The stuck state must not outlive the process that produced it: what a released wallet persists is a released
      // wallet, so an application that saves and restores does not re-acquire the booking.
      const state = yield* publicState(reopened);
      expect(valuesOf(bookedUtxosOf(eitherCoreStateOf(state)))).toEqual([]);
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([100n, 200n, 300n, 444n, 500n, 600n]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('does not resurrect a booked UTXO whose transaction confirmed before the boundary', async () =>
    Effect.gen(function* () {
      const inFlight = yield* walletWithATransferInFlight;

      // The other order of events, and the one the release has to be safe against: the transfer lands in a ledger-v8
      // block after all. The indexer reports it as the UTXOs it consumed alongside the change it produced.
      const confirmedBeforeTheFork: readonly TimelineItem[] = [
        ...beforeTheFork,
        timelineTransaction({
          id: 4,
          protocolVersion: v8Version,
          owner: v1Owner.addressHex,
          value: changeAmount,
          spentUtxos: inFlight.state.pendingCoins,
        }),
        timelineTransaction({ id: 5, protocolVersion: Number(forkVersion), owner: v1Owner.addressHex, value: 444n }),
      ];

      const { crossed } = yield* crossTheFork({
        snapshot: inFlight.snapshot,
        timeline: confirmedBeforeTheFork,
        settleAt: 5n,
      });
      const state = yield* publicState(crossed);

      // Spent is spent. The V1 variant applies the confirmation before it ever sees the boundary — the cursor
      // gates the hand-over — and applying it removes those UTXOs from BOTH maps, so the crossing has nothing left to
      // release and cannot hand back a coin the chain has already consumed.
      expect(valuesOf(bookedUtxosOf(eitherCoreStateOf(state)))).toEqual([]);
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([changeAmount, 444n]);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/**
 * The same in-flight wallet, saved a moment later than {@link walletWithATransferInFlight}: after its sync saw the
 * boundary and annotated the fork version onto the state, but before the runtime acted on the announcement.
 *
 * @remarks
 *   Produced by editing the snapshot rather than by racing the runtime, because the runtime hands over on the very
 *   emission that follows the annotation, so a test cannot reliably catch the window from outside. The edit is exactly
 *   what the V1 sync's `annotateVersion` does to the state — the version field and nothing else — so the snapshot is
 *   one the V1 variant writes, carrying a version the V2 variant owns.
 */
const savedAfterTheAnnotation = (snapshot: string): string =>
  JSON.stringify({ ...(JSON.parse(snapshot) as Record<string, unknown>), protocolVersion: String(forkVersion) });

describe('an unshielded wallet saved by the V1 variant after its sync annotated the fork version', () => {
  it('still crosses through the migration, so the transfer it had in flight is released', async () =>
    Effect.gen(function* () {
      const inFlight = yield* walletWithATransferInFlight;
      const snapshot = savedAfterTheAnnotation(inFlight.snapshot);
      expect(JSON.parse(snapshot)).toMatchObject({ protocolVersion: String(forkVersion) });

      // Routed by the version alone this would open on the V2 variant as a format upgrade, skipping the migration, and
      // the booking would never be released. Routed by the variant that wrote it, the V1 variant announces the
      // out-of-range version on its first observation and the runtime migrates it, exactly as for a live crossing.
      const { crossed } = yield* crossTheFork({ snapshot, timeline, settleAt: 6n });
      const state = yield* publicState(crossed);

      expect(valuesOf(bookedUtxosOf(eitherCoreStateOf(state)))).toEqual([]);
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([100n, 200n, 300n, 444n, 500n, 600n]);
      expect(state.balances[timelineTokenType]).toBe(totalOf(state.totalCoins));
    }).pipe(Effect.scoped, Effect.runPromise));
});

/**
 * The same snapshot as {@link savedAfterTheAnnotation}, written by a V1 build that predates snapshots naming their
 * writer: today's fields, with no `writtenBy` among them.
 *
 * @remarks
 *   Such snapshots may already be on disk, so the routing cannot rely on the field alone. What it can rely on is the key:
 *   only the V1 variant ever wrote a bare-string verifying key, so the shape says who wrote it.
 */
const savedBeforeTheWriterField = (snapshot: string): string => {
  const { writtenBy: _writtenBy, ...rest } = JSON.parse(savedAfterTheAnnotation(snapshot)) as Record<string, unknown>;
  return JSON.stringify(rest);
};

describe('an unshielded wallet saved by a V1 build that predates the writer field, after its sync annotated the fork version', () => {
  it('still crosses through the migration, so the transfer it had in flight is released', async () =>
    Effect.gen(function* () {
      const inFlight = yield* walletWithATransferInFlight;
      const snapshot = savedBeforeTheWriterField(inFlight.snapshot);
      const written = JSON.parse(snapshot) as { publicKey: { publicKey: unknown }; writtenBy?: unknown };
      expect(written).toMatchObject({ protocolVersion: String(forkVersion) });
      expect(written).not.toHaveProperty('writtenBy');
      expect(typeof written.publicKey.publicKey).toBe('string');

      // With no writer named, the version alone would open this on the V2 variant as a format upgrade and skip the
      // migration. The bare-string key is a shape only the V1 variant wrote, and that is what sends it home.
      const { crossed } = yield* crossTheFork({ snapshot, timeline, settleAt: 6n });
      const state = yield* publicState(crossed);

      expect(valuesOf(bookedUtxosOf(eitherCoreStateOf(state)))).toEqual([]);
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([100n, 200n, 300n, 444n, 500n, 600n]);
      expect(state.balances[timelineTokenType]).toBe(totalOf(state.totalCoins));
    }).pipe(Effect.scoped, Effect.runPromise));
});

/** An unshielded history storage, as an application holds one: both variants' built-in services write into it. */
const unshieldedStorage = () =>
  new InMemoryTransactionHistoryStorage(V2TransactionHistory.UnshieldedTransactionHistoryEntrySchema);

/** The built-in history services of both variants, writing into `storage`. */
const builtInHistories = (storage: ReturnType<typeof unshieldedStorage>) => ({
  v1: V1TransactionHistory.makeDefaultTransactionHistoryService({ txHistoryStorage: storage }, () => undefined),
  v2: V2TransactionHistory.makeDefaultTransactionHistoryService({ txHistoryStorage: storage }, () => undefined),
});

/** The hash of every transaction `storage` records, in order. */
const recordedIn = (storage: ReturnType<typeof unshieldedStorage>) =>
  Effect.promise(() => storage.getAll()).pipe(Effect.map((entries) => entries.map((entry) => entry.hash).toSorted()));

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

/** The hashes of the noted events that begin with `prefix`, in order. */
const hashesNoted = (events: readonly string[], prefix: string): readonly string[] =>
  events.filter((event) => event.startsWith(prefix)).map((event) => event.slice(prefix.length));

/** The ledger-v8 transactions the V1 variant applies. */
const v8Hashes = ['hash-1', 'hash-2', 'hash-3'];
/** Every transaction on the timeline. */
const everyHash = timeline.map((item) => `hash-${item.id}`);

/** A V2 state that has applied the whole timeline and written everything it owes. */
const v2SettledAndOwingNothing = (state: ForkedState): boolean =>
  state.version >= forkVersion &&
  state.state.progress.appliedId === 6n &&
  HistoryBacklog.size(state.state.historyBacklog ?? HistoryBacklog.empty()) === 0;

describe('an unshielded wallet’s transaction history across a hard fork', () => {
  it('should carry what the V1 variant owes across the fork and put it through the V2 variant, each transaction exactly as the V1 variant’s sync delivered it, at ledger-v8, and each once', async () =>
    Effect.gen(function* () {
      // The storage refuses every V1 put: whatever the V1 variant owes when it closes, it has not written.
      const storage = unshieldedStorage();
      const builtIn = builtInHistories(storage);
      const v1Attempts = yield* Ref.make<readonly string[]>([]);
      const putByV2 = yield* Ref.make<readonly V2Update[]>([]);
      const boundaryArrives = yield* Deferred.make<void>();
      const wallet = yield* makeForkWallet({
        timeline,
        forkVersion,
        publicKey: v2Owner,
        openEnded: true,
        holdFrom: { id: 4, until: Deferred.await(boundaryArrives) },
        v1History: {
          put: (update) =>
            Ref.update(v1Attempts, Arr.append(update.transaction.hash)).pipe(
              Effect.zipRight(new V1TransactionHistoryError({ message: 'The storage is unavailable' })),
            ),
        },
        v2History: {
          put: (update) => Ref.update(putByV2, Arr.append(update)).pipe(Effect.zipRight(builtIn.v2.put(update))),
        },
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;

      // The premise: the V1 variant has applied the ledger-v8 transactions, and the storage has refused a put of each.
      expect(new Set(yield* eventually(Ref.get(v1Attempts), (hashes) => new Set(hashes).size >= 3))).toEqual(
        new Set(v8Hashes),
      );
      yield* Deferred.succeed(boundaryArrives, undefined);
      const migration = yield* wallet.awaitMigration;
      yield* wallet.awaitState(v2SettledAndOwingNothing);
      const put = yield* Ref.get(putByV2);

      expect(migration.from.owedHashes).toEqual(v8Hashes);
      expect(migration.to.owedHashes).toEqual(v8Hashes);
      // The V2 variant never fetches what the V1 variant applied, so these puts come from what it carried: each exactly
      // as the V1 variant's sync delivered it, at ledger-v8.
      expect(put.filter((update) => v8Hashes.includes(update.transaction.hash))).toEqual(
        timeline.slice(0, 3).map((item) => item.update),
      );
      expect(put.map((update) => update.transaction.hash).toSorted()).toEqual(everyHash);
      expect(yield* recordedIn(storage)).toEqual(everyHash);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should hand over only once each V1 put already in storage has landed, and let the V2 variant put none of those transactions before, because a put cut off may land after a later one', async () =>
    Effect.gen(function* () {
      // Both variants put through the built-in services into one storage, as an application's would. The V1 puts are
      // held in storage until the test lets them land, once the v9 fork has arrived.
      const storage = unshieldedStorage();
      const builtIn = builtInHistories(storage);
      const storageAnswers = yield* Deferred.make<void>();
      const boundaryArrives = yield* Deferred.make<void>();
      const v1SyncEnded = yield* Deferred.make<void>();
      const events = yield* Ref.make<readonly string[]>([]);
      const note = (event: string) => Ref.update(events, Arr.append(event));
      const wallet = yield* makeForkWallet({
        timeline,
        forkVersion,
        publicKey: v2Owner,
        openEnded: true,
        holdFrom: { id: 4, until: Deferred.await(boundaryArrives) },
        onV1SyncEnd: Effect.asVoid(Deferred.succeed(v1SyncEnded, undefined)),
        v1History: {
          put: (update) =>
            note(`v1 put started ${update.transaction.hash}`).pipe(
              Effect.zipRight(Deferred.await(storageAnswers)),
              Effect.zipRight(builtIn.v1.put(update)),
              Effect.zipRight(note(`v1 put landed ${update.transaction.hash}`)),
            ),
        },
        v2History: {
          put: (update) =>
            note(`v2 put started ${update.transaction.hash}`).pipe(Effect.zipRight(builtIn.v2.put(update))),
        },
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      // Registered after the wallet's own stop, so it runs first: a stop waiting on these puts cannot hold the test.
      yield* Effect.addFinalizer(() => Deferred.succeed(storageAnswers, undefined));
      yield* wallet.start;

      // The premise: a put per ledger-v8 transaction is in storage, and none has landed.
      const inStorage = hashesNoted(
        yield* eventually(Ref.get(events), (seen) => hashesNoted(seen, 'v1 put started ').length >= 3),
        'v1 put started ',
      );
      expect(inStorage.toSorted()).toEqual(v8Hashes);

      yield* Deferred.succeed(boundaryArrives, undefined);
      // The hand-over has begun: the runtime is closing the V1 variant. Time to finish it is given, bounded, before the
      // storage answers.
      const handOverBegun = yield* Deferred.await(v1SyncEnded).pipe(Effect.timeoutOption(Duration.seconds(5)));
      yield* Effect.sleep(Duration.millis(300));
      const tagWhileInStorage = yield* wallet.activeTag;
      const migratedWhileInStorage = Option.isSome(yield* wallet.migration);
      yield* Deferred.succeed(storageAnswers, undefined);
      yield* wallet.awaitMigration;
      yield* wallet.awaitState(v2SettledAndOwingNothing);

      expect(Option.isSome(handOverBegun)).toBe(true);
      expect(tagWhileInStorage).toBe(V1Tag);
      expect(migratedWhileInStorage).toBe(false);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      const seen = yield* Ref.get(events);
      expect(hashesNoted(seen, 'v1 put landed ').toSorted()).toEqual(v8Hashes);
      expect(
        hashesNoted(seen, 'v2 put started ').filter(
          (hash) => seen.indexOf(`v1 put landed ${hash}`) > seen.indexOf(`v2 put started ${hash}`),
        ),
      ).toEqual([]);
      expect(yield* recordedIn(storage)).toEqual(everyHash);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should wait for each V1 put already in storage when stop() is called, however long it takes, and leave nothing a restored wallet would record twice, because a put cut off may land after a later one', async () =>
    Effect.gen(function* () {
      const storage = unshieldedStorage();
      const builtIn = builtInHistories(storage);
      const release = yield* Deferred.make<void>();
      const started = yield* Ref.make<readonly string[]>([]);
      const landed = yield* Ref.make<readonly string[]>([]);
      const wallet = yield* makeForkWallet({
        timeline,
        forkVersion,
        publicKey: v2Owner,
        openEnded: true,
        // The fork never arrives: the wallet stays on the V1 variant.
        holdFrom: { id: 4, until: Effect.never },
        v1History: {
          put: (update) =>
            Ref.update(started, Arr.append(update.transaction.hash)).pipe(
              Effect.zipRight(Deferred.await(release)),
              Effect.zipRight(builtIn.v1.put(update)),
              Effect.zipRight(Ref.update(landed, Arr.append(update.transaction.hash))),
            ),
        },
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      // Registered after the wallet's own stop, so it runs first: a stop waiting on these puts cannot hold the test.
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      yield* wallet.start;

      // The premise: the V1 variant runs, a put per transaction is in storage, and none has landed.
      const inStorage = yield* eventually(Ref.get(started), (hashes) => hashes.length >= 3);
      expect(yield* wallet.activeTag).toBe(V1Tag);
      expect(inStorage.toSorted()).toEqual(v8Hashes);
      expect(yield* Ref.get(landed)).toEqual([]);

      // The storage answers a second and a half after the wallet is asked to stop.
      yield* Deferred.succeed(release, undefined).pipe(Effect.delay(Duration.millis(1500)), Effect.forkDaemon);
      yield* wallet.stop;

      expect((yield* Ref.get(landed)).toSorted()).toEqual(v8Hashes);
      expect(yield* recordedIn(storage)).toEqual(v8Hashes);

      // The snapshot taken after stop() may still owe what landed during it: the wallet stops publishing its state
      // before it waits on those puts. A wallet restored from it puts them again, which records nothing twice.
      const stoppedSnapshot = yield* Effect.promise(() => wallet.unshielded.serializeState());
      const restored = wallet.walletClass.restore(stoppedSnapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      yield* Effect.promise(() => restored.start());
      const restoredSnapshot = yield* eventually(
        Effect.promise(() => restored.serializeState()),
        (snapshot) => owedIn(snapshot).length === 0,
      );

      expect(owedIn(restoredSnapshot)).toEqual([]);
      // What the snapshot still owed is put again, and nothing else.
      expect((yield* Ref.get(landed)).slice(3).toSorted()).toEqual(owedIn(stoppedSnapshot).toSorted());
      expect(yield* recordedIn(storage)).toEqual(v8Hashes);
    }).pipe(Effect.scoped, Effect.runPromise));
});
