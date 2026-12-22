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
import type * as ledger from '@midnightntwrk/wallet-sdk/ledger/v10';
import {
  DustWallet,
  InMemoryTransactionHistoryStorage,
  WalletEntrySchema,
  WalletFacade,
  ShieldedWallet,
  createKeystore,
  PublicKey as UnshieldedPublicKey,
  UnshieldedWallet,
  type ResolvedConfiguration,
  type UnshieldedKeystore,
  type TransactionIdentifier,
  type WalletEntry,
  WalletSeeds,
  mergeWalletEntries,
} from '@midnightntwrk/wallet-sdk';
import { type Buffer } from 'buffer';
import * as rx from 'rxjs';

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

// Resolved up front rather than left to `WalletFacade.init`, which does the same for the factories it calls: the
// snippets read `forks` back to choose which ledger version authors a transaction, and `init` takes the resolved
// configuration as it is. A function rather than one shared value, so each wallet gets its own history: a store shared
// between two wallets merges what each recorded about a transaction into one entry, so neither could tell whether its
// own record had landed.
export const makeConfiguration = (): ResolvedConfiguration =>
  WalletFacade.resolveConfiguration({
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
  });

export const initWalletWithSeed = async (
  seed: Buffer,
): Promise<{
  wallet: WalletFacade;
  seeds: WalletSeeds;
  unshieldedKeystore: UnshieldedKeystore;
}> => {
  // One master seed, three wallet seeds. A seed is the only key material that crosses a protocol boundary, so this is
  // what lets one wallet follow the chain through a fork.
  const seeds = WalletSeeds.fromMasterSeed(seed);

  const configuration = makeConfiguration();
  const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, configuration.networkId);

  const wallet: WalletFacade = await WalletFacade.init({
    configuration,
    shielded: (config) => ShieldedWallet(config).startWithSeed(seeds.shielded),
    unshielded: (config) =>
      UnshieldedWallet(config).startWithPublicKey(UnshieldedPublicKey.fromKeyStore(unshieldedKeystore)),
    dust: (config) => DustWallet(config).startWithSeed(seeds.dust),
  });

  await wallet.start(seeds);

  return { wallet, seeds, unshieldedKeystore };
};

/**
 * Waits until `wallet`'s transaction history holds its shielded record of the transaction `identifier` names.
 *
 * The wallet records a transaction's shielded coins in the background, after it has synced the transaction. `stop()`
 * gives a record still being written up to a second to land, then cuts it off. A program that stops straight after a
 * shielded transaction, as these snippets do, therefore waits for the record first, or a slow write never reaches its
 * history.
 *
 * @param wallet The wallet whose history to read.
 * @param identifier An identifier of the transaction, such as the one `submitTransaction` returns.
 * @param timeoutMs How long to wait before failing.
 * @returns The history entry, holding the wallet's shielded record of the transaction.
 */
export const waitForShieldedHistory = (
  wallet: WalletFacade,
  identifier: TransactionIdentifier,
  timeoutMs = 60_000,
): Promise<WalletEntry> =>
  rx.firstValueFrom(
    rx.timer(0, 250).pipe(
      // Each read finishes before the next starts: a slow store must not have every read cancelled by the next tick.
      rx.exhaustMap(() => wallet.getAllFromTxHistory()),
      rx.map((entries) =>
        entries.find((entry) => entry.identifiers.includes(identifier) && entry.shielded !== undefined),
      ),
      rx.filter((entry): entry is WalletEntry => entry !== undefined),
      rx.timeout({
        first: timeoutMs,
        with: () =>
          rx.throwError(
            () => new Error(`No shielded history record of transaction ${identifier} after ${timeoutMs} ms`),
          ),
      }),
    ),
  );

export const aFakeProvingProvider: ledger.ProvingProvider = {
  check(_serializedPreimage: Uint8Array, _keyLocation: string): Promise<(bigint | undefined)[]> {
    return Promise.resolve([]);
  },
  prove(_serializedPreimage: Uint8Array, _keyLocation: string, _overwriteBindingInput?: bigint): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(0));
  },
  lookupKey(_keyLocation: string): Promise<ledger.ProvingKeyMaterial | undefined> {
    return Promise.resolve(undefined);
  },
};
