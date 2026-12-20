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
  WalletSeeds,
  type DefaultConfiguration,
  type DefaultDustConfiguration,
  dustVariantConfigurations,
  CustomForkingDustWallet,
  InMemoryTransactionHistoryStorage,
  WalletEntrySchema,
  WalletFacade,
  ShieldedWallet,
  createKeystore,
  PublicKey,
  UnshieldedWallet,
  mergeWalletEntries,
} from '@midnightntwrk/wallet-sdk';
import { makeIndexerChainVersionProbe } from '@midnightntwrk/wallet-sdk/capabilities';
import { V1Builder } from '@midnightntwrk/wallet-sdk/dust/v1';
import { SyncService as V2SyncService, V2Builder } from '@midnightntwrk/wallet-sdk/dust/v2';
import { Migration as V3Migration, SyncService as V3SyncService, V3Builder } from '@midnightntwrk/wallet-sdk/dust/v3';
import { Buffer } from 'buffer';
import { pick } from 'lodash-es';

const INDEXER_PORT = Number.parseInt(process.env['INDEXER_PORT'] ?? '8088', 10);
const NODE_PORT = Number.parseInt(process.env['NODE_PORT'] ?? '9944', 10);
// The chain's own proof server, built against ledger-v10: the version the chain runs from genesis.
const PROOF_SERVER_PORT = Number.parseInt(process.env['PROOF_SERVER_PORT'] ?? '6300', 10);
// The proof server built against ledger-v8, for the chain's history below `forks.v9`. Never contacted on a chain
// that has been on ledger-v10 since genesis, like the one this runs against.
const V8_PROOF_SERVER_PORT = Number.parseInt(process.env['V8_PROOF_SERVER_PORT'] ?? '6301', 10);
// The proof server built against ledger-v9, for the chain from `forks.v9` up to `forks.v10`. Never contacted on a chain
// that has been on ledger-v10 since genesis, like the one this runs against.
const V9_PROOF_SERVER_PORT = Number.parseInt(process.env['V9_PROOF_SERVER_PORT'] ?? '6302', 10);
const INDEXER_HTTP_URL = `http://localhost:${INDEXER_PORT}/api/v4/graphql`;
const INDEXER_WS_URL = `ws://localhost:${INDEXER_PORT}/api/v4/graphql/ws`;

const configuration: DefaultConfiguration = {
  networkId: 'undeployed',
  costParameters: {
    feeBlocksMargin: 5,
  },
  relayURL: new URL(`ws://localhost:${NODE_PORT}`),
  // One proof server per ledger version, keyed the way `forks` is: `v8` answers below `forks.v9`, `v9` from it up
  // to `forks.v10`, `v10` from `forks.v10`. A transaction is proved by the backend for the ledger version that authored
  // its bytes, so the wallet proves in every epoch and across each fork. `hard-fork-support.ts` explains the shape in full.
  provers: {
    v8: { kind: 'server', url: new URL(`http://localhost:${V8_PROOF_SERVER_PORT}`) },
    v9: { kind: 'server', url: new URL(`http://localhost:${V9_PROOF_SERVER_PORT}`) },
    v10: { kind: 'server', url: new URL(`http://localhost:${PROOF_SERVER_PORT}`) },
  },
  indexerClientConnection: {
    indexerHttpUrl: INDEXER_HTTP_URL,
    indexerWsUrl: INDEXER_WS_URL,
  },
  txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
};

// The default dust wallet replays the full ledger event history. Projections-based "fast sync"
// instead reads the indexer's dust projections — the wallet's generation entries as a snapshot
// at a block hash, plus spends matched by nullifier prefix — so the initial sync scales with
// the wallet's own activity rather than chain length.
//
// `anonymityLevel` tunes the nullifier prefixes revealed to the indexer: the prefix is chosen
// so the wallet hides among roughly 2^anonymityLevel candidate nullifiers (default 7). Raising
// it improves privacy but downloads more non-matching candidates to filter out locally.
//
// Note the composition. `DustWallet(config)` registers the event-replay variant in every epoch, and only ledger-v9 and
// ledger-v10 have a projections path — it rests on `DustLocalState` APIs no ledger-v8 has, permanently. So the
// fast-syncing wallet is put together from its three variants by hand, the way the shipped one is: the ledger-v8
// replay variant below `forks.v9`, exactly as shipped, and from it a ledger-v9 variant, then from `forks.v10` a
// ledger-v10 one, each syncing from projections. On a chain still below `forks.v9` it replays events; at each fork it
// hands its state over (`makeCrossLedgerMigration`) and every pass after that reads projections; on a chain past
// `forks.v10` since genesis — like the one this runs against — the probe starts it on the ledger-v10 projections side
// from the first block.
const fastSyncDustWallet = (config: DefaultDustConfiguration) => {
  // The configured `dustParameters` are plain rates, and each variant is handed its own ledger version's parameters
  // made from them, since a ledger object belongs to the WASM module that made it; the migration is valued against
  // the same rates.
  const { v1, v2, v3, migration } = dustVariantConfigurations(config);
  const withProbe: DefaultDustConfiguration = {
    ...config,
    chainVersionProbe: config.chainVersionProbe ?? makeIndexerChainVersionProbe(config),
  };
  return CustomForkingDustWallet(withProbe, {
    v1: { builder: new V1Builder().withDefaults(), configuration: v1 },
    v2: {
      builder: new V2Builder()
        .withDefaults()
        .withSync(V2SyncService.makeEventLessSyncService, V2SyncService.makeEventLessSyncCapability)
        // Restated because `withSync` drops it: a sync service names the key material it is started with, so choosing
        // one un-chooses the derivation from a seed the defaults had set. This service is started with the same
        // `DustSecretKey` the default one is, and a start from a seed needs the derivation by name on every side.
        .withStartAuxDefaults()
        .withMigration(migration),
      configuration: { ...v2, anonymityLevel: 7 },
    },
    v3: {
      builder: new V3Builder()
        .withDefaults()
        .withSync(V3SyncService.makeEventLessSyncService, V3SyncService.makeEventLessSyncCapability)
        .withStartAuxDefaults()
        .withMigration(() => V3Migration.makeCrossLedgerMigration()),
      configuration: { ...v3, anonymityLevel: 7 },
    },
  });
};

const initWalletWithSeed = async (seed: Buffer) => {
  // One master seed, three wallet seeds. A seed is the only key material that crosses a protocol boundary, so this is
  // what lets one wallet follow the chain through a fork.
  const seeds = WalletSeeds.fromMasterSeed(seed);
  const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, configuration.networkId);

  const wallet: WalletFacade = await WalletFacade.init({
    configuration,
    shielded: (config) => ShieldedWallet(config).startWithSeed(seeds.shielded),
    unshielded: (config) => UnshieldedWallet(config).startWithPublicKey(PublicKey.fromKeyStore(unshieldedKeystore)),
    dust: (config) => fastSyncDustWallet(config).startWithSeed(seeds.dust),
  });

  // The fast-syncing dust wallet joins background synchronization like any other; start it
  // with `wallet.start(seeds, { manualSync: true })` and drive it with `wallet.doSync(seeds)`
  // to control when snapshots are taken instead.
  await wallet.start(seeds);

  return { wallet, seeds, unshieldedKeystore };
};

const { wallet } = await initWalletWithSeed(
  Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex'),
);
const syncedState = await wallet.waitForSyncedState();
console.log('Dust state after projections-based fast sync:');
console.dir(
  pick(syncedState.dust, ['totalCoins', 'availableCoins', 'pendingCoins', 'progress', 'publicKey', 'address']),
  { depth: null },
);
await wallet.stop();
