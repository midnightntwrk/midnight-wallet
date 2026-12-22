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
import { DustSecretKey as V8DustSecretKey, ZswapSecretKeys as V8ZswapSecretKeys } from '@midnightntwrk/ledger-v8';
import {
  addressFromKey,
  Intent,
  nativeToken,
  sampleSigningKey,
  signatureVerifyingKey,
  Transaction,
  UnshieldedOffer,
  type UnprovenTransaction,
} from '@midnightntwrk/ledger-v9';
import {
  InMemoryTransactionHistoryStorage,
  ProtocolVersion,
  type UnprovenTx,
  WalletTransaction,
} from '@midnightntwrk/wallet-sdk-abstractions';
import type { DefaultDustConfiguration, DustWalletState } from '@midnightntwrk/wallet-sdk-dust-wallet';
import { type CoreWallet as DustCore, coreStateOf as dustCoreOf } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { mergeWalletEntries, WalletEntrySchema, type WalletEntry } from '@midnightntwrk/wallet-sdk-facade';
import type { DefaultShieldedConfiguration, ShieldedWalletState } from '@midnightntwrk/wallet-sdk-shielded';
import { type CoreWallet as ShieldedCore, coreStateOf as shieldedCoreOf } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Either, Option } from 'effect';
import type { Observable } from 'rxjs';
import type { DustPortFactory, ShieldedPortFactory } from '../../../src/ports/types.js';
import type { SavedArea } from '../../../src/private/types.js';
import { dustWalletClass, type DustPart, type SavedDustPart } from '../../../src/wiring/dust/wallet.js';
import { indexerPlaceholder } from '../../../src/wiring/placeholder.js';
import { type SavedShieldedPart, type ShieldedPart, shieldedWalletClass } from '../../../src/wiring/shielded/wallet.js';
import type { UmbraConnection } from '../../../src/wiring/types.js';
import { until } from '../../umbradb/setup.js';
import { DustLedger, FakeDustPort } from './dust.js';
import { FakeShieldedPort, ShieldedLedger } from './shielded.js';
import { aWhile, forks, NETWORK, SEED, stopLater, type World } from './world.js';

export type Entries = InMemoryTransactionHistoryStorage<WalletEntry, unknown>;
export const newStorage = (): Entries => new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries);

export const configurationOf = (
  txHistoryStorage: Entries,
): DefaultShieldedConfiguration & DefaultDustConfiguration => ({
  networkId: NETWORK,
  forks,
  indexerClientConnection: indexerPlaceholder,
  txHistoryStorage,
  costParameters: { feeBlocksMargin: 5 },
});

/** What a test does with one running part. */
export interface Running<Wallet, State, Core, Part, Port, Ledger> {
  readonly wallet: Wallet;
  readonly part: Part;
  readonly port: Port;
  readonly ledger: Ledger;
  readonly storage: Entries;
  /** The areas the port was opened from, one a call. */
  readonly openedWith: readonly (SavedArea | undefined)[];
  /** The wallet's newest state, and the SDK's own core of it. */
  readonly state: () => State;
  readonly core: () => Core;
  readonly isSynced: () => boolean;
  readonly history: () => Promise<readonly WalletEntry[]>;
}

/** How a part is started; a snapshot and what was saved restore it. */
export interface Given<Ledger, Saved, Factory> {
  readonly ledger?: Ledger;
  readonly storage?: Entries;
  readonly snapshot?: string;
  readonly saved?: Saved;
  /** In the place of the one that gives the fake port. */
  readonly openPort?: Factory;
  /** The wallet is not started: the test synchronizes it by hand. */
  readonly isIdle?: boolean;
  readonly connection?: UmbraConnection;
}

export type RunningShielded = Running<
  Awaited<ReturnType<ShieldedPart['walletClass']['startWithSeed']>>,
  ShieldedWalletState,
  ShieldedCore,
  ShieldedPart,
  FakeShieldedPort,
  ShieldedLedger
>;

export const SHIELDED_KEYS = { v8: V8ZswapSecretKeys.fromSeed(SEED), v9: ShieldedLedger.keysOf(SEED) };
export const DUST_KEYS = { v8: V8DustSecretKey.fromSeed(SEED), v9: DustLedger.keyOf(SEED) };

export const startShielded = async (
  world: Pick<World, 'chain' | 'connection'>,
  given: Given<ShieldedLedger, SavedShieldedPart, ShieldedPortFactory> = {},
): Promise<RunningShielded> => {
  const ledger = given.ledger ?? new ShieldedLedger(SEED, world.chain.at(0).timeMs);
  const port = new FakeShieldedPort(ledger);
  const storage = given.storage ?? newStorage();
  const openedWith: (SavedArea | undefined)[] = [];
  const openPort: ShieldedPortFactory = (_context, _keys, area) => {
    openedWith.push(area);
    port.loaded = area;
    return Promise.resolve(port);
  };
  const part = shieldedWalletClass(
    given.connection ?? world.connection,
    configurationOf(storage),
    given.openPort ?? openPort,
    given.saved,
  );
  const wallet =
    given.snapshot === undefined
      ? await part.walletClass.startWithSeed(SEED)
      : part.walletClass.restore(given.snapshot);
  const state = await newestOf(wallet.state);
  stopLater(() => wallet.stop());
  if (given.isIdle !== true) await wallet.start(SHIELDED_KEYS);
  const core = (): ShieldedCore => Option.getOrThrow(shieldedCoreOf(state()));
  const isSynced = (): boolean => state().progress.isStrictlyComplete();
  return { wallet, part, port, ledger, storage, openedWith, state, core, isSynced, history: () => storage.getAll() };
};

export type RunningDust = Running<
  Awaited<ReturnType<DustPart['walletClass']['startWithSeed']>>,
  DustWalletState,
  DustCore,
  DustPart,
  FakeDustPort,
  DustLedger
>;

export const startDust = async (
  world: Pick<World, 'chain' | 'connection'>,
  given: Given<DustLedger, SavedDustPart, DustPortFactory> = {},
): Promise<RunningDust> => {
  const ledger = given.ledger ?? new DustLedger(SEED);
  const port = new FakeDustPort(ledger);
  const storage = given.storage ?? newStorage();
  const openedWith: (SavedArea | undefined)[] = [];
  const openPort: DustPortFactory = (_context, _key, area) => {
    openedWith.push(area);
    port.loaded = area;
    return Promise.resolve(port);
  };
  const part = dustWalletClass(
    given.connection ?? world.connection,
    configurationOf(storage),
    given.openPort ?? openPort,
    given.saved,
  );
  const wallet =
    given.snapshot === undefined
      ? await part.walletClass.startWithSeed(SEED)
      : part.walletClass.restore(given.snapshot);
  const state = await newestOf(wallet.state);
  stopLater(() => wallet.stop());
  if (given.isIdle !== true) await wallet.start(DUST_KEYS);
  const core = (): DustCore => Option.getOrThrow(dustCoreOf(state()));
  const isSynced = (): boolean => state().progress.isStrictlyComplete();
  return { wallet, part, port, ledger, storage, openedWith, state, core, isSynced, history: () => storage.getAll() };
};

/** The newest of the states, which a wallet replays to every new subscriber. */
const newestOf = async <State>(states: Observable<State>): Promise<() => State> => {
  const seen: { newest?: State } = {};
  states.subscribe({ next: (state) => void (seen.newest = state), error: () => undefined });
  await until(() => seen.newest !== undefined);
  return () => {
    if (seen.newest === undefined) throw new Error('the wallet gave no state');
    return seen.newest;
  };
};

/** The wallet's history once it has `count` entries, or what it has after 5 s. */
export const historyOf = async (
  part: { readonly history: () => Promise<readonly WalletEntry[]> },
  count: number,
): Promise<readonly WalletEntry[]> => {
  const end = performance.now() + 5_000;
  const read = async (): Promise<readonly WalletEntry[]> => {
    const entries = await part.history();
    if (entries.length >= count || performance.now() > end) return entries;
    await aWhile(10);
    return read();
  };
  return read();
};

/** A transaction that only pays out NIGHT, for a Dust fee to be added to. */
export const unbalanced = (ttl: Date): UnprovenTx => {
  const key = signatureVerifyingKey(sampleSigningKey());
  const intent = Intent.new(ttl);
  // Mutated in place because the ledger's intents are built that way.
  intent.guaranteedUnshieldedOffer = UnshieldedOffer.new(
    [],
    [{ value: 1n, owner: addressFromKey(key), type: nativeToken().raw }],
    [],
  );
  return adopted(Transaction.fromParts(NETWORK, undefined, undefined, intent));
};

export const adopted = (transaction: UnprovenTransaction): UnprovenTx =>
  WalletTransaction.adopt('Unproven', transaction, ProtocolVersion.V9NativeForkVersion);

/** The ledger's transaction inside the one an SDK wallet gave. */
export const ledgerTransaction = (transaction: UnprovenTx): UnprovenTransaction =>
  Either.getOrThrow(
    WalletTransaction.unwrapWithin<UnprovenTransaction>(
      transaction,
      ProtocolVersion.epochOf(transaction.protocolVersion, forks.v9),
    ),
  );
