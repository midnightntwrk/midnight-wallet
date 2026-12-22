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
/** The SDK's shielded wallet class, synchronized from UmbraDB. */
import { V1Builder } from '@midnightntwrk/wallet-sdk-shielded/v1';
import {
  CustomForkingShieldedWallet,
  type DefaultShieldedConfiguration,
  type ForkingShieldedWallet,
  type ForkingShieldedWalletClass,
} from '@midnightntwrk/wallet-sdk-shielded';
import { Migration, V2Builder } from '@midnightntwrk/wallet-sdk-shielded/v2';
import type { Sync as V1Sync } from '@midnightntwrk/wallet-sdk-shielded/v1';
import { Schema } from 'effect';
import type { ShieldedPortFactory } from '../../ports/types.js';
import type { SavedArea } from '../../private/types.js';
import { heldBlock, HeldBlockSchema, lastBlock } from '../block-data.js';
import { DirectoryEntrySchema, TransactionDirectory } from '../history/directory.js';
import { shieldedHistoryService } from '../history/service.js';
import { SavedShieldedHistorySchema, ShieldedHistory } from '../history/shielded-history.js';
import { makeUpdateGate, type UpdateGate } from '../save/gate.js';
import { setMethods, withPreparedWallets } from '../save/instances.js';
import type { UmbraConnection } from '../types.js';
import { type ShieldedFeed, shieldedSyncCapability, type ShieldedUpdate } from './capability.js';
import { searchOutputs } from './output-search.js';
import { PartFeed } from './part-feed.js';
import { SavedReservationsSchema, ShieldedReservations } from './reservations.js';
import { shieldedSyncService } from './service.js';
import { coverRoot } from './spend-root.js';
import { recordingTransacting } from './transacting.js';

export const SavedShieldedStateSchema = Schema.Struct({
  block: HeldBlockSchema,
  reservations: SavedReservationsSchema,
  history: SavedShieldedHistorySchema,
  directory: Schema.Array(DirectoryEntrySchema),
});
/** What the package keeps of the shielded part beside the SDK's snapshot and the port's private state. */
export type SavedShieldedState = Schema.Schema.Type<typeof SavedShieldedStateSchema>;

export interface SavedShieldedPart {
  readonly state: SavedShieldedState;
  readonly area: SavedArea;
}

type UmbraShieldedWallet = ForkingShieldedWallet<V1Sync.WalletSyncUpdate, ShieldedUpdate>;

export interface ShieldedPart {
  /** For one wallet: it is started, or restored, once. */
  readonly walletClass: ForkingShieldedWalletClass<
    V1Sync.WalletSyncUpdate,
    ShieldedUpdate,
    DefaultShieldedConfiguration
  >;
  readonly gate: UpdateGate;
  /**
   * What the part adds to the wallet's snapshot. Called while the gate is held.
   *
   * @param owed The transactions the snapshot still owes the history.
   */
  readonly save: (owed: readonly string[]) => Promise<SavedShieldedPart>;
}

/** A part was to be saved before its first pass was applied: there is nothing to resume from yet. */
export class NothingToSaveError extends Error {
  override readonly name = 'NothingToSaveError';
}

/**
 * The SDK's shielded wallet class on one connection. Below ledger 9 it is the SDK's own; from it, its state comes from
 * the passes of the port `openPort` gives, and nothing in it asks an indexer.
 *
 * @param saved The part as `save` gave it, for a wallet that is restored.
 */
export const shieldedWalletClass = (
  connection: UmbraConnection,
  configuration: DefaultShieldedConfiguration,
  openPort: ShieldedPortFactory,
  saved?: SavedShieldedPart,
): ShieldedPart => {
  const { options, platform, protocolVersion } = connection;
  const gate = makeUpdateGate();
  const directory = new TransactionDirectory(saved?.state.directory);
  const history = new ShieldedHistory(connection, directory, saved?.state);
  const reservations = new ShieldedReservations(saved?.state.reservations);
  const held = lastBlock(saved?.state.block);
  const feed: ShieldedFeed = new PartFeed({
    area: 'shielded',
    connection,
    identity: ({ coinPublicKey }) => coinPublicKey,
    history: options.history ? history : undefined,
    restored: saved?.state.block,
    accepted: (pass) => held.set(heldBlock(pass)),
    limit: () => reservations.lookedTo,
    open: async (keys) => {
      const port = await openPort(connection.port, keys, saved?.area);
      searchOutputs({
        connection,
        reservations,
        port,
        onLooked: () => feed.moved(),
        failed: (line) => feed.failed(line),
        closed: feed.closed,
      });
      return port;
    },
  });
  const cover = coverRoot({ connection, held: held.get, passAbove: (height) => feed.passAbove(height) });

  const walletClass = CustomForkingShieldedWallet(
    { ...configuration, chainVersionProbe: () => Promise.resolve(protocolVersion) },
    { builder: new V1Builder().withDefaults(), configuration },
    {
      builder: new V2Builder()
        .withDefaults()
        .withSync(
          () => shieldedSyncService({ feed, gate, reservations }),
          () => shieldedSyncCapability({ feed, reservations, protocolVersion }),
        )
        .withTransacting(recordingTransacting(reservations, platform.now))
        .withTransactionHistory((given: DefaultShieldedConfiguration) => shieldedHistoryService(given, directory))
        .withStartAuxDefaults()
        .withMigration(() => Migration.makeCrossLedgerMigration()),
      configuration,
    },
  );

  return {
    walletClass: withPreparedWallets(walletClass, (wallet: UmbraShieldedWallet) => {
      const balance = wallet.balanceTransaction.bind(wallet);
      const transfer = wallet.transferTransaction.bind(wallet);
      const swap = wallet.initSwap.bind(wallet);
      setMethods(wallet, {
        balanceTransaction: (transaction, ttl) => cover(ttl).then(() => balance(transaction, ttl)),
        transferTransaction: (outputs, ttl) => cover(ttl).then(() => transfer(outputs, ttl)),
        initSwap: (inputs, outputs, ttl) => cover(ttl).then(() => swap(inputs, outputs, ttl)),
      });
    }),
    gate,
    save: async (owed) => {
      const block = held.get();
      const area = block === undefined ? undefined : await (feed.port?.save() ?? saved?.area);
      if (block === undefined || area === undefined) {
        throw new NothingToSaveError('the shielded part has not taken its first pass yet');
      }
      return {
        state: {
          block,
          reservations: reservations.save(),
          history: history.save(),
          directory: directory.entriesOf(owed),
        },
        area,
      };
    },
  };
};
