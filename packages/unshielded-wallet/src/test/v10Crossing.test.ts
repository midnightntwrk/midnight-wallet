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
 * An unshielded wallet at the v10 fork: where it starts, how it hands over, and what it builds on ledger-v10.
 *
 * @remarks
 *   The wallet is the one the package ships, registered with all three variants, over a timeline whose versions reach
 *   `forks.v10`. Everything is asserted against the schedule configured here rather than the native numbers, because
 *   which protocol version a chain reports is a property of the chain.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import {
  type AnyTx,
  NetworkId,
  ProtocolVersion,
  ProtocolVersionMismatchError,
  WalletTransaction,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { Cause, Effect, Either, Fiber, Option, Runtime, type Scope } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it } from 'vitest';
import { type UnshieldedWalletState } from '../UnshieldedWalletAPI.js';
import { V2Tag } from '../v2/index.js';
import { V3Tag } from '../v3/index.js';
import { type PublicKey } from '../types/UnshieldedWalletTypes.js';
import { type CarriedUtxo, type ForkWallet, eitherCoreStateOf, makeForkWallet, utxosOf } from './forkHarness.js';
import { ecdsaIdentity, timelineTransaction, v2Identity } from './forkTimeline.js';

const networkId = NetworkId.NetworkId.Undeployed;

const forks: ProtocolVersion.ForkSchedule = {
  v9: ProtocolVersion.ProtocolVersion(7n),
  v10: ProtocolVersion.ProtocolVersion(11n),
};
/** A chain on ledger-v8. */
const v8Version = 5;
/** A chain on ledger-v9: past `forks.v9`, short of `forks.v10`. */
const v9Version = 9;
/** A chain past `forks.v10` — deliberately past it rather than exactly at it. */
const v10Version = 12;

const schnorr = v2Identity(networkId);
const ecdsa = ecdsaIdentity(networkId);

/** Far enough ahead that nothing here expires, so expiry cannot be what releases a booking. */
const ttl = new Date(2_000_000_000_000);

/** A chain on one ledger version: two coins for `owner`, every message reported at the same version. */
const chainAt = (protocolVersion: number, owner: PublicKey = schnorr) => [
  timelineTransaction({ id: 1, protocolVersion, owner: owner.addressHex, value: 100n }),
  timelineTransaction({ id: 2, protocolVersion, owner: owner.addressHex, value: 200n }),
];

const valuesOf = (utxos: readonly CarriedUtxo[]): readonly bigint[] => utxos.map((utxo) => utxo.value);

const chainReporting =
  (version: number): ChainVersionProbe =>
  () =>
    Promise.resolve(ProtocolVersion.ProtocolVersion(BigInt(version)));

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

/** The wallet's current state, as its public API projects it. */
const publicState = (wallet: ForkWallet): Effect.Effect<UnshieldedWalletState> =>
  Effect.promise(() => rx.firstValueFrom(wallet.unshielded.state));

const sortedValues = (coins: UnshieldedWalletState['availableCoins']): readonly bigint[] =>
  coins.map(({ utxo }) => utxo.value).toSorted((a, b) => Number(a - b));

/** An empty ledger-v9 transaction, sealed at `forks.v9` as an application would seal one it built. */
const v9Transaction = (): AnyTx =>
  WalletTransaction.adopt('Unproven', ledgerV9.Transaction.fromParts(networkId), forks.v9);

/** An empty ledger-v10 transaction, sealed at `forks.v10`. */
const v10Transaction = (): AnyTx =>
  WalletTransaction.adopt('Unproven', ledgerV10.Transaction.fromParts(networkId), forks.v10);

/** A started wallet that asked the chain where to begin and has consumed its whole timeline. */
const syncedWallet = (
  protocolVersion: number,
  publicKey: PublicKey = schnorr,
): Effect.Effect<ForkWallet, never, Scope.Scope> =>
  Effect.gen(function* () {
    const wallet = yield* makeForkWallet({
      timeline: chainAt(protocolVersion, publicKey),
      forkVersion: forks.v9,
      v10ForkVersion: forks.v10,
      publicKey,
      chainVersionProbe: chainReporting(protocolVersion),
    });
    yield* Effect.addFinalizer(() => wallet.stop);
    const settled = yield* Effect.fork(
      wallet.awaitState((state) => state.state.progress.appliedId === 2n).pipe(Effect.orDie),
    );
    yield* wallet.start;
    yield* Fiber.join(settled);
    return wallet;
  });

describe('an unshielded wallet that asks the chain where it is starting, at the v10 fork', () => {
  it.each([
    ['schnorr', schnorr],
    ['ecdsa', ecdsa],
  ] as const)(
    'starts a %s identity on the V3 variant of a chain past forks.v10, without a hand-over at all',
    async (_scheme, identity) =>
      Effect.gen(function* () {
        const wallet = yield* makeForkWallet({
          timeline: chainAt(v10Version, identity),
          forkVersion: forks.v9,
          v10ForkVersion: forks.v10,
          publicKey: identity,
          chainVersionProbe: chainReporting(v10Version),
        });
        yield* Effect.addFinalizer(() => wallet.stop);

        // Before sync has started, the variant is already the ledger-v10 one, at the version the chain answered.
        expect(yield* wallet.activeTag).toBe(V3Tag);
        expect((yield* wallet.currentState).version).toBe(ProtocolVersion.ProtocolVersion(BigInt(v10Version)));

        const settled = yield* Effect.fork(
          wallet.awaitState((state) => state.state.progress.appliedId === 2n).pipe(Effect.orDie),
        );
        yield* wallet.start;

        const final = yield* Fiber.join(settled);
        expect(valuesOf(utxosOf(final.state))).toEqual([100n, 200n]);
        expect(final.state.publicKey.publicKey).toStrictEqual(identity.publicKey);
        expect(yield* wallet.migration).toStrictEqual(Option.none());
        expect(yield* wallet.v3Migration).toStrictEqual(Option.none());
        expect(yield* wallet.activeTag).toBe(V3Tag);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('starts an ecdsa identity on the V2 variant of a chain between forks.v9 and forks.v10', async () =>
    Effect.gen(function* () {
      const wallet = yield* makeForkWallet({
        timeline: chainAt(v9Version, ecdsa),
        forkVersion: forks.v9,
        v10ForkVersion: forks.v10,
        publicKey: ecdsa,
        chainVersionProbe: chainReporting(v9Version),
      });
      yield* Effect.addFinalizer(() => wallet.stop);

      expect(yield* wallet.activeTag).toBe(V2Tag);
      expect((yield* wallet.currentState).version).toBe(ProtocolVersion.ProtocolVersion(BigInt(v9Version)));
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('an unshielded wallet on a chain that reaches forks.v10', () => {
  it('crosses both forks without asking, applying each transaction once and holding them all on the V3 variant', async () =>
    Effect.gen(function* () {
      const timeline = [
        timelineTransaction({ id: 1, protocolVersion: v8Version, owner: schnorr.addressHex, value: 100n }),
        timelineTransaction({ id: 2, protocolVersion: v9Version, owner: schnorr.addressHex, value: 200n }),
        timelineTransaction({ id: 3, protocolVersion: v10Version, owner: schnorr.addressHex, value: 300n }),
      ];
      const wallet = yield* makeForkWallet({
        timeline,
        forkVersion: forks.v9,
        v10ForkVersion: forks.v10,
        publicKey: schnorr,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      const settled = yield* Effect.fork(
        wallet.awaitState((state) => state.state.progress.appliedId === 3n).pipe(Effect.orDie),
      );
      yield* wallet.start;

      const migration = yield* wallet.awaitV3Migration;
      // The V2 variant hands over holding what it read on ledger-v8 and ledger-v9, with the boundary transaction
      // observed but not applied, so the V3 variant fetches it again from the parked cursor.
      expect(migration.from.protocolVersion).toBeGreaterThanOrEqual(forks.v10);
      expect(valuesOf(migration.from.utxos)).toEqual([100n, 200n]);
      expect(migration.to.utxos).toEqual(migration.from.utxos);
      expect(migration.to.appliedId).toBe(2n);
      expect(migration.to.address).toBe(schnorr.address);

      const final = yield* Fiber.join(settled);
      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect(valuesOf(utxosOf(final.state))).toEqual([100n, 200n, 300n]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('hands an ecdsa identity over from the V2 variant to the V3 one as ecdsa, keeping its address', async () =>
    Effect.gen(function* () {
      const timeline = [
        timelineTransaction({ id: 1, protocolVersion: v9Version, owner: ecdsa.addressHex, value: 100n }),
        timelineTransaction({ id: 2, protocolVersion: v10Version, owner: ecdsa.addressHex, value: 200n }),
      ];
      const wallet = yield* makeForkWallet({
        timeline,
        forkVersion: forks.v9,
        v10ForkVersion: forks.v10,
        publicKey: ecdsa,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      const settled = yield* Effect.fork(
        wallet.awaitState((state) => state.state.progress.appliedId === 2n).pipe(Effect.orDie),
      );
      yield* wallet.start;

      const migration = yield* wallet.awaitV3Migration;
      expect(migration.to.address).toBe(ecdsa.address);

      const final = yield* Fiber.join(settled);
      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect(final.state.publicKey.publicKey).toStrictEqual(ecdsa.publicKey);
      expect(valuesOf(utxosOf(final.state))).toEqual([100n, 200n]);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('an unshielded wallet on the V3 variant', () => {
  it.each([
    ['transferTransaction', (wallet: ForkWallet) => wallet.unshielded.transferTransaction([], ttl)],
    ['initSwap', (wallet: ForkWallet) => wallet.unshielded.initSwap({}, [], ttl)],
    [
      'rotateUtxos',
      (wallet: ForkWallet) =>
        Effect.runPromise(publicState(wallet)).then((state) =>
          wallet.unshielded.rotateUtxos([state.availableCoins[0]], [], state.verifyingKey, ttl),
        ),
    ],
  ] as const)(
    'builds with %s a ledger-v10 transaction stamped with forks.v10, the floor of the ledger-v10 epoch',
    async (_operation, build) =>
      Effect.gen(function* () {
        const wallet = yield* syncedWallet(v10Version);

        const built = yield* Effect.promise(() => build(wallet));

        expect(built.protocolVersion).toBe(forks.v10);
        const unwrapped = WalletTransaction.unwrapWithin(built, ProtocolVersion.epochIn(forks.v10, forks));
        expect(Either.getOrThrow(unwrapped)).toBeInstanceOf(ledgerV10.Transaction);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('signs a ledger-v10 transaction it was handed, keeping the stamp the transaction came with', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWallet(v10Version);
      const handed = WalletTransaction.adopt(
        'Unproven',
        ledgerV10.Transaction.fromParts(networkId, undefined, undefined, ledgerV10.Intent.new(ttl)),
        ProtocolVersion.ProtocolVersion(BigInt(v10Version)),
      );

      const signed = yield* Effect.promise(() =>
        wallet.unshielded.signUnprovenTransaction(handed, (data) =>
          Promise.resolve(ledgerV10.signData(ledgerV10.sampleSigningKey(), data)),
        ),
      );

      expect(signed.protocolVersion).toBe(handed.protocolVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('refuses a ledger-v9 transaction, naming the version it was authored for', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWallet(v10Version);

      const failure = Option.getOrThrow(
        yield* failureOf(wallet.unshielded.balanceUnprovenTransaction(v9Transaction())),
      );

      expect(failure).toBeInstanceOf(ProtocolVersionMismatchError);
      expect(failure).toMatchObject({ authoredFor: forks.v9 });
    }).pipe(Effect.scoped, Effect.runPromise));

  it('reverts a ledger-v9 transaction by doing nothing to its state, since it booked nothing on ledger-v10', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWallet(v10Version);

      yield* Effect.promise(() => wallet.unshielded.revertTransaction(v9Transaction()));
      yield* Effect.promise(() => wallet.unshielded.revertFailedSegments(v9Transaction(), [1]));

      expect(sortedValues((yield* publicState(wallet)).availableCoins)).toEqual([100n, 200n]);
      expect(yield* wallet.activeTag).toBe(V3Tag);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should make every coin a transaction it built booked available again when it is reverted, because none was spent', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWallet(v10Version);
      const synced = yield* publicState(wallet);
      const transaction = yield* Effect.promise(() =>
        wallet.unshielded.rotateUtxos(synced.availableCoins, [], synced.verifyingKey, ttl),
      );
      expect(sortedValues((yield* publicState(wallet)).availableCoins)).toEqual([]);

      yield* Effect.promise(() => wallet.unshielded.revertTransaction(transaction));

      expect(sortedValues((yield* publicState(wallet)).availableCoins)).toEqual([100n, 200n]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('restores a snapshot it wrote onto the V3 variant directly, with what it held and no hand-over', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWallet(v10Version);

      const snapshot = yield* Effect.promise(() => wallet.unshielded.serializeState());
      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      const tag = yield* restored.runtime.currentVariant.pipe(
        Effect.map((current) => current.runningVariant.__polyTag__),
      );
      expect(tag).toBe(V3Tag);
      const state = yield* Effect.promise(() => rx.firstValueFrom(restored.state));
      expect(valuesOf(utxosOf(eitherCoreStateOf(state)))).toEqual([100n, 200n]);
      // The snapshot names its writer, so it goes home rather than to the variant below and across the fork again.
      expect(yield* wallet.v3Migration).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('an unshielded wallet on the V2 variant, short of forks.v10', () => {
  it('refuses a ledger-v10 transaction, whose epoch begins where its own ends', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedWallet(v9Version);
      expect(yield* wallet.activeTag).toBe(V2Tag);

      const failure = Option.getOrThrow(
        yield* failureOf(wallet.unshielded.balanceUnprovenTransaction(v10Transaction())),
      );

      expect(failure).toBeInstanceOf(ProtocolVersionMismatchError);
      expect(failure).toMatchObject({ authoredFor: forks.v10 });
    }).pipe(Effect.scoped, Effect.runPromise));
});
