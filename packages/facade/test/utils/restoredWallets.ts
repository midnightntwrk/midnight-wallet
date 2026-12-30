/*
 * This file is part of MIDNIGHT-WALLET-SDK.
 * Copyright (C) Midnight Foundation
 * SPDX-License-Identifier: Apache-2.0
 * Licensed under the Apache License, Version 2.0 (the "License");
 * You may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 * http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * A facade over the shipped forking wallets, restored from snapshots on a simulated chain in any ledger version's
 * epoch.
 *
 * @remarks
 *   A snapshot carries no key material, so a restored wallet holds none until it is started, and the variant it resumes
 *   on decides which ledger version's keys it needs. Each wallet's variants sync from a simulated chain of their own
 *   ledger version; the one whose epoch the chain's version is in is the one read.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, NoOpTransactionHistoryStorage, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { V10, V8, V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { CustomForkingDustWallet } from '@midnightntwrk/wallet-sdk-dust-wallet';
import * as DustV1 from '@midnightntwrk/wallet-sdk-dust-wallet/v1';
import * as DustV2 from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import * as DustV3 from '@midnightntwrk/wallet-sdk-dust-wallet/v3';
import { type WalletSeeds } from '@midnightntwrk/wallet-sdk-hd';
import { CustomForkingShieldedWallet } from '@midnightntwrk/wallet-sdk-shielded';
import * as ShieldedV1 from '@midnightntwrk/wallet-sdk-shielded/v1';
import * as ShieldedV2 from '@midnightntwrk/wallet-sdk-shielded/v2';
import * as ShieldedV3 from '@midnightntwrk/wallet-sdk-shielded/v3';
import { CustomForkingUnshieldedWallet, createKeystore, PublicKey } from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import * as UnshieldedV1 from '@midnightntwrk/wallet-sdk-unshielded-wallet/v1';
import * as UnshieldedV2 from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import * as UnshieldedV3 from '@midnightntwrk/wallet-sdk-unshielded-wallet/v3';
import { Effect, type Scope } from 'effect';
import * as rx from 'rxjs';
import { type FacadeState, type FacadeStartMaterial, type WalletEntry, WalletFacade } from '../../src/index.js';
import { DrivenLifecycle } from './drivenLifecycle.js';
import { createV8MockProvingService } from './helpers.js';

const NETWORK_ID = NetworkId.NetworkId.Undeployed;

/** Every wallet here syncs from a simulator; the indexer the default configuration names is never contacted. */
const UNUSED_INDEXER = { indexerHttpUrl: 'http://unused:0' };

const v8DustParameters = ledgerV8.LedgerParameters.initialParameters().dust;
const v9DustParameters = ledgerV9.LedgerParameters.initialParameters().dust;
const v10DustParameters = ledgerV10.LedgerParameters.initialParameters().dust;

/** The boundaries every facade built here is configured with. */
export const restoredWalletsSchedule: ProtocolVersion.ForkSchedule = {
  v9: ProtocolVersion.V9NativeForkVersion,
  v10: ProtocolVersion.V10NativeForkVersion,
};

export type RestoredWalletsOptions = Readonly<{
  seeds: WalletSeeds;
  /** The version the chain runs at; its epoch picks the variant every wallet is on, and the chain it reads. */
  chainVersion: ProtocolVersion.ProtocolVersion;
  lifecycle?: DrivenLifecycle;
}>;

/**
 * A facade whose shielded and dust wallets were restored from snapshots written by the variant that owns
 * `chainVersion`, and so hold no key material until the facade starts them.
 *
 * @param options The seeds the snapshots are written from, the version the chain is at, and the lifecycle service.
 * @returns The facade, stopped when the scope closes.
 */
export const facadeOverRestoredWallets = ({
  seeds,
  chainVersion,
  lifecycle = new DrivenLifecycle(),
}: RestoredWalletsOptions): Effect.Effect<WalletFacade, never, Scope.Scope> =>
  Effect.gen(function* () {
    const inV8Epoch = chainVersion < restoredWalletsSchedule.v9;
    const fromV10 = chainVersion >= restoredWalletsSchedule.v10;
    // Only the chain whose epoch `chainVersion` is in is read; the others only have to exist.
    const v8Chain = yield* V8.Simulator.init({
      networkId: NETWORK_ID,
      protocolVersion: inV8Epoch ? chainVersion : ProtocolVersion.MinSupportedVersion,
    });
    const v9Chain = yield* V9.Simulator.init({
      networkId: NETWORK_ID,
      protocolVersion: !inV8Epoch && !fromV10 ? chainVersion : restoredWalletsSchedule.v9,
    });
    const v10Chain = yield* V10.Simulator.init({
      networkId: NETWORK_ID,
      protocolVersion: fromV10 ? chainVersion : restoredWalletsSchedule.v10,
    });
    // The wallets ask the chain where it is, so a fresh one starts on the variant that owns `chainVersion`.
    const forkingConfiguration = {
      networkId: NETWORK_ID,
      forks: restoredWalletsSchedule,
      chainVersionProbe: () => Promise.resolve(chainVersion),
    };

    const ShieldedWallet = CustomForkingShieldedWallet(forkingConfiguration, {
      v1: {
        builder: new ShieldedV1.V1Builder()
          .withDefaultTransactionType()
          .withSync(ShieldedV1.Sync.makeSimulatorSyncService, ShieldedV1.Sync.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withCoinsAndBalancesDefaults()
          .withTransactionHistory(ShieldedV1.TransactionHistory.makeSimulatorTransactionHistoryService)
          .withKeysDefaults()
          .withStartAuxDefaults()
          .withCoinSelectionDefaults(),
        configuration: {
          networkId: NETWORK_ID,
          simulator: v8Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
          indexerClientConnection: UNUSED_INDEXER,
        },
      },
      v2: {
        builder: new ShieldedV2.V2Builder()
          .withDefaultTransactionType()
          .withSync(ShieldedV2.Sync.makeSimulatorSyncService, ShieldedV2.Sync.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withCoinsAndBalancesDefaults()
          .withTransactionHistory(ShieldedV2.TransactionHistory.makeSimulatorTransactionHistoryService)
          .withKeysDefaults()
          .withStartAuxDefaults()
          .withCoinSelectionDefaults()
          .withMigration(() => ShieldedV2.Migration.makeCrossLedgerMigration()),
        configuration: {
          networkId: NETWORK_ID,
          simulator: v9Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
          indexerClientConnection: UNUSED_INDEXER,
        },
      },
      v3: {
        builder: new ShieldedV3.V3Builder()
          .withDefaultTransactionType()
          .withSync(ShieldedV3.Sync.makeSimulatorSyncService, ShieldedV3.Sync.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withCoinsAndBalancesDefaults()
          .withTransactionHistory(ShieldedV3.TransactionHistory.makeSimulatorTransactionHistoryService)
          .withKeysDefaults()
          .withStartAuxDefaults()
          .withCoinSelectionDefaults()
          .withMigration(() => ShieldedV3.Migration.makeCrossLedgerMigration()),
        configuration: {
          networkId: NETWORK_ID,
          simulator: v10Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
          indexerClientConnection: UNUSED_INDEXER,
        },
      },
    });

    const DustWallet = CustomForkingDustWallet(forkingConfiguration, {
      v1: {
        builder: new DustV1.V1Builder()
          .withDefaultTransactionType()
          .withSync(DustV1.SyncService.makeSimulatorSyncService, DustV1.SyncService.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withCoinsAndBalancesDefaults()
          .withTransactionHistory(DustV1.TransactionHistory.makeSimulatorTransactionHistoryService)
          .withKeysDefaults()
          .withStartAuxDefaults()
          .withCoinSelectionDefaults(),
        configuration: {
          networkId: NETWORK_ID,
          costParameters: { feeBlocksMargin: 0 },
          dustParameters: v8DustParameters,
          simulator: v8Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
          indexerClientConnection: UNUSED_INDEXER,
        },
      },
      v2: {
        builder: new DustV2.V2Builder()
          .withDefaultTransactionType()
          .withSync(DustV2.SyncService.makeSimulatorSyncService, DustV2.SyncService.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withCoinsAndBalancesDefaults()
          .withTransactionHistory(DustV2.TransactionHistory.makeSimulatorTransactionHistoryService)
          .withKeysDefaults()
          .withStartAuxDefaults()
          .withCoinSelectionDefaults()
          .withMigration(() => DustV2.Migration.makeCrossLedgerMigration({ dustParameters: v9DustParameters })),
        configuration: {
          networkId: NETWORK_ID,
          costParameters: { feeBlocksMargin: 0 },
          dustParameters: v9DustParameters,
          simulator: v9Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
          indexerClientConnection: UNUSED_INDEXER,
        },
      },
      v3: {
        builder: new DustV3.V3Builder()
          .withDefaultTransactionType()
          .withSync(DustV3.SyncService.makeSimulatorSyncService, DustV3.SyncService.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withCoinsAndBalancesDefaults()
          .withTransactionHistory(DustV3.TransactionHistory.makeSimulatorTransactionHistoryService)
          .withKeysDefaults()
          .withStartAuxDefaults()
          .withCoinSelectionDefaults()
          .withMigration(() => DustV3.Migration.makeCrossLedgerMigration()),
        configuration: {
          networkId: NETWORK_ID,
          costParameters: { feeBlocksMargin: 0 },
          dustParameters: v10DustParameters,
          simulator: v10Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
          indexerClientConnection: UNUSED_INDEXER,
        },
      },
    });

    const UnshieldedWallet = CustomForkingUnshieldedWallet(forkingConfiguration, {
      v1: {
        builder: new UnshieldedV1.V1Builder()
          .withSync(UnshieldedV1.Sync.makeSimulatorSyncService, UnshieldedV1.Sync.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withSigningDefaults()
          .withCoinsAndBalancesDefaults()
          .withKeysDefaults()
          .withCoinSelectionDefaults()
          .withTransactionHistoryDefaults()
          .withMigration(() => UnshieldedV1.Migration.makeEmptyWalletMigration({ networkId: NETWORK_ID })),
        configuration: {
          networkId: NETWORK_ID,
          simulator: v8Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
        },
      },
      v2: {
        builder: new UnshieldedV2.V2Builder()
          .withSync(UnshieldedV2.Sync.makeSimulatorSyncService, UnshieldedV2.Sync.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withSigningDefaults()
          .withCoinsAndBalancesDefaults()
          .withKeysDefaults()
          .withCoinSelectionDefaults()
          .withTransactionHistoryDefaults()
          .withMigration(() => UnshieldedV2.Migration.makeCrossLedgerMigration()),
        configuration: {
          networkId: NETWORK_ID,
          simulator: v9Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
        },
      },
      v3: {
        builder: new UnshieldedV3.V3Builder()
          .withSync(UnshieldedV3.Sync.makeSimulatorSyncService, UnshieldedV3.Sync.makeSimulatorSyncCapability)
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withSigningDefaults()
          .withCoinsAndBalancesDefaults()
          .withKeysDefaults()
          .withCoinSelectionDefaults()
          .withTransactionHistoryDefaults()
          .withMigration(() => UnshieldedV3.Migration.makeCrossLedgerMigration()),
        configuration: {
          networkId: NETWORK_ID,
          simulator: v10Chain,
          txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
        },
      },
    });

    // Each snapshot is written by a wallet of the same composition, on the variant that owns the chain's version;
    // restoring it is what leaves the wallet keyless.
    const shieldedSnapshot = yield* Effect.promise(async () => {
      const writer = await ShieldedWallet.startWithSeed(seeds.shielded);
      const snapshot = await writer.serializeState();
      await writer.stop();
      return snapshot;
    });
    const dustSnapshot = yield* Effect.promise(async () => {
      const writer = await DustWallet.startWithSeed(seeds.dust, v9DustParameters);
      const snapshot = await writer.serializeState();
      await writer.stop();
      return snapshot;
    });
    const shielded = ShieldedWallet.restore(shieldedSnapshot);
    const dust = DustWallet.restore(dustSnapshot);

    const keystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, NETWORK_ID);
    const unshielded = yield* Effect.promise(() =>
      UnshieldedWallet.startWithPublicKey(PublicKey.fromKeyStore(keystore)),
    );

    return yield* Effect.acquireRelease(
      Effect.promise(() =>
        WalletFacade.init({
          configuration: {
            networkId: NETWORK_ID,
            forks: restoredWalletsSchedule,
            // Unused: every wallet here syncs from a simulator, and nothing is proved or submitted.
            relayURL: new URL('http://unused:0'),
            indexerClientConnection: UNUSED_INDEXER,
            provingServerUrl: new URL('http://unused:0'),
            costParameters: { feeBlocksMargin: 0 },
            txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
          },
          shielded: () => shielded,
          unshielded: () => unshielded,
          dust: () => dust,
          provingService: () => createV8MockProvingService(),
          transactionLifecycleService: () => lifecycle,
        }),
      ),
      (facade) => Effect.promise(() => facade.stop()),
    );
  });

/**
 * What a facade call rejected with, exactly as a caller catches it, or `undefined` if it resolved.
 *
 * @param call The call to settle.
 * @returns The rejection, or `undefined`.
 */
export const rejectionOf = (call: Promise<unknown>): Effect.Effect<unknown> =>
  Effect.promise(() =>
    call.then(
      () => undefined,
      (rejection: unknown) => rejection,
    ),
  );

/**
 * Starts the facade from `material`, and waits until all three wallets have caught up with the chain.
 *
 * @param facade The facade to start.
 * @param material The seeds or key objects to start it from.
 * @returns The first state in which every wallet is synced.
 */
export const startAndSync = (facade: WalletFacade, material: FacadeStartMaterial): Effect.Effect<FacadeState> =>
  Effect.gen(function* () {
    yield* Effect.promise(() => facade.start(material));
    return yield* Effect.promise(() => rx.firstValueFrom(facade.state().pipe(rx.filter((state) => state.isSynced))));
  });
