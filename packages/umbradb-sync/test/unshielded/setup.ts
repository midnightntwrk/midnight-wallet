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
import { InMemoryTransactionHistoryStorage, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  createKeystore,
  type DefaultUnshieldedConfiguration,
  PublicKey,
  type UnshieldedWalletAPI,
  type UnshieldedWalletState,
} from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import { TransactionHistory, type TransactionHistory as History } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { vi } from 'vitest';
import { nodePlatform } from '../../src/platform/node.js';
import type { Timing } from '../../src/umbradb/timing.js';
import { connectOn } from '../../src/wiring/connect.js';
import { indexerPlaceholder } from '../../src/wiring/placeholder.js';
import type { UpdateGate } from '../../src/wiring/save/gate.js';
import type { ConnectOptions, UmbraConnection } from '../../src/wiring/types.js';
import { unshieldedWalletClass } from '../../src/wiring/unshielded/wallet.js';
import {
  hash32,
  manifestArea,
  NIGHT,
  type StandIn,
  StandInChain,
  type StandInTransaction,
  type StandInUnshielded,
  startStandIn,
} from '../standin/index.js';
import { quick, until } from '../umbradb/setup.js';

const NETWORK = 'undeployed';
const forks = { v9: ProtocolVersion.V9NativeForkVersion };

/** The wallet's public key and address, and another wallet's address. */
const keystoreOf = (label: string) =>
  createKeystore({ kind: 'schnorr', secret: Uint8Array.from(Buffer.from(hash32(label), 'hex')) }, NETWORK);
export const publicKey = PublicKey.fromKeyStore(keystoreOf('a wallet'));
export const OWN = publicKey.address;
export const OTHER = PublicKey.fromKeyStore(keystoreOf('another wallet')).address;

/** A transaction that pays `values` to the address in NIGHT, named by a label. */
export const pays = (
  label: string,
  values: readonly bigint[],
  given: Partial<StandInUnshielded & Omit<StandInTransaction, 'created'>> = {},
): StandInTransaction => {
  const { owner = OWN, tokenType = NIGHT, registeredForDustGeneration = false, ...transaction } = given;
  return {
    hash: hash32(label),
    identifiers: [hash32(`identifier of ${label}`)],
    created: values.map((value, outputNo) => ({
      intentHash: hash32(`intent of ${label}`),
      outputNo,
      owner,
      tokenType,
      value,
      registeredForDustGeneration,
    })),
    ...transaction,
  };
};

/** The outputs a transaction created, as the `spent` of a later one. */
export const outputsOf = (label: string, values: readonly bigint[]): readonly StandInUnshielded[] =>
  pays(label, values).created ?? [];

export const startWith = async (chain = new StandInChain()): Promise<StandIn> =>
  startStandIn({ chain, areas: [manifestArea('shielded', chain), manifestArea('dust', chain)] });

export interface Running {
  readonly connection: UmbraConnection;
  readonly wallet: UnshieldedWalletAPI;
  readonly gate: UpdateGate;
  /** The newest state. */
  readonly state: () => UnshieldedWalletState;
  /** Its unspent outputs, as `intentHash#outputNo value type registered`. */
  readonly coins: () => readonly string[];
  readonly isSynced: () => boolean;
  readonly history: () => Promise<readonly History.UnshieldedTransactionHistoryEntry[]>;
  /** What the part logged of each read that failed. */
  readonly failedReads: () => readonly string[];
  readonly stop: () => Promise<void>;
}

/** Everything a test started, to stop it after the test whatever it did. */
export interface Started {
  readonly standIn: StandIn;
  readonly stops: (() => Promise<void>)[];
}

export const connectTo = async (
  { standIn, stops }: Started,
  options: Partial<ConnectOptions> = {},
  timing: Partial<Timing> = {},
): Promise<UmbraConnection> => {
  const connection = await connectOn(nodePlatform, { ...quick, unshieldedQuietMs: 700, ...timing })({
    umbradbUrl: standIn.umbradb.url,
    nodeRpcUrl: standIn.node.url,
    networkId: NETWORK,
    ledger9From: forks.v9,
    ...options,
  });
  stops.push(() => connection.close());
  return connection;
};

export const configurationOf = (): DefaultUnshieldedConfiguration => ({
  networkId: NETWORK,
  forks,
  indexerClientConnection: indexerPlaceholder,
  txHistoryStorage: new InMemoryTransactionHistoryStorage(TransactionHistory.UnshieldedTransactionHistoryEntrySchema),
});

/** A wallet on a new connection, from its public key or from a snapshot. */
export const startWallet = async (
  started: Started,
  options: Partial<ConnectOptions> = {},
  given: { readonly timing?: Partial<Timing>; readonly snapshot?: string } = {},
): Promise<Running> => {
  const logged: string[] = [];
  const connection = await connectTo(started, { onLog: (line) => void logged.push(line), ...options }, given.timing);
  const configuration = configurationOf();
  const { walletClass, gate } = unshieldedWalletClass(connection, configuration, given.snapshot !== undefined);
  const wallet: UnshieldedWalletAPI =
    given.snapshot === undefined
      ? await walletClass.startWithPublicKey(publicKey)
      : walletClass.restore(given.snapshot);
  const seen: UnshieldedWalletState[] = [];
  wallet.state.subscribe({ next: (state) => void seen.splice(0, 1, state), error: () => undefined });
  await until(() => seen.length > 0);
  const stop = async (): Promise<void> => {
    await wallet.stop();
    await connection.close();
  };
  started.stops.unshift(stop);
  await wallet.start();
  const state = (): UnshieldedWalletState => {
    const [newest] = seen;
    if (newest === undefined) throw new Error('the wallet gave no state');
    return newest;
  };
  return {
    connection,
    wallet,
    gate,
    state,
    stop,
    coins: () =>
      state()
        .totalCoins.map(({ utxo, meta }) =>
          [`${utxo.intentHash}#${utxo.outputNo}`, utxo.value, utxo.type, meta.registeredForDustGeneration].join(' '),
        )
        .sort(),
    isSynced: () => state().progress.isStrictlyComplete(),
    history: () => configuration.txHistoryStorage.getAll(),
    failedReads: () => logged.filter((line) => line.startsWith('the unshielded changes were not read')),
  };
};

/** The heights asked for one block at a time, `connect`'s read of block 0 first. */
export const blocksRead = ({ umbradb }: StandIn): readonly (string | null)[] =>
  umbradb.requestsOf('/chain/block').map(({ query }) => query.get('height'));

/** How many times the wallet read its changes over HTTP; `connect` asks once, for another address. */
export const changesReads = ({ umbradb }: StandIn): number =>
  umbradb.requestsOf('/unshielded/changes').filter(({ query }) => query.get('address') === OWN).length;

/** Hides what the SDK prints of each failure of the sync service, and gives it. */
export const hideFailures = (): (() => readonly string[]) => {
  const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  return () => printed.mock.calls.map(String);
};

/** What `coins` must be: the address's unspent outputs on the stand-in's chain. */
export const coinsOn = ({ umbradb }: StandIn): readonly string[] =>
  umbradb.chain
    .outputsOf(OWN)
    .filter(({ spent }) => spent === null)
    .map((output) =>
      [
        `${output.intentHash}#${output.outputNo}`,
        output.value,
        output.tokenType,
        output.registeredForDustGeneration ?? false,
      ].join(' '),
    )
    .sort();
