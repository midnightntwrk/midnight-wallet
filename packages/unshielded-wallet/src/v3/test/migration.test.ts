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
// The migration seam. Unshielded's cross-ledger migration is a STRUCTURAL CARRY, field for field rather than the
// byte-level round trip shielded uses or the fresh-state-and-replay dust uses: unshielded state is public UTXO data,
// so there is nothing to decrypt and no reason to drop it and wait for a replay. Every UTXO crosses, and every one of
// them crosses as AVAILABLE — a booking made for a transaction of the previous ledger version outlives its own reason
// at the boundary. The key is not transformed at all: ledger-v9 and ledger-v10 both state a verifying key as a
// `{tag, value}` record, so it crosses as it is, scheme and all.
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { IndexerLiveness, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Effect, HashMap, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { CoreWallet } from '../CoreWallet.js';
import { createKeystore, PublicKey } from '../KeyStore.js';
import {
  makeCarryOverMigration,
  makeCrossLedgerMigration,
  makeEmptyWalletMigration,
  type PreviousLedgerWallet,
} from '../Migration.js';
import { makeDefaultV3SerializationCapability } from '../Serialization.js';
import { UnshieldedState } from '../UnshieldedState.js';
import { fixtureOwner, fixtureTransaction, fixtureUtxo } from './syncFixtures.js';
import { historyOwedBy, historyUpdateTrait } from '../HistoryDrain.js';

const owner = fixtureOwner();

/** The expiry a fixture booking was taken with. The migration releases bookings whatever their expiry. */
const BOOKING_TTL = new Date('2999-01-01T00:00:00.000Z');

/** An ecdsa key, which ledger-v9 already supports, so a wallet holding one can reach the v10 fork. */
const ecdsaOwner = PublicKey.fromKeyStore(
  createKeystore({ kind: 'ecdsa', secret: Buffer.alloc(32, 7) }, NetworkId.NetworkId.Undeployed),
);

/**
 * A previous-ledger (v9) wallet, described structurally. Its verifying key is a `{tag, value}` record naming its scheme
 * — exactly what ledger-v9 hands out, and the same shape ledger-v10 uses.
 */
const previousWallet = (params: {
  readonly available: readonly ReturnType<typeof fixtureUtxo>[];
  readonly pending?: readonly ReturnType<typeof fixtureUtxo>[];
  readonly appliedId: bigint;
  readonly protocolVersion: bigint;
  readonly owner?: PublicKey;
}): PreviousLedgerWallet => ({
  // Built through the real `UnshieldedState`, not from plain arrays: the previous variant hands over a state whose
  // UTXOs live in Effect `HashMap`s, and a fixture that passed arrays would let a migration that iterated entries
  // instead of values pass here and fail only against a real wallet. A booking there is the UTXO plus its expiry, as
  // the previous variant holds it, so the migration has to unwrap it rather than read it as a UTXO.
  state: UnshieldedState.restore(
    params.available,
    (params.pending ?? []).map((utxo) => ({ utxo, ttl: BOOKING_TTL })),
  ),
  publicKey: {
    publicKey: (params.owner ?? owner).publicKey,
    addressHex: (params.owner ?? owner).addressHex,
    address: (params.owner ?? owner).address,
  },
  networkId: NetworkId.NetworkId.Undeployed,
  protocolVersion: params.protocolVersion,
  progress: {
    appliedId: params.appliedId,
    highestTransactionId: params.appliedId,
    isConnected: true,
    indexerLiveness: IndexerLiveness.Unknown(),
  },
});

describe('unshielded state migration', () => {
  describe('empty-wallet migration', () => {
    it('produces a coinless wallet on the configured network', async () => {
      const migration = makeEmptyWalletMigration({ networkId: NetworkId.NetworkId.Undeployed });
      const wallet = await Effect.runPromise(migration.migrate(null));

      expect(HashMap.size(wallet.state.availableUtxos)).toBe(0);
      expect(HashMap.size(wallet.state.pendingUtxos)).toBe(0);
      expect(wallet.networkId).toBe(NetworkId.NetworkId.Undeployed);
    });
  });

  describe('carry-over migration', () => {
    it('hands the previous state straight back when both sides share a ledger version', async () => {
      const previous = CoreWallet.restore(
        UnshieldedState.restore([fixtureUtxo(owner, 100n, 0)], []),
        owner,
        { appliedId: 4n, highestTransactionId: 4n },
        ProtocolVersion.ProtocolVersion(3n),
        NetworkId.NetworkId.Undeployed,
      );

      const wallet = await Effect.runPromise(makeCarryOverMigration().migrate(previous));

      expect(wallet).toBe(previous);
    });
  });

  describe('cross-ledger migration', () => {
    it('should carry what the previous wallet owed its history, exactly as its sync delivered it, so the variant it hands over to writes it', async () => {
      // The cursor crosses with the wallet, so this variant never re-fetches a transaction the previous one applied:
      // what that one still owed reaches the history through this carry or not at all.
      const owed = [
        fixtureTransaction({ id: 3, protocolVersion: 5, createdUtxos: [fixtureUtxo(owner, 100n, 0)] }),
        fixtureTransaction({ id: 4, protocolVersion: 6, spentUtxos: [fixtureUtxo(owner, 9n, 1)], status: 'FAILURE' }),
      ];
      const previous = previousWallet({ available: [], appliedId: 4n, protocolVersion: 6n });

      const wallet = await Effect.runPromise(
        makeCrossLedgerMigration().migrate({
          ...previous,
          historyBacklog: HistoryBacklog.fromEntries(historyUpdateTrait, owed),
        }),
      );

      expect(historyOwedBy(wallet)).toEqual(owed);
    });

    it('carries every UTXO across, value for value', async () => {
      const utxos = [fixtureUtxo(owner, 100n, 0), fixtureUtxo(owner, 250n, 1), fixtureUtxo(owner, 7n, 2)];
      const previous = previousWallet({ available: utxos, appliedId: 4n, protocolVersion: 7n });

      const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));

      expect(HashMap.size(wallet.state.availableUtxos)).toBe(3);
      expect(
        [...HashMap.values(wallet.state.availableUtxos)].map((u) => u.utxo.value).sort((a, b) => Number(a - b)),
      ).toEqual([7n, 100n, 250n]);
    });

    it('releases previously booked UTXOs into the available set', async () => {
      const booked = fixtureUtxo(owner, 55n, 9);
      const previous = previousWallet({
        available: [fixtureUtxo(owner, 100n, 0)],
        pending: [booked],
        appliedId: 4n,
        protocolVersion: 7n,
      });

      const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));

      // A booking exists to stop a UTXO being spent twice while the transaction that reserved it might still land. The
      // transaction codec moved at this boundary, so a transaction of the previous ledger version can never be included
      // in a ledger-v10 block: the booking's reason expires at the boundary itself, and the UTXO crosses as available.
      expect(HashMap.size(wallet.state.availableUtxos)).toBe(2);
      expect(HashMap.size(wallet.state.pendingUtxos)).toBe(0);

      // Released, not merely counted: the freed UTXO is the one that was booked, field for field.
      const released = [...HashMap.values(wallet.state.availableUtxos)].filter(
        (held) => held.utxo.outputNo === booked.utxo.outputNo,
      );

      expect(released).toHaveLength(1);
      expect(released[0].utxo.value).toBe(booked.utxo.value);
      expect(released[0].utxo.owner).toBe(booked.utxo.owner);
      expect(released[0].utxo.type).toBe(booked.utxo.type);
      expect(released[0].utxo.intentHash).toBe(booked.utxo.intentHash);
      expect(released[0].utxo.outputNo).toBe(booked.utxo.outputNo);
      expect(released[0].meta.ctime.getTime()).toBe(booked.meta.ctime.getTime());
      expect(released[0].meta.registeredForDustGeneration).toBe(booked.meta.registeredForDustGeneration);
    });

    it('preserves each UTXO field, not merely the count', async () => {
      const utxo = fixtureUtxo(owner, 100n, 3);
      const previous = previousWallet({ available: [utxo], appliedId: 4n, protocolVersion: 7n });

      const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));
      const carried = [...HashMap.values(wallet.state.availableUtxos)][0];

      expect(carried.utxo.value).toBe(utxo.utxo.value);
      expect(carried.utxo.owner).toBe(utxo.utxo.owner);
      expect(carried.utxo.type).toBe(utxo.utxo.type);
      expect(carried.utxo.intentHash).toBe(utxo.utxo.intentHash);
      expect(carried.utxo.outputNo).toBe(utxo.utxo.outputNo);
      expect(carried.meta.ctime.getTime()).toBe(utxo.meta.ctime.getTime());
      expect(carried.meta.registeredForDustGeneration).toBe(utxo.meta.registeredForDustGeneration);
    });

    it('carries every UTXO as generating no dust, whatever the previous version reported', async () => {
      // The fork wipes the ledger's dust generation state outright. Its chain-side replay restores generation for
      // cNIGHT-backed Night only, so a wallet holding native NIGHT arrives on the other side generating nothing —
      // and the indexer, which reports this flag as a creation-time value it never revises, has no ledger-v10 event
      // with which to say so. Carrying the previous version's `true` would be carrying a statement about a ledger
      // that no longer exists. The node's own fork test says the same in the other direction: "the fork wipes dust
      // state ... the registration funds itself from the retroactive DUST" (`util/toolkit/tests/hardfork_e2e.rs`,
      // step 5c) — retroactive dust only accrues to Night the ledger considers generationless.
      //
      // Known limitation: cNIGHT-backed Night *is* restored chain-side and reads `false` here until its next
      // sync-time update says otherwise. Nothing breaks for it — the dust wallet decides fee funding from the dust
      // coins it actually holds, not from this flag, which is display metadata.
      const utxo = { ...fixtureUtxo(owner, 100n, 4) };
      const registered = { utxo: utxo.utxo, meta: { ...utxo.meta, registeredForDustGeneration: true } };
      const previous = previousWallet({ available: [registered], appliedId: 4n, protocolVersion: 7n });

      const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));
      const carried = [...HashMap.values(wallet.state.availableUtxos)][0];

      expect(carried.meta.registeredForDustGeneration).toBe(false);
      // Everything else about the UTXO is untouched — this is one field, not a re-reading of the UTXO.
      expect(carried.utxo.value).toBe(registered.utxo.value);
      expect(carried.utxo.intentHash).toBe(registered.utxo.intentHash);
      expect(carried.utxo.outputNo).toBe(registered.utxo.outputNo);
      expect(carried.meta.ctime.getTime()).toBe(registered.meta.ctime.getTime());
    });

    it.each([
      ['schnorr', owner],
      ['ecdsa', ecdsaOwner],
    ] as const)(
      'should carry a %s verifying key across as it is, because ledger-v9 already names the scheme ledger-v10 needs',
      async (_scheme, previousOwner) => {
        const previous = previousWallet({ available: [], appliedId: 4n, protocolVersion: 7n, owner: previousOwner });

        const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));

        expect(wallet.publicKey.publicKey).toEqual(previousOwner.publicKey);
        expect(wallet.publicKey.addressHex).toBe(previousOwner.addressHex);
        expect(wallet.publicKey.address).toBe(previousOwner.address);
      },
    );

    it('leaves the sync cursor exactly where the previous variant left it', async () => {
      const previous = previousWallet({ available: [], appliedId: 4n, protocolVersion: 7n });

      const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));

      // Parked, not rewound and not advanced: the boundary transaction was observed but never applied, so the new
      // variant has to re-fetch it from this very cursor.
      expect(wallet.progress.appliedId).toBe(4n);
    });

    it('carries the network and the version that triggered the hand-over', async () => {
      const previous = previousWallet({ available: [], appliedId: 4n, protocolVersion: 7n });

      const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));

      expect(wallet.networkId).toBe(NetworkId.NetworkId.Undeployed);
      expect(wallet.protocolVersion).toBe(7n);
    });

    describe('the liveness verdict', () => {
      // The wallet polls one indexer and one node whichever variant is running, so a verdict is about the chain, not
      // about the ledger version. A failed poll keeps `Behind` and `WrongNetwork` precisely so that a node outage
      // cannot release a caller waiting on an indexer already proven stale; the hand-over must not become the one
      // failed poll that does. Anything else restarts at `Unknown`, so the new variant never inherits a verdict
      // that lets completion through without a check of its own.
      const withVerdict = (indexerLiveness: IndexerLiveness.IndexerLiveness): PreviousLedgerWallet => {
        const base = previousWallet({ available: [], appliedId: 4n, protocolVersion: 7n });
        return { ...base, progress: { ...base.progress, indexerLiveness } };
      };

      it('should carry a Behind verdict across, so a node outage at the hand-over cannot release a caller waiting on a stale indexer', async () => {
        const behind = IndexerLiveness.Behind({ indexerHeight: 10n, finalizedHeight: 40n, lag: 30n });

        const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(withVerdict(behind)));

        expect(wallet.progress.indexerLiveness).toEqual(behind);
      });

      it('should carry a WrongNetwork verdict across, because the indexer the new variant polls is the same one that was on the wrong chain', async () => {
        const wrongNetwork = IndexerLiveness.WrongNetwork({
          height: 0n,
          indexerBlockHash: Option.some('aa'.repeat(32)),
          nodeBlockHash: Option.some(`0x${'bb'.repeat(32)}`),
        });

        const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(withVerdict(wrongNetwork)));

        expect(wallet.progress.indexerLiveness).toEqual(wrongNetwork);
      });

      it('should start an InSync verdict again at Unknown, so the new variant vouches for the feed only once it has checked it', async () => {
        const inSync = IndexerLiveness.InSync({ indexerHeight: 40n, finalizedHeight: 40n });

        const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(withVerdict(inSync)));

        expect(wallet.progress.indexerLiveness).toEqual(IndexerLiveness.Unknown());
      });
    });

    describe('snapshot fields the previous wallet did not know', () => {
      // A field written by a later release than the one the previous wallet was restored with: neither variant declares
      // it, so the wallet is the only place it survives between the restore and the next save.
      const unknownFields = { fieldFromALaterRelease: { kept: ['exactly', 'as', 'written'], count: 3 } };

      it('should carry them across, so the first save after the crossing still writes them', async () => {
        const previous = { ...previousWallet({ available: [], appliedId: 4n, protocolVersion: 7n }), unknownFields };

        const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));

        expect(wallet.unknownFields).toEqual(unknownFields);
        expect(JSON.parse(makeDefaultV3SerializationCapability().serialize(wallet))).toMatchObject(unknownFields);
      });

      it('should not invent any for a wallet that carried none', async () => {
        const previous = previousWallet({ available: [], appliedId: 4n, protocolVersion: 7n });

        const wallet = await Effect.runPromise(makeCrossLedgerMigration().migrate(previous));

        expect('unknownFields' in wallet).toBe(false);
      });
    });
  });
});
