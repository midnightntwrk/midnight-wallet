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
 * How this variant builds its first state from whatever preceded it.
 *
 * @remarks
 *   The three strategies differ in exactly one thing — how much of the previous wallet is allowed to survive — so that is
 *   what these pin down: everything (same ledger version), nothing (no previous wallet at all), and, across the v10
 *   fork, everything the chain itself carries across. The fork's state translation keeps dust state in place, so the
 *   wallet's local state crosses with it, as bytes ledger-v10 reads under the codec ledger-v9 wrote them with.
 */

import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import * as ledger from '@midnightntwrk/ledger-v10';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { InMemoryTransactionHistoryStorage, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Cause, Effect, Exit, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { CoreWallet, PublicKey } from '../CoreWallet.js';
import {
  type PreviousLedgerWallet,
  makeCarryOverMigration,
  makeCrossLedgerMigration,
  makeEmptyWalletMigration,
} from '../Migration.js';
import { makeDefaultV3SerializationCapability } from '../Serialization.js';
import { historyOwedBy, historyChangeTrait } from '../HistoryDrain.js';
import { DustTransactionHistoryEntrySchema } from '../TransactionHistory.js';
import { type DefaultV3Configuration, V3Builder } from '../V3Builder.js';
import { CoreWallet as V2CoreWallet } from '../../v2/CoreWallet.js';
import { fixtureSecretKey as v10SecretKey } from './dustEvents.js';
import {
  DUST_EVENT_COUNT,
  buildDustChain as buildV9Chain,
  eventAt as v9EventAt,
  fixtureSecretKey as v9SecretKey,
  freshWallet as freshV2Wallet,
} from '../../v2/test/dustEvents.js';

const networkId = NetworkId.NetworkId.Undeployed;
const seed = Buffer.alloc(32, 7);
const secretKey = (): ledger.DustSecretKey => ledger.DustSecretKey.fromSeed(seed);
const dustParameters = (): ledger.DustParameters => ledger.LedgerParameters.initialParameters().dust;

/** The version that triggered the hand-over: the first one the previous variant saw outside its own range. */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);

/**
 * A wallet of the previous ledger version, holding no dust.
 *
 * @remarks
 *   Its cursor is non-zero so that what crosses has to be seen crossing. The local state is a real ledger-v9 one, because
 *   that is what crosses as bytes; {@link v9WalletHoldingDust} is the one that holds dust.
 */
const previousWallet = (): PreviousLedgerWallet => ({
  state: new ledgerV9.DustLocalState(ledgerV9.LedgerParameters.initialParameters().dust),
  publicKey: { publicKey: PublicKey.fromSecretKey(secretKey()).publicKey },
  networkId,
  protocolVersion: forkVersion,
  progress: {
    appliedIndex: 4321n,
    highestRelevantWalletIndex: 4400n,
    highestIndex: 4400n,
    highestRelevantIndex: 4400n,
    isConnected: true,
  },
  syncKind: 'events',
  pendingDust: [],
});

/** A V2 wallet that has applied a real ledger-v9 dust chain, and so holds dust in trees of ledger-v9's making. */
const v9WalletHoldingDust = async () => {
  const chain = await buildV9Chain();
  const events = Array.from({ length: DUST_EVENT_COUNT }, (_, index) => v9EventAt(chain.eventBytes, index));
  const [wallet] = V2CoreWallet.applyEventsWithChanges(freshV2Wallet(), v9SecretKey(), events, chain.syncTime);
  return { wallet, syncTime: chain.syncTime };
};

describe('the empty-wallet migration', () => {
  it('produces a wallet holding no dust on the configured network', async () => {
    const wallet = await Effect.runPromise(
      makeEmptyWalletMigration({ networkId, dustParameters: dustParameters() }).migrate(null),
    );

    expect(wallet.networkId).toBe(networkId);
    expect(wallet.state.utxos).toEqual([]);
    expect(wallet.pendingDust).toEqual([]);
    expect(wallet.progress.appliedIndex).toBe(0n);
    expect(wallet.protocolVersion).toBe(ProtocolVersion.MinSupportedVersion);
  });
});

describe('the carry-over migration', () => {
  it('hands the previous state through untouched', async () => {
    const previous = CoreWallet.initEmpty(dustParameters(), secretKey(), networkId);

    const wallet = await Effect.runPromise(makeCarryOverMigration().migrate(previous));

    expect(wallet).toBe(previous);
  });
});

describe('the cross-ledger migration', () => {
  const migration = () => makeCrossLedgerMigration();

  it('carries the dust public key, so the timeline from `forks.v10` can be decrypted into the same dust', async () => {
    const previous = previousWallet();

    const wallet = await Effect.runPromise(migration().migrate(previous));

    expect(wallet.publicKey.publicKey).toBe(PublicKey.fromSecretKey(secretKey()).publicKey);
    expect(wallet.networkId).toBe(networkId);
  });

  it('records the version that triggered the hand-over, so the new variant starts inside its own range', async () => {
    const wallet = await Effect.runPromise(migration().migrate(previousWallet()));

    expect(wallet.protocolVersion).toBe(forkVersion);
  });

  it('should carry the dust it holds into a ledger-v10 local state, because the v10 fork keeps dust state and replays nothing', async () => {
    // Nothing re-emits this dust from `forks.v10`, and ledger-v10 cannot read the ledger-v9 events it came from, so a
    // wallet that left it behind would hold none of it for good.
    const { wallet: previous, syncTime } = await v9WalletHoldingDust();
    expect(previous.state.utxos.length).toBe(DUST_EVENT_COUNT);

    const wallet = await Effect.runPromise(migration().migrate(previous));

    expect(wallet.state).toBeInstanceOf(ledger.DustLocalState);
    expect(wallet.state.utxos).toEqual(previous.state.utxos);
    expect(wallet.state.walletBalance(syncTime)).toBe(previous.state.walletBalance(syncTime));
    expect(wallet.state.commitmentTreeFirstFree).toBe(previous.state.commitmentTreeFirstFree);
    expect(wallet.state.generatingTreeFirstFree).toBe(previous.state.generatingTreeFirstFree);
    expect(wallet.state.commitmentTreeRoot()).toBe(previous.state.commitmentTreeRoot());
    expect(wallet.state.generatingTreeRoot()).toBe(previous.state.generatingTreeRoot());
  });

  it('should keep the dust parameters the carried state was built on, because the fork carries the chain’s unchanged', async () => {
    const previous = {
      ...previousWallet(),
      state: new ledgerV9.DustLocalState(new ledgerV9.DustParameters(7n, 11n, 13n)),
    };

    const wallet = await Effect.runPromise(migration().migrate(previous));

    expect(wallet.state.params.nightDustRatio).toBe(7n);
    expect(wallet.state.params.generationDecayRate).toBe(11n);
    expect(wallet.state.params.dustGracePeriodSeconds).toBe(13n);
  });

  it('should release every coin a transaction still in flight had booked, holding none pending, because a ledger-v9 transaction can never land from forks.v10', async () => {
    const { wallet: holding, syncTime } = await v9WalletHoldingDust();
    const [coin] = holding.state.utxos;
    const [, booked] = V2CoreWallet.spendCoins(holding, v9SecretKey(), [{ token: coin, value: 1n }], syncTime);
    expect(booked.pendingDust).toHaveLength(1);
    expect(booked.state.utxos.map(({ nonce }) => nonce)).not.toContain(coin.nonce);

    const migrated = await Effect.runPromise(migration().migrate(booked));

    expect(migrated.pendingDust).toEqual([]);
    expect(migrated.state.utxos.map(({ nonce }) => nonce)).toEqual(holding.state.utxos.map(({ nonce }) => nonce));
    expect(migrated.state.walletBalance(syncTime)).toBe(holding.state.walletBalance(syncTime));
  });

  it('should let the V3 variant spend a released coin at once, and not give it back a second time when its grace period ends', async () => {
    const { wallet: holding, syncTime } = await v9WalletHoldingDust();
    const [coin] = holding.state.utxos;
    const [, booked] = V2CoreWallet.spendCoins(holding, v9SecretKey(), [{ token: coin, value: 1n }], syncTime);
    const migrated = await Effect.runPromise(migration().migrate(booked));
    expect(migrated.state.utxos.map(({ nonce }) => nonce)).toContain(coin.nonce);
    const released = migrated.state.utxos.find(({ nonce }) => nonce === coin.nonce)!;

    const [, rebooked] = CoreWallet.spendCoins(migrated, v10SecretKey(), [{ token: released, value: 1n }], syncTime);
    expect(rebooked.pendingDust.map(({ coin: pending }) => pending.nonce)).toEqual([coin.nonce]);

    const lockEnd = new Date(syncTime.getTime() + Number(migrated.state.params.dustGracePeriodSeconds) * 1000);
    const [settled] = CoreWallet.applyEventsWithChanges(migrated, v10SecretKey(), [], lockEnd);
    expect(settled.state.utxos.map(({ nonce }) => nonce)).toEqual(holding.state.utxos.map(({ nonce }) => nonce));
  });

  it.each(['events', 'projections'] as const)(
    'should carry the sync kind %s, because the position it hands over is read the way that sync wrote it',
    async (syncKind) => {
      const wallet = await Effect.runPromise(migration().migrate({ ...previousWallet(), syncKind }));

      expect(wallet.syncKind).toBe(syncKind);
    },
  );

  it('should refuse a local state ledger-v10 cannot read as a ledger error, rather than throwing', async () => {
    const unreadable = { ...previousWallet(), state: { serialize: () => Uint8Array.from([1, 2, 3]) } };

    const failure = await Effect.runPromise(Effect.flip(migration().migrate(unreadable)));

    expect(failure._tag).toBe('LedgerError');
  });

  it('parks sync progress at the fork, because ledger-v10 events continue the ids it left off at', async () => {
    // The indexer numbers ledger-v10 events onwards from whatever id it had reached when the fork happened — never from
    // zero. So the migrated wallet resumes from where its predecessor stopped. Rewinding to zero would point it at a
    // stretch of the timeline ledger-v10 events do not occupy, and it would sit there waiting for events that already
    // went by under the previous ledger version.
    const previous = previousWallet();
    expect(previous.progress.appliedIndex).toBeGreaterThan(0n);

    const wallet = await Effect.runPromise(migration().migrate(previous));

    expect(wallet.progress.appliedIndex).toBe(previous.progress.appliedIndex);
    expect(wallet.progress.highestIndex).toBe(previous.progress.highestIndex);
    expect(wallet.progress.highestRelevantIndex).toBe(previous.progress.highestRelevantIndex);
    expect(wallet.progress.highestRelevantWalletIndex).toBe(previous.progress.highestRelevantWalletIndex);
    // The position crosses; being connected does not. This state has no running sync behind it yet — the restart that
    // follows the migration is what reconnects it — and claiming otherwise would report a gap that nothing is closing.
    expect(previous.progress.isConnected).toBe(true);
    expect(wallet.progress.isConnected).toBe(false);
  });

  it('carries the snapshot fields the previous wallet did not know, so the first save after the crossing still writes them', async () => {
    // A field written by a later release than the one the previous wallet was restored with: neither variant declares
    // it, so the wallet is the only place it survives between the restore and the next save.
    const unknownFields = { fieldFromALaterRelease: { kept: ['exactly', 'as', 'written'], count: 3 } };

    const wallet = await Effect.runPromise(migration().migrate({ ...previousWallet(), unknownFields }));

    expect(wallet.unknownFields).toEqual(unknownFields);
    expect(JSON.parse(makeDefaultV3SerializationCapability().serialize(wallet))).toMatchObject(unknownFields);
  });

  it('should carry what the wallet owed its history, so the variant it hands over to writes it', async () => {
    const owed = [
      {
        hash: 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204',
        protocolVersion: 6,
        dust: {
          receivedUtxos: [
            {
              initialValue: 100n,
              owner: PublicKey.fromSecretKey(secretKey()).publicKey,
              nonce: 11n,
              seq: 0,
              ctime: new Date('2026-03-01T12:00:00.000Z'),
              backingNight: 'bb'.repeat(32),
              mtIndex: 3n,
            },
          ],
          spentUtxos: [],
        },
      },
    ];

    const wallet = await Effect.runPromise(
      migration().migrate({
        ...previousWallet(),
        historyBacklog: HistoryBacklog.fromEntries(historyChangeTrait, owed),
      }),
    );

    expect(historyOwedBy(wallet)).toEqual(owed);
  });

  it('does not invent unknown fields for a wallet that carried none', async () => {
    const wallet = await Effect.runPromise(migration().migrate(previousWallet()));

    expect('unknownFields' in wallet).toBe(false);
  });
});

/**
 * The migration as a built variant runs it, against the position its sync resumes from.
 *
 * @remarks
 *   A restored snapshot is refused when this variant's sync cannot resume from the position it carries; a migrated state
 *   is the same position arriving by another door, so it is held to the same rule.
 */
describe('a migrated wallet whose position a projections sync wrote', () => {
  const configuration: DefaultV3Configuration = {
    networkId,
    costParameters: { feeBlocksMargin: 5 },
    indexerClientConnection: { indexerHttpUrl: 'http://unused:0' },
    txHistoryStorage: new InMemoryTransactionHistoryStorage(DustTransactionHistoryEntrySchema),
  };

  it('should be refused by a variant that replays dust events, because it would read a block height as an event id', async () => {
    const variant = new V3Builder()
      .withDefaults()
      .withMigration(() => makeCrossLedgerMigration())
      .build(configuration);

    const exit = await Effect.runPromiseExit(
      variant.migrateState({ ...previousWallet(), syncKind: 'projections' as const }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    const failure = Exit.isFailure(exit) ? Option.getOrThrow(Cause.failureOption(exit.cause)) : undefined;
    // Reported as the runtime reports any failed migration, carrying the same refusal a restore would have met.
    expect(failure).toHaveProperty('cause._tag', 'Wallet.SnapshotSyncMismatch');
  });
});
