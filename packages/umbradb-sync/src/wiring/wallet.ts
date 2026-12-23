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
/** One wallet on one connection: what `WalletFacade.init` takes of it, and the save and load of the whole of it. */
import type { DefaultConfiguration, InitParams, LifecycleTx } from '@midnightntwrk/wallet-sdk-facade';
import type { TransactionLifecycleService } from '@midnightntwrk/wallet-sdk-capabilities/transactionLifecycle';
import type { DefaultDustConfiguration } from '@midnightntwrk/wallet-sdk-dust-wallet';
import type { DefaultShieldedConfiguration } from '@midnightntwrk/wallet-sdk-shielded';
import type { DefaultUnshieldedConfiguration } from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import { openDustPort, openShieldedPort } from '../ports/index.js';
import { blockDataSource } from './block-data.js';
import { type DustPart, dustWalletClass } from './dust/wallet.js';
import { lifecycleService } from './lifecycle/service.js';
import { openEnvelope, type WalletParts } from './save/envelope.js';
import { refusePlainSnapshots } from './save/plain-snapshots.js';
import { withPreparedWallets } from './save/instances.js';
import { saveWallet } from './save/save-wallet.js';
import { withoutShielded } from './shielded/absent.js';
import { NothingToSaveError, type ShieldedPart, shieldedWalletClass } from './shielded/wallet.js';
import type { UmbraConnection } from './types.js';
import { type UnshieldedPart, unshieldedWalletClass } from './unshielded/wallet.js';

type ShieldedWalletClass = ShieldedPart['walletClass'];
type UnshieldedWalletClass = UnshieldedPart['walletClass'];
type DustWalletClass = DustPart['walletClass'];

/** What `WalletFacade.init` takes besides the three wallets, and the save. */
interface UmbraServices {
  /** Reads the outcome of the wallet's own transactions from UmbraDB. */
  readonly transactionLifecycleService: NonNullable<InitParams<DefaultConfiguration>['transactionLifecycleService']>;
  /** The newest block the private-sync modules serve, for the facade's validation. */
  readonly fetchBlockData: NonNullable<InitParams<DefaultConfiguration>['fetchBlockData']>;
  /**
   * The whole wallet as one value: the three parts, the transactions on their way, the history, and all that
   * `restoreUmbraWallet` needs to resume from the saved height. It asks no server anything. The value holds the
   * wallet's coins: keep it as private as its keys.
   *
   * @throws NothingToSaveError Before the first pass of the shielded and of the Dust part was applied, and for a wallet
   *   without its shielded part.
   */
  readonly save: () => Promise<Uint8Array>;
}

/** A new wallet: `shielded`, `unshielded` and `dust` give the SDK's wallet classes, to start once each. */
export interface UmbraWallet extends UmbraServices {
  readonly shielded: (configuration: DefaultShieldedConfiguration) => ShieldedWalletClass;
  readonly unshielded: (configuration: DefaultUnshieldedConfiguration) => UnshieldedWalletClass;
  readonly dust: (configuration: DefaultDustConfiguration) => DustWalletClass;
}

/** A saved wallet: `shielded`, `unshielded` and `dust` are the facade's factories, and give the restored wallets. */
export interface RestoredUmbraWallet extends UmbraServices {
  /** The saved history, for the application's storage: `InMemoryTransactionHistoryStorage.restore(history, …)`. */
  readonly history: string;
  readonly shielded: (configuration: DefaultShieldedConfiguration) => ReturnType<ShieldedWalletClass['restore']>;
  readonly unshielded: (configuration: DefaultUnshieldedConfiguration) => ReturnType<UnshieldedWalletClass['restore']>;
  readonly dust: (configuration: DefaultDustConfiguration) => ReturnType<DustWalletClass['restore']>;
}

/** A part once its wallet was started: the part itself, and that wallet's snapshot. */
interface Started<Part> {
  readonly part: Part;
  readonly snapshot: () => Promise<string>;
}

/** What the save reads, known as the facade builds the wallet. */
interface Assembled {
  shielded?: Started<ShieldedPart>;
  unshielded?: Started<UnshieldedPart>;
  dust?: Started<DustPart>;
  lifecycle?: TransactionLifecycleService<LifecycleTx>;
  history?: DefaultConfiguration['txHistoryStorage'];
}

/**
 * A new wallet on `connection`, for `WalletFacade.init`. A connection is of one wallet, and each of the three factories
 * is called once.
 *
 * @example
 *   ```typescript
 *   const connection = await connect({ umbradbUrl, nodeRpcUrl, networkId });
 *   const umbra = umbraWallet(connection);
 *   const facade = await WalletFacade.init({
 *     configuration: { ...configuration, indexerClientConnection: indexerPlaceholder },
 *     shielded: (config) => umbra.shielded(config).startWithSeed(seeds.shielded),
 *     unshielded: (config) => umbra.unshielded(config).startWithPublicKey(publicKey),
 *     dust: (config) => umbra.dust(config).startWithSeed(seeds.dust),
 *     transactionLifecycleService: umbra.transactionLifecycleService,
 *     fetchBlockData: umbra.fetchBlockData,
 *   });
 *   ```;
 *
 * @param connection The open connection.
 * @returns The factories, and `save`.
 */
export const umbraWallet = (connection: UmbraConnection): UmbraWallet => {
  const { shielded, unshielded, dust, ...services } = assemble(connection);
  return {
    ...services,
    shielded: (configuration) => shielded(configuration).walletClass,
    unshielded: (configuration) => unshielded(configuration).walletClass,
    dust: (configuration) => dust(configuration).walletClass,
  };
};

/**
 * The wallet a `save` gave, on a new connection. It resumes from the saved height: what was added since is read as any
 * gap is, and a private read is made only when it holds something of the wallet's.
 *
 * @example
 *   ```typescript
 *   const umbra = await restoreUmbraWallet(connection, saved);
 *   const facade = await WalletFacade.init({
 *     configuration: {
 *       ...configuration,
 *       indexerClientConnection: indexerPlaceholder,
 *       txHistoryStorage: InMemoryTransactionHistoryStorage.restore(umbra.history, WalletEntrySchema, mergeWalletEntries),
 *     },
 *     ...umbra,
 *   });
 *   ```;
 *
 * @param connection The open connection, to the chain the wallet was saved on.
 * @param saved What `save` gave.
 * @returns The facade's factories, and `save`.
 * @throws EnvelopeError When the value is damaged, or of another network, chain or format; it names the reason. The
 *   application then starts a new wallet from its keys.
 * @throws RangeError When the connection leaves the shielded part out.
 */
export const restoreUmbraWallet = async (
  connection: UmbraConnection,
  saved: Uint8Array,
): Promise<RestoredUmbraWallet> => {
  if (!connection.options.shielded) {
    throw new RangeError('a saved wallet has its shielded part: connect without `shielded: false` to restore it');
  }
  const parts = await openEnvelope(saved, connection);
  const { shielded, unshielded, dust, ...services } = assemble(connection, parts);
  const { snapshots } = parts;
  return {
    ...services,
    history: parts.history,
    shielded: (configuration) => shielded(configuration).restore(snapshots.shielded),
    unshielded: (configuration) => unshielded(configuration).restore(snapshots.unshielded),
    dust: (configuration) => dust(configuration).restore(snapshots.dust),
  };
};

type CheckedAtStart = Pick<DefaultShieldedConfiguration, 'networkId' | 'forks'>;

/** `connect` checked the chain against its own options: a wallet configured otherwise is not of that chain. */
const checkConfiguration = ({ options }: UmbraConnection, { networkId, forks }: CheckedAtStart): void => {
  if (networkId !== options.networkId) {
    throw new RangeError(`the wallet is configured for ${networkId}, and the connection for ${options.networkId}`);
  }
  if (forks.v9 !== options.ledger9From) {
    throw new RangeError(
      `the wallet's forks.v9 is ${forks.v9}, and ledger9From of the connection ${options.ledger9From}`,
    );
  }
};

/** Each factory gives the class of its part, which refuses plain snapshots, and the package's own way to them. */
const assemble = (connection: UmbraConnection, saved?: WalletParts) => {
  const assembled: Assembled = {};

  const guarded = <Part extends { readonly walletClass: Parameters<typeof refusePlainSnapshots>[0] }>(
    part: Part,
    started: (snapshot: () => Promise<string>) => void,
  ) => {
    type WalletClass = Part['walletClass'];
    type Wallet = ReturnType<WalletClass['restore']>;
    const { walletClass, snapshots } = refusePlainSnapshots<WalletClass>(part.walletClass);
    const toBeSaved = (wallet: Wallet): void => started(() => snapshots.serialize(wallet));
    return {
      walletClass: withPreparedWallets(walletClass, toBeSaved),
      restore: (snapshot: string): Wallet => {
        const wallet = snapshots.restore(snapshot);
        toBeSaved(wallet);
        return wallet;
      },
    };
  };

  const once = <Configuration extends CheckedAtStart, Made>(
    name: string,
    make: (configuration: Configuration) => Made,
  ) => {
    const calls = { made: false };
    return (configuration: Configuration): Made => {
      checkConfiguration(connection, configuration);
      if (calls.made)
        throw new Error(`the ${name} factory of a wallet is called once: connect again for another wallet`);
      calls.made = true;
      return make(configuration);
    };
  };

  return {
    shielded: once('shielded', (configuration: DefaultShieldedConfiguration) => {
      const part = connection.options.shielded
        ? shieldedWalletClass(connection, configuration, openShieldedPort, saved?.shielded)
        : withoutShielded(connection, configuration);
      return guarded(part, (snapshot) => void (assembled.shielded = { part, snapshot }));
    }),
    unshielded: once('unshielded', (configuration: DefaultUnshieldedConfiguration) => {
      const part = unshieldedWalletClass(connection, configuration, saved !== undefined);
      return guarded(part, (snapshot) => void (assembled.unshielded = { part, snapshot }));
    }),
    dust: once('dust', (configuration: DefaultDustConfiguration) => {
      const part = dustWalletClass(connection, configuration, openDustPort, saved?.dust);
      return guarded(part, (snapshot) => void (assembled.dust = { part, snapshot }));
    }),
    transactionLifecycleService: async (
      ...[configuration, { clock }]: Parameters<UmbraServices['transactionLifecycleService']>
    ) => {
      assembled.history = configuration.txHistoryStorage;
      assembled.lifecycle = await lifecycleService(connection, saved?.lifecycle)(configuration, { clock });
      return assembled.lifecycle;
    },
    fetchBlockData: () => blockDataSource(connection, () => undefined).newest,
    save: async (): Promise<Uint8Array> => {
      const { shielded, unshielded, dust, lifecycle, history } = assembled;
      if (
        shielded === undefined ||
        unshielded === undefined ||
        dust === undefined ||
        lifecycle === undefined ||
        history === undefined
      ) {
        throw new NothingToSaveError('the wallet was not built by the facade yet, or not from every factory of it');
      }
      return saveWallet({
        connection,
        shielded: { ...shielded.part, snapshot: shielded.snapshot },
        unshielded: { gate: unshielded.part.gate, snapshot: unshielded.snapshot },
        dust: { ...dust.part, snapshot: dust.snapshot },
        lifecycle: () => lifecycle.serializeState(),
        history: () => history.serialize(),
      });
    },
  };
};
