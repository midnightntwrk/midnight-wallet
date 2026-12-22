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
import {
  CustomForkingUnshieldedWallet,
  type DefaultUnshieldedConfiguration,
  type ForkingUnshieldedWalletClass,
} from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import { type Sync as V1Sync, V1Builder } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v1';
import { Migration, Sync, V2Builder } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { behindGate, makeUpdateGate, type UpdateGate } from '../save/gate.js';
import type { UmbraConnection } from '../types.js';
import { makeUnshieldedHistory } from './history.js';
import type { SyncUpdate } from './movements.js';
import { makeUnshieldedSync } from './sync.js';

type V1SyncUpdate = Parameters<ReturnType<typeof V1Sync.makeDefaultSyncCapability>['applyUpdate']>[1];

/** The unshielded part of one wallet. */
export interface UnshieldedPart {
  /** Starts or restores the wallet. */
  readonly walletClass: ForkingUnshieldedWalletClass<V1SyncUpdate, SyncUpdate>;
  /** Holds the part's updates back while a save reads the wallet. */
  readonly gate: UpdateGate;
}

/**
 * The SDK's unshielded wallet with its changes read from UmbraDB.
 *
 * Only its V2 variant is: UmbraDB's private-sync files start with ledger 9, and `connect` refuses a chain before it.
 * The V1 variant is the SDK's, and a wallet of a chain on ledger 9 does not run it.
 *
 * @param connection The open connection, of this one wallet.
 * @param configuration The SDK's configuration of an unshielded wallet. Its indexer is not used.
 * @param isRestored Whether the class restores a saved wallet. What it reads then counts as new to the wallet: the
 *   transaction of each change is looked up, and gets a history entry.
 * @returns The class to start or restore the wallet with, and the gate of its updates.
 */
export const unshieldedWalletClass = (
  connection: UmbraConnection,
  configuration: DefaultUnshieldedConfiguration,
  isRestored = false,
): UnshieldedPart => {
  const gate = makeUpdateGate();
  const gatedSync = (): ReturnType<typeof makeUnshieldedSync> => {
    const sync = makeUnshieldedSync(connection, isRestored);
    return { ...sync, updates: (state) => behindGate(gate)(sync.updates(state)) };
  };
  return {
    gate,
    walletClass: CustomForkingUnshieldedWallet(
      { ...configuration, chainVersionProbe: () => Promise.resolve(connection.protocolVersion) },
      { builder: new V1Builder().withDefaults(), configuration },
      {
        builder: new V2Builder()
          .withDefaults()
          .withSync(gatedSync, Sync.makeDefaultSyncCapability)
          .withTransactionHistory(() => makeUnshieldedHistory(connection.options.history, configuration))
          .withMigration(() => Migration.makeCrossLedgerMigration()),
        configuration,
      },
    ),
  };
};
