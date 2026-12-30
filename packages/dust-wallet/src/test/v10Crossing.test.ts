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
 * A dust wallet at the v10 fork: where it starts, how it hands over, and what it builds on ledger-v10.
 *
 * @remarks
 *   The wallet is the one the package ships, registered with all three variants, over one dust timeline that reaches
 *   `forks.v10`. Its events are a real ledger-v9 dust chain's; the ones reported from `forks.v10` are framed as
 *   ledger-v10 frames them, which is the whole of what the v10 fork changes about a dust event, since it keeps dust
 *   state as it was. Everything is asserted against the schedule configured here rather than the native numbers,
 *   because which protocol version a chain reports is a property of the chain.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import {
  type AnyTx,
  NetworkId,
  ProtocolVersion,
  ProtocolVersionMismatchError,
  type UnprovenTx,
  WalletTransaction,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { Cause, Effect, Either, Option, Runtime, type Scope, Stream } from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { type DustKeysByEpoch } from '../DustWallet.js';
import { V2Tag } from '../v2/RunningV2Variant.js';
import { DUST_EVENT_COUNT, type DustChain, buildDustChain, dustSeed } from '../v2/test/dustEvents.js';
import { V3Tag } from '../v3/RunningV3Variant.js';
import { type TimelineEvent, reframeAsV10 } from './forkReplay.js';
import { balanceAt, dustCount } from './forkWalletAssertions.js';
import { type V10ForkWallet, makeV10ForkWallet } from './v10ForkHarness.js';

const networkId = NetworkId.NetworkId.Undeployed;

const forks: ProtocolVersion.ForkSchedule = {
  v9: ProtocolVersion.ProtocolVersion(7n),
  v10: ProtocolVersion.ProtocolVersion(11n),
};
/** A chain on ledger-v9: past `forks.v9`, short of `forks.v10`. */
const v9Version = ProtocolVersion.ProtocolVersion(9n);
/** A chain past `forks.v10` — deliberately past it rather than exactly at it. */
const v10Version = ProtocolVersion.ProtocolVersion(12n);

/**
 * The chain's dust events, numbered from 1, with the ones from `firstV10Id` on reported past `forks.v10`.
 *
 * @param chain The ledger-v9 dust chain whose events these are.
 * @param firstV10Id The first id reported past `forks.v10`, framed as ledger-v10 frames it; every earlier one is
 *   reported between the forks, framed as ledger-v9 framed it.
 */
const timelineOf = (chain: DustChain, firstV10Id: number): readonly TimelineEvent[] =>
  chain.eventBytes.map((bytes, index) =>
    index + 1 < firstV10Id
      ? { id: index + 1, bytes, protocolVersion: Number(v9Version) }
      : { id: index + 1, bytes: reframeAsV10(bytes), protocolVersion: Number(v10Version) },
  );

const chainReporting =
  (version: ProtocolVersion.ProtocolVersion): ChainVersionProbe =>
  () =>
    Promise.resolve(version);

/** A wallet over `timeline`, started where the chain says its timeline starts, and stopped with the scope. */
const walletOn = (
  chain: DustChain,
  timeline: readonly TimelineEvent[],
  startsAt: ProtocolVersion.ProtocolVersion,
): Effect.Effect<V10ForkWallet, never, Scope.Scope> =>
  Effect.acquireRelease(
    makeV10ForkWallet({
      timeline,
      networkId,
      forks,
      seed: dustSeed(),
      syncTime: chain.syncTime,
      chainVersionProbe: chainReporting(startsAt),
    }),
    (wallet) => wallet.stop,
  );

/** A wallet on a chain whose whole dust timeline is past `forks.v10`, synchronized and holding its dust. */
const syncedV3Wallet: Effect.Effect<
  Readonly<{ wallet: V10ForkWallet; chain: DustChain }>,
  unknown,
  Scope.Scope
> = Effect.gen(function* () {
  const chain = yield* Effect.promise(() => buildDustChain());
  const wallet = yield* walletOn(chain, timelineOf(chain, 1), v10Version);
  yield* wallet.start;
  yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
  return { wallet, chain };
});

/** The failure a wallet call rejected with, or none when it resolved. */
const failureOf = (call: Promise<unknown>): Effect.Effect<Option.Option<unknown>> =>
  Effect.promise(() =>
    call.then(
      () => Option.none<unknown>(),
      (rejection: unknown) =>
        Runtime.isFiberFailure(rejection)
          ? Cause.failureOption(rejection[Runtime.FiberFailureCauseId])
          : Option.some(rejection),
    ),
  );

/** A ledger-v10 transaction, sealed at the version the chain reports. */
const v10Transaction = (): AnyTx =>
  WalletTransaction.adopt('Unproven', ledgerV10.Transaction.fromParts(networkId), v10Version);

/** A ledger-v9 transaction, sealed between the forks. */
const v9Transaction = (): AnyTx =>
  WalletTransaction.adopt('Unproven', ledgerV9.Transaction.fromParts(networkId), v9Version);

/** The ledger object inside a handle this wallet built, read in the epoch its stamp is in. */
const carried = (handle: UnprovenTx): unknown =>
  Either.getOrThrow(
    WalletTransaction.unwrapWithin<unknown>(handle, ProtocolVersion.epochIn(handle.protocolVersion, forks)),
  );

describe('a dust wallet that asks the chain where its timeline starts', () => {
  it('starts on the V3 variant when the timeline starts past forks.v10, and reads its dust there with no hand-over', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOn(chain, timelineOf(chain, 1), v10Version);

      expect(yield* wallet.activeTag).toBe(V3Tag);

      yield* wallet.start;
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);

      expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);
      expect(synced.state.protocolVersion).toBeGreaterThanOrEqual(forks.v10);
      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect(yield* wallet.v3Migration).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise));

  it('starts on the V2 variant when the timeline starts between the forks', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOn(chain, timelineOf(chain, DUST_EVENT_COUNT + 1), v9Version);

      expect(yield* wallet.activeTag).toBe(V2Tag);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('a dust wallet holding ledger-v9 dust when the chain reaches forks.v10', () => {
  it('hands over to the V3 variant at the first event past forks.v10, carrying its dust and position, and reads on from there', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const firstV10Id = 3;
      const wallet = yield* walletOn(chain, timelineOf(chain, firstV10Id), v9Version);
      expect(yield* wallet.activeTag).toBe(V2Tag);

      yield* wallet.start;
      const handedOver = yield* wallet.awaitV3Migration;
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);

      // The V2 variant read the events between the forks and nothing past them; the V3 variant was handed exactly that
      // dust, at the same position, and went on from the first event past `forks.v10` without reading an earlier one
      // twice.
      expect(handedOver.from.dustCount).toBe(firstV10Id - 1);
      expect(handedOver.to.dustCount).toBe(firstV10Id - 1);
      expect(handedOver.to.appliedIndex).toBe(handedOver.from.appliedIndex);
      expect(dustCount(synced.state)).toBe(DUST_EVENT_COUNT);
      expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);
      expect(synced.state.protocolVersion).toBeGreaterThanOrEqual(forks.v10);
      expect(yield* wallet.activeTag).toBe(V3Tag);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('a dust wallet restored from a snapshot the V3 variant wrote', () => {
  it('restores onto the V3 variant directly, with the dust it held and no hand-over', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedV3Wallet;
      const snapshot = yield* Effect.promise(() => wallet.dust.serializeState());
      const held = (yield* wallet.currentState).state;

      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      const current = yield* restored.runtime.currentVariant;
      expect(current.runningVariant.__polyTag__).toBe(V3Tag);
      const { state } = Option.getOrThrow(yield* Stream.runHead(Stream.take(restored.runtime.stateChanges, 1)));
      expect(state.state.utxos.map(({ nonce }) => nonce)).toEqual(held.state.utxos.map(({ nonce }) => nonce));
      expect(yield* wallet.v3Migration).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('a dust wallet on the V3 variant', () => {
  it('steps its synchronization by hand with the ledger-v10 key', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOn(chain, timelineOf(chain, 1), v10Version);

      yield* Effect.promise(() => wallet.dust.stepSync(wallet.keys));

      expect(dustCount((yield* wallet.currentState).state)).toBe(DUST_EVENT_COUNT);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('stamps a dust generation transaction it builds with forks.v10, as a ledger-v10 transaction', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedV3Wallet;
      const verifyingKey = ledgerV9.signatureVerifyingKey(ledgerV9.sampleSigningKey());

      const built = yield* Effect.promise(() =>
        wallet.dust.createDustGenerationTransaction(
          undefined,
          new Date(Date.now() + 3_600_000),
          [],
          verifyingKey,
          undefined,
        ),
      );

      expect(built.protocolVersion).toBe(forks.v10);
      expect(carried(built)).toBeInstanceOf(ledgerV10.Transaction);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('pays a fee out of the dust it holds, stamping the balancing transaction with forks.v10 and pricing it on ledger-v10', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedV3Wallet;

      const { transaction, blockData } = yield* Effect.promise(() =>
        wallet.dust.balanceTransactions([v10Transaction()], new Date(Date.now() + 3_600_000)),
      );

      expect(transaction.protocolVersion).toBe(forks.v10);
      expect(carried(transaction)).toBeInstanceOf(ledgerV10.Transaction);
      expect(blockData.ledgerParameters).toBeInstanceOf(ledgerV10.LedgerParameters);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('prices a ledger-v10 transaction', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedV3Wallet;

      expect(yield* Effect.promise(() => wallet.dust.calculateFee([v10Transaction()]))).toBeGreaterThan(0n);
      expect(yield* Effect.promise(() => wallet.dust.estimateFee([v10Transaction()]))).toBeGreaterThan(0n);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('refuses a transaction built between the forks, naming the version it was built for', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedV3Wallet;

      const failure = Option.getOrThrow(yield* failureOf(wallet.dust.calculateFee([v9Transaction()])));

      expect(failure).toBeInstanceOf(ProtocolVersionMismatchError);
      expect(failure).toMatchObject({ authoredFor: v9Version });
    }).pipe(Effect.scoped, Effect.runPromise));

  it('reverts a transaction built between the forks by doing nothing to its state', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedV3Wallet;

      yield* Effect.promise(() => wallet.dust.revertTransaction(v9Transaction()));

      expect(dustCount((yield* wallet.currentState).state)).toBe(DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V3Tag);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('releases the dust a transaction it balanced had booked, when that transaction is reverted', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedV3Wallet;
      const { transaction } = yield* Effect.promise(() =>
        wallet.dust.balanceTransactions([v10Transaction()], new Date(Date.now() + 3_600_000)),
      );
      expect((yield* wallet.currentState).state.pendingDust).not.toEqual([]);

      yield* Effect.promise(() => wallet.dust.revertTransaction(transaction));

      const reverted = (yield* wallet.currentState).state;
      expect(reverted.pendingDust).toEqual([]);
      expect(dustCount(reverted)).toBe(DUST_EVENT_COUNT);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('the dust keys a forking wallet is started with', () => {
  it('hold a ledger-v10 key beside the ledger-v8 and ledger-v9 ones, all three required', () => {
    expectTypeOf<DustKeysByEpoch['v10']>().toEqualTypeOf<ledgerV10.DustSecretKey>();
    expectTypeOf<keyof DustKeysByEpoch>().toEqualTypeOf<'v8' | 'v9' | 'v10'>();
    expectTypeOf<Pick<DustKeysByEpoch, 'v10'>>().toEqualTypeOf<Readonly<{ v10: ledgerV10.DustSecretKey }>>();
  });
});
