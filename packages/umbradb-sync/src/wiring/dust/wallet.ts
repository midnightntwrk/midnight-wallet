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
/** The SDK's Dust wallet class, synchronized from UmbraDB, with its spends dated at the pass its state holds. */
import {
  CustomForkingDustWallet,
  type DefaultDustConfiguration,
  dustVariantConfigurations,
  type ForkingDustWallet,
  type ForkingDustWalletClass,
} from '@midnightntwrk/wallet-sdk-dust-wallet';
import { type SyncService as V1Sync, V1Builder } from '@midnightntwrk/wallet-sdk-dust-wallet/v1';
import { V2Builder } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { Schema } from 'effect';
import type { DustPortFactory } from '../../ports/types.js';
import type { DustPass, SavedArea } from '../../private/types.js';
import { messageOf } from '../../umbradb/redact.js';
import {
  type BlockDataSource,
  blockDataSource,
  heldDustBlock,
  type HeldDustBlock,
  HeldDustBlockSchema,
  lastBlock,
} from '../block-data.js';
import { BuiltSpends, BuiltSpendSchema } from '../history/built-spends.js';
import { DirectoryEntrySchema, TransactionDirectory } from '../history/directory.js';
import { DustHistory, SavedDustHistorySchema } from '../history/dust-history.js';
import { dustHistoryService } from '../history/service.js';
import { makeUpdateGate, type UpdateGate } from '../save/gate.js';
import { setMethods, withPreparedWallets } from '../save/instances.js';
import { PartFeed } from '../shielded/part-feed.js';
import { PassFailedError } from '../shielded/pass-waiters.js';
import { NothingToSaveError } from '../shielded/wallet.js';
import type { UmbraConnection } from '../types.js';
import { type DustFeed, dustSyncCapability, type DustUpdate } from './capability.js';
import { spendDating } from './dating.js';
import { dustSyncService } from './service.js';
import { recordingTransacting } from './transacting.js';

export const SavedDustStateSchema = Schema.Struct({
  block: HeldDustBlockSchema,
  built: Schema.Array(BuiltSpendSchema),
  history: SavedDustHistorySchema,
  directory: Schema.Array(DirectoryEntrySchema),
});
/** What the package keeps of the Dust part beside the SDK's snapshot and the port's private state. */
export type SavedDustState = Schema.Schema.Type<typeof SavedDustStateSchema>;

export interface SavedDustPart {
  readonly state: SavedDustState;
  readonly area: SavedArea;
}

type UmbraDustWallet = ForkingDustWallet<V1Sync.WalletSyncUpdate, DustUpdate>;

export interface DustPart {
  /** For one wallet: it is started, or restored, once. */
  readonly walletClass: ForkingDustWalletClass<V1Sync.WalletSyncUpdate, DustUpdate, DefaultDustConfiguration>;
  readonly gate: UpdateGate;
  /** `newest` is also the facade's `fetchBlockData`. */
  readonly blockData: BlockDataSource;
  /** As `ShieldedPart.save`. */
  readonly save: (owed: readonly string[]) => Promise<SavedDustPart>;
}

/** A transaction whose caller names no TTL is valid for an hour, as in the SDK. */
const DEFAULT_TTL_MS = 3_600_000;

/**
 * The SDK's Dust wallet class on one connection. Below ledger 9 it is the SDK's own; from it, its state comes from the
 * passes of the port `openPort` gives, and nothing in it asks an indexer.
 *
 * @param saved The part as `save` gave it, for a wallet that is restored.
 */
export const dustWalletClass = (
  connection: UmbraConnection,
  configuration: DefaultDustConfiguration,
  openPort: DustPortFactory,
  saved?: SavedDustPart,
): DustPart => {
  const { client, options, protocolVersion } = connection;
  const gate = makeUpdateGate();
  const directory = new TransactionDirectory(saved?.state.directory);
  const built = new BuiltSpends(saved?.state.built);
  const owner = { publicKey: 0n };
  const history = new DustHistory(connection, directory, built, () => owner.publicKey, saved?.state);
  const held = lastBlock(saved?.state.block);
  const blockData = blockDataSource({ client }, held.get);
  const feed: DustFeed = new PartFeed({
    area: 'dust',
    connection,
    identity: ({ publicKey }) => publicKey.toString(),
    history: options.history ? history : undefined,
    restored: saved?.state.block,
    accepted: (pass) => keepBlock(blockData, held, pass, (line) => feed.failed(line)),
    open: (key) => {
      owner.publicKey = key.publicKey;
      return openPort(connection.port, key, saved?.area);
    },
  });

  const { v1, v2, migration } = dustVariantConfigurations(configuration);
  const walletClass = CustomForkingDustWallet(
    { ...configuration, chainVersionProbe: () => Promise.resolve(protocolVersion) },
    { builder: new V1Builder().withDefaults(), configuration: v1 },
    {
      builder: new V2Builder()
        .withDefaults()
        .withSync(
          () => dustSyncService({ feed, gate, blockData }),
          () => dustSyncCapability({ feed, protocolVersion }),
        )
        .withTransacting(recordingTransacting(built))
        .withTransactionHistory((given: typeof v2) => dustHistoryService(given, directory))
        .withStartAuxDefaults()
        .withMigration(migration),
      configuration: v2,
    },
  );

  return {
    walletClass: withPreparedWallets(walletClass, (wallet: UmbraDustWallet) =>
      dateSpends(wallet, connection, feed, (passAbove) =>
        spendDating({ connection, gate, blockData, held: held.get, passAbove }),
      ),
    ),
    gate,
    blockData,
    save: async (owed) => {
      const block = held.get();
      const area = block === undefined ? undefined : await (feed.port?.save() ?? saved?.area);
      if (block === undefined || area === undefined) {
        throw new NothingToSaveError('the Dust part has not taken its first pass yet');
      }
      return {
        state: { block, built: built.save(), history: history.save(), directory: directory.entriesOf(owed) },
        area,
      };
    },
  };
};

/** Keeps the pass's block, and the shielded tree's size at it while UmbraDB serves that height. */
const keepBlock = (
  blockData: BlockDataSource,
  held: ReturnType<typeof lastBlock<HeldDustBlock>>,
  pass: DustPass,
  failed: (line: string) => void,
): void => {
  const block = heldDustBlock(pass);
  held.set(block);
  void blockData.zswapSizeAt(block.height).then(
    (zswapSize) => {
      if (held.get() === block) held.set({ ...block, zswapSize });
    },
    (error: unknown) => failed(`the shielded tree's size was not kept: ${messageOf(error)}`),
  );
};

/** What brings a pass to the wallet: the SDK's background sync, or the caller's own `stepSync` with these keys. */
type Driver = 'background' | { readonly keys: Parameters<UmbraDustWallet['stepSync']>[0] } | undefined;

const dateSpends = (
  wallet: UmbraDustWallet,
  connection: UmbraConnection,
  feed: DustFeed,
  makeDating: (passAbove: (height: number) => Promise<void>) => ReturnType<typeof spendDating>,
): void => {
  const start = wallet.start.bind(wallet);
  const step = wallet.stepSync.bind(wallet);
  const estimate = wallet.estimateFee.bind(wallet);
  const balance = wallet.balanceTransactions.bind(wallet);
  const by: { driver: Driver } = { driver: undefined };

  const stepUntil = (done: AbortSignal, keys: Parameters<typeof step>[0]): Promise<void> =>
    done.aborted ? Promise.resolve() : step(keys).then(() => stepUntil(done, keys));

  const passAbove = async (height: number): Promise<void> => {
    if (by.driver === undefined) throw new PassFailedError('the Dust wallet was never started or synchronized');
    const passed = feed.passAbove(height);
    if (by.driver === 'background') return passed;
    const done = new AbortController();
    const stepping = stepUntil(done.signal, by.driver.keys);
    await Promise.race([passed, stepping.then(() => passed)]).finally(() => done.abort());
  };
  const date = makeDating(passAbove);

  setMethods(wallet, {
    start: (keys) => {
      by.driver = 'background';
      return start(keys);
    },
    stepSync: (keys) => {
      if (connection.ended !== undefined) return Promise.reject(connection.ended);
      if (by.driver !== 'background') by.driver = { keys };
      feed.askStatus();
      return step(keys);
    },
    // A caller's own time goes to the SDK as it is.
    balanceTransactions: (transactions, ttl, currentTime) =>
      currentTime === undefined
        ? date(ttl, (time) => balance(transactions, ttl, time))
        : balance(transactions, ttl, currentTime),
    estimateFee: (transactions, ttl, currentTime) => {
      const until = ttl ?? new Date(connection.platform.now() + DEFAULT_TTL_MS);
      return currentTime === undefined
        ? date(until, (time) => estimate(transactions, until, time))
        : estimate(transactions, until, currentTime);
    },
  });
};
