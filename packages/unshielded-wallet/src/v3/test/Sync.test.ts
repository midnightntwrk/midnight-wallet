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
import * as ledger from '@midnightntwrk/ledger-v10';
import { IndexerLiveness, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { V10 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { Effect, Either, HashMap, Option, pipe, type Scope } from 'effect';
import { describe, expect, it } from 'vitest';
import { createKeystore, PublicKey } from '../KeyStore.js';
import { type CoreWallet as CoreWalletType, CoreWallet } from '../CoreWallet.js';
import { makeDefaultV3SerializationCapability } from '../Serialization.js';
import { makeDefaultSyncCapability, makeSimulatorSyncCapability } from '../Sync.js';
import { type PendingUtxo, UnshieldedState, UtxoWithMeta } from '../UnshieldedState.js';
import { type SyncUpdate, type UnshieldedTransaction, type WalletSyncUpdate } from '../SyncSchema.js';
import { generateMockUtxoWithMeta, utxoHash } from './testUtils.js';
import { LATER_FIELD, laterFieldIn, storedByLaterRelease } from '../../test/laterReleaseField.js';

/**
 * The whole supported span, so no message in these tests falls beyond the running variant's range: they are about
 * booking expiry, not the activation boundary (`syncCapability.test.ts` covers that).
 */
const activeRange = ProtocolVersion.makeRange(ProtocolVersion.MinSupportedVersion, ProtocolVersion.MaxSupportedVersion);

/** Simulator time in the simulator tests, which set it either side of this instant. */
const SIM_TTL = new Date('2026-01-01T01:00:00.000Z');

/** An expiry every real clock has passed, so the indexer path always treats a booking dated here as stale. */
const LONG_EXPIRED = new Date(0);

/** An expiry no real clock has reached, so a booking dated here is always still live. */
const FAR_FUTURE = new Date('2999-01-01T00:00:00.000Z');

const sample = ledger.sampleSigningKey();
const keystore = createKeystore(
  { kind: sample.tag, secret: Buffer.from(sample.value, 'hex') },
  NetworkId.NetworkId.Undeployed,
);
const ownerPublicKey = PublicKey.fromKeyStore(keystore);

/**
 * Connected, with the indexer confirmed level with the node, so only the transaction cursor decides whether the wallet
 * has caught up.
 */
const connected = (
  available: readonly UtxoWithMeta[],
  pending: ReadonlyArray<Omit<PendingUtxo, 'restored'>>,
  progress: { appliedId: bigint; highestTransactionId: bigint },
): CoreWalletType =>
  pipe(
    CoreWallet.restore(
      UnshieldedState.restore(available, pending),
      ownerPublicKey,
      progress,
      ProtocolVersion.ProtocolVersion(1n),
      NetworkId.NetworkId.Undeployed,
    ),
    (wallet) =>
      CoreWallet.updateProgress(wallet, {
        isConnected: true,
        indexerLiveness: IndexerLiveness.InSync({ indexerHeight: 1_000n, finalizedHeight: 1_000n }),
      }),
  );

/**
 * Connected and level with the chain at `atTransactionId`, which is where the wallet has the whole picture and may
 * sweep. Tests pass the id the update under test carries, so the wallet is still level once that update is applied.
 */
const walletHolding = (
  available: readonly UtxoWithMeta[],
  pending: ReadonlyArray<Omit<PendingUtxo, 'restored'>>,
  atTransactionId: bigint = 1n,
  appliedTransactionId: bigint = atTransactionId,
): CoreWalletType =>
  connected(available, pending, { appliedId: appliedTransactionId, highestTransactionId: atTransactionId });

/** Still replaying history from a cursor behind the chain, so transactions it has not seen yet are still coming. */
const walletCatchingUp = (
  available: readonly UtxoWithMeta[],
  pending: ReadonlyArray<Omit<PendingUtxo, 'restored'>>,
): CoreWalletType => connected(available, pending, { appliedId: 1n, highestTransactionId: 900n });

/** Records nothing: these tests are about wallet state, and history is written on a forked fibre regardless. */
const historyContext = { transactionHistoryService: { put: () => Effect.void } };

const transaction = (id: number): UnshieldedTransaction =>
  ({
    id,
    hash: `hash-${id}`,
    type: 'RegularTransaction',
    protocolVersion: 1,
    block: { hash: `block-${id}`, height: id, timestamp: new Date('2026-01-01T00:00:00.000Z') },
    transactionResult: { status: 'SUCCESS', segments: null },
    // Type cast required because: `UnshieldedTransaction` is a Schema.Data class, and these tests need a plain
    // decoded value rather than a wire payload to decode.
  }) as unknown as UnshieldedTransaction;

const transactionUpdate = (
  id: number,
  created: readonly UtxoWithMeta[],
  spent: readonly UtxoWithMeta[],
): WalletSyncUpdate => ({
  type: 'UnshieldedTransaction',
  transaction: transaction(id),
  createdUtxos: created,
  spentUtxos: spent,
  status: 'SUCCESS',
});

/** Zero is the source saying it has no chain-tip version to report, so the progress carries no version signal. */
const progressUpdate = (highestTransactionId: number): WalletSyncUpdate => ({
  type: 'UnshieldedTransactionsProgress',
  highestTransactionId,
  protocolVersion: 0,
});

const livenessUpdate = (verdict: IndexerLiveness.IndexerLiveness): SyncUpdate => ({ type: 'IndexerLiveness', verdict });

const getOrThrow = <E, A>(either: Either.Either<A, E>): A =>
  pipe(
    either,
    Either.getOrThrowWith((e) => new Error(`Unexpected error: ${JSON.stringify(e)}`)),
  );

describe('Unshielded indexer sync capability', () => {
  // This path follows the chain, so it expires against wall time. These tests pick expiries no real clock can sit
  // between: the epoch is always past, and the year 2999 is always ahead. The boundary at the expiry itself is
  // pinned where it belongs, on `UnshieldedState.expirePending`.
  const capability = makeDefaultSyncCapability(
    { indexerClientConnection: { indexerHttpUrl: 'http://unused' } },
    () => historyContext,
  );

  describe('expiring bookings on an applied update', () => {
    it('releases a booking whose expiry has passed', () => {
      // Nothing else releases a booking taken for a transaction that was abandoned before submission, so the
      // wallet has to notice on its own that the transaction can no longer be accepted.
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-stale', outputNo: 0 });

      const after = getOrThrow(
        capability.applyUpdate(
          walletHolding([], [{ utxo: booked, ttl: LONG_EXPIRED }], 9n),
          progressUpdate(9),
          activeRange,
        ),
      );

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(true);
      expect(HashMap.size(after.state.pendingUtxos)).toEqual(0);
    });

    it('leaves a booking alone while sync is still catching up, however old its expiry', () => {
      // Replaying history from a cursor behind the chain, the wallet has not yet been told about the transaction
      // that spent this coin. Releasing on that evidence offers a coin the chain has already taken, and the
      // over-reported balance lasts until the replay reaches the spend.
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-catching-up', outputNo: 0 });

      const after = getOrThrow(
        capability.applyUpdate(
          walletCatchingUp([], [{ utxo: booked, ttl: LONG_EXPIRED }]),
          progressUpdate(900),
          activeRange,
        ),
      );

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(false);
      expect(Option.getOrNull(HashMap.get(after.state.pendingUtxos, utxoHash(booked)))).toEqual({
        utxo: booked,
        ttl: LONG_EXPIRED,
        restored: true,
      });
    });

    it('leaves a booking whose expiry has not passed', () => {
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-live', outputNo: 0 });

      const after = getOrThrow(
        capability.applyUpdate(walletHolding([], [{ utxo: booked, ttl: FAR_FUTURE }]), progressUpdate(9), activeRange),
      );

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(false);
      expect(Option.getOrNull(HashMap.get(after.state.pendingUtxos, utxoHash(booked)))).toEqual({
        utxo: booked,
        ttl: FAR_FUTURE,
        restored: true,
      });
    });

    it('sweeps on a progress update, so a wallet with no transactions of its own still recovers', () => {
      // A leaked booking blocks its coin whether or not the address sees further activity.
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-quiet', outputNo: 0 });

      const after = getOrThrow(
        capability.applyUpdate(
          walletHolding([], [{ utxo: booked, ttl: LONG_EXPIRED }], 42n),
          progressUpdate(42),
          activeRange,
        ),
      );

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(true);
      expect(after.progress.highestTransactionId).toEqual(42n);
    });

    it('sweeps on a transaction update, and still applies the update', () => {
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-stale-tx', outputNo: 0 });
      const arriving = generateMockUtxoWithMeta({ intentHash: 'h-arriving', outputNo: 0 });

      const after = getOrThrow(
        capability.applyUpdate(
          walletHolding([], [{ utxo: booked, ttl: LONG_EXPIRED }], 5n, 4n),
          transactionUpdate(5, [arriving], []),
          activeRange,
        ),
      );

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(true);
      expect(HashMap.has(after.state.availableUtxos, utxoHash(arriving))).toBe(true);
      expect(HashMap.size(after.state.pendingUtxos)).toEqual(0);
      expect(after.progress.appliedId).toEqual(5n);
    });

    it('leaves an unexpired booking alone while releasing an expired one in the same sweep', () => {
      const stale = generateMockUtxoWithMeta({ intentHash: 'h-mixed-stale', outputNo: 0 });
      const live = generateMockUtxoWithMeta({ intentHash: 'h-mixed-live', outputNo: 0 });
      const wallet = walletHolding(
        [],
        [
          { utxo: stale, ttl: LONG_EXPIRED },
          { utxo: live, ttl: FAR_FUTURE },
        ],
      );

      const after = getOrThrow(capability.applyUpdate(wallet, progressUpdate(1), activeRange));

      expect([...HashMap.keys(after.state.availableUtxos)]).toEqual([utxoHash(stale)]);
      expect([...HashMap.keys(after.state.pendingUtxos)]).toEqual([utxoHash(live)]);
    });

    it('ends with one entry for a coin whose creating transaction replays after its booking expired', () => {
      // The two halves of the reported failure meet here: a stale booking and a resync that re-delivers the
      // transaction which created the booked coin.
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-replayed', outputNo: 0 });

      const after = getOrThrow(
        capability.applyUpdate(
          walletHolding([], [{ utxo: booked, ttl: LONG_EXPIRED }], 6n, 5n),
          transactionUpdate(6, [booked], []),
          activeRange,
        ),
      );

      expect([...HashMap.keys(after.state.availableUtxos)]).toEqual([utxoHash(booked)]);
      expect(HashMap.size(after.state.pendingUtxos)).toEqual(0);
    });

    it('keeps a confirmed spend gone rather than releasing it', () => {
      // A booking cleared by its transaction confirming must not come back through the sweep.
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-confirmed', outputNo: 0 });

      const after = getOrThrow(
        capability.applyUpdate(
          walletHolding([], [{ utxo: booked, ttl: LONG_EXPIRED }], 7n, 6n),
          transactionUpdate(7, [], [booked]),
          activeRange,
        ),
      );

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(false);
      expect(HashMap.size(after.state.pendingUtxos)).toEqual(0);
    });

    it('sweeps on the liveness verdict that completes sync, so a wallet level with a quiet indexer still recovers', () => {
      // At start-up the indexer's progress reaches the tip in well under a second, while the first liveness verdict
      // takes seconds to arrive. Until it does, `Unknown` holds completion back and the sweep with it; the verdict is
      // then the update that makes the wallet complete, and a quiet chain may send nothing else for a long time.
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-awaiting-verdict', outputNo: 0 });
      const awaitingVerdict = CoreWallet.updateProgress(walletHolding([], [{ utxo: booked, ttl: LONG_EXPIRED }]), {
        indexerLiveness: IndexerLiveness.Unknown(),
      });

      const after = getOrThrow(
        capability.applyUpdate(
          awaitingVerdict,
          livenessUpdate(IndexerLiveness.InSync({ indexerHeight: 1_000n, finalizedHeight: 1_000n })),
          activeRange,
        ),
      );

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(true);
      expect(HashMap.size(after.state.pendingUtxos)).toEqual(0);
    });

    it('should write a snapshot field this build does not know back after the sweep, so a later release reading the snapshot still finds it', () => {
      // An application may save the snapshot after any update, so a field it was restored with, stored by a later
      // release, has to survive the sweep that releases a lapsed booking, not only a bare read and write.
      const serialization = makeDefaultV3SerializationCapability();
      const booked = generateMockUtxoWithMeta({ intentHash: 'h-restored-lapsed', outputNo: 0 });
      const stored = storedByLaterRelease(
        serialization.serialize(walletHolding([], [{ utxo: booked, ttl: LONG_EXPIRED }], 9n)),
      );
      const restored = getOrThrow(serialization.deserialize(stored));
      const reconnected = CoreWallet.updateProgress(restored, {
        isConnected: true,
        indexerLiveness: IndexerLiveness.InSync({ indexerHeight: 1_000n, finalizedHeight: 1_000n }),
      });
      expect(HashMap.has(reconnected.state.pendingUtxos, utxoHash(booked))).toBe(true);

      const after = getOrThrow(capability.applyUpdate(reconnected, progressUpdate(9), activeRange));

      expect(HashMap.has(after.state.availableUtxos, utxoHash(booked))).toBe(true);
      expect(HashMap.size(after.state.pendingUtxos)).toEqual(0);
      expect(laterFieldIn(serialization.serialize(after))).toStrictEqual(LATER_FIELD);
    });
  });
});

describe('Unshielded simulator sync capability', () => {
  /**
   * The simulator path works out created and spent coins by diffing against the simulator's own UTxO set, so a booked
   * coin has to be one the simulator actually holds — a fabricated one reads as spent and is dropped, not swept.
   */
  const simulatorHoldingOneCoin = (
    currentTime: Date,
  ): Effect.Effect<{ state: V10.SimulatorState; coin: UtxoWithMeta }, unknown, Scope.Scope> =>
    Effect.gen(function* () {
      const simulator = yield* V10.Simulator.init({
        genesisMints: [
          {
            type: 'unshielded',
            tokenType: ledger.nativeToken().raw,
            // Night is claimed rather than minted, and a claim below roughly 14,000 does not go through.
            amount: 1_000_000n,
            recipient: ownerPublicKey.addressHex,
            verifyingKey: ownerPublicKey.publicKey,
          },
        ],
      });
      const latest = yield* simulator.getLatestState();
      const state = { ...latest, currentTime };
      const [utxo] = Array.from(state.ledger.utxo.filter(ownerPublicKey.addressHex));

      return {
        state,
        coin: new UtxoWithMeta({ utxo, meta: { ctime: currentTime, registeredForDustGeneration: false } }),
      };
    });

  it('expires a booking against simulator time, not the system clock', () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Simulator time is the wallet's clock in simulation mode, and it does not track the wall clock at all.
          const { state, coin } = yield* simulatorHoldingOneCoin(new Date(SIM_TTL.getTime() + 1));

          const after = getOrThrow(
            makeSimulatorSyncCapability().applyUpdate(
              walletHolding([], [{ utxo: coin, ttl: SIM_TTL }]),
              { update: state },
              activeRange,
            ),
          );

          expect(HashMap.has(after.state.availableUtxos, utxoHash(coin))).toBe(true);
          expect(HashMap.size(after.state.availableUtxos)).toEqual(1);
          expect(HashMap.size(after.state.pendingUtxos)).toEqual(0);
        }),
      ),
    ));

  it('leaves a booking whose expiry simulator time has not yet reached', () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { state, coin } = yield* simulatorHoldingOneCoin(new Date(SIM_TTL.getTime() - 1));

          const after = getOrThrow(
            makeSimulatorSyncCapability().applyUpdate(
              walletHolding([], [{ utxo: coin, ttl: SIM_TTL }]),
              { update: state },
              activeRange,
            ),
          );

          expect(HashMap.size(after.state.availableUtxos)).toEqual(0);
          expect(Option.getOrNull(HashMap.get(after.state.pendingUtxos, utxoHash(coin)))).toEqual({
            utxo: coin,
            ttl: SIM_TTL,
            restored: true,
          });
        }),
      ),
    ));

  describe('restored from a snapshot holding a field this build does not know', () => {
    const serialization = makeDefaultV3SerializationCapability();
    const restoredCarrying = (wallet: CoreWalletType): CoreWalletType =>
      getOrThrow(serialization.deserialize(storedByLaterRelease(serialization.serialize(wallet))));

    it('should write the field back after a chain state that releases a lapsed booking, so a later release reading the snapshot still finds it', () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { state, coin } = yield* simulatorHoldingOneCoin(new Date(SIM_TTL.getTime() + 1));
            const restored = restoredCarrying(walletHolding([], [{ utxo: coin, ttl: SIM_TTL }]));
            expect(HashMap.size(restored.state.pendingUtxos)).toEqual(1);

            const after = getOrThrow(
              makeSimulatorSyncCapability().applyUpdate(restored, { update: state }, activeRange),
            );

            expect(HashMap.has(after.state.availableUtxos, utxoHash(coin))).toBe(true);
            expect(laterFieldIn(serialization.serialize(after))).toStrictEqual(LATER_FIELD);
          }),
        ),
      ));

    it('should write the field back after a chain state that delivers a new coin, so a later release reading the snapshot still finds it', () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { state, coin } = yield* simulatorHoldingOneCoin(new Date(SIM_TTL.getTime() + 1));
            const restored = restoredCarrying(walletHolding([], []));
            expect(HashMap.size(restored.state.availableUtxos)).toEqual(0);

            const after = getOrThrow(
              makeSimulatorSyncCapability().applyUpdate(restored, { update: state }, activeRange),
            );

            expect(HashMap.has(after.state.availableUtxos, utxoHash(coin))).toBe(true);
            expect(laterFieldIn(serialization.serialize(after))).toStrictEqual(LATER_FIELD);
          }),
        ),
      ));

    it('should write the field back after a chain state beyond the variant, which only records its version, so a later release reading the snapshot still finds it', () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { state } = yield* simulatorHoldingOneCoin(new Date(SIM_TTL.getTime() + 1));
            const chainVersion = ProtocolVersion.ProtocolVersion(7n);
            // The variant's range ends where this chain state starts, so the state belongs to whatever replaces it.
            const endingHere = ProtocolVersion.makeRange(ProtocolVersion.MinSupportedVersion, chainVersion);
            const restored = restoredCarrying(walletHolding([], []));
            expect(restored.protocolVersion).not.toEqual(chainVersion);

            const after = getOrThrow(
              makeSimulatorSyncCapability().applyUpdate(
                restored,
                { update: { ...state, protocolVersion: chainVersion } },
                endingHere,
              ),
            );

            expect(after.protocolVersion).toEqual(chainVersion);
            expect(laterFieldIn(serialization.serialize(after))).toStrictEqual(LATER_FIELD);
          }),
        ),
      ));

    it('should write the field back after a liveness verdict, so a later release reading the snapshot still finds it', () => {
      const restored = restoredCarrying(walletHolding([], []));
      expect(IndexerLiveness.isInSync(restored.progress.indexerLiveness)).toBe(false);

      const after = getOrThrow(
        makeSimulatorSyncCapability().applyUpdate(
          restored,
          {
            type: 'IndexerLiveness',
            verdict: IndexerLiveness.InSync({ indexerHeight: 1_000n, finalizedHeight: 1_000n }),
          },
          activeRange,
        ),
      );

      expect(IndexerLiveness.isInSync(after.progress.indexerLiveness)).toBe(true);
      expect(laterFieldIn(serialization.serialize(after))).toStrictEqual(LATER_FIELD);
    });
  });
});
