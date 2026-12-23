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
  type BalancingRecipe,
  type DefaultConfiguration,
  type FacadeState,
  WalletFacade,
} from '@midnightntwrk/wallet-sdk-facade';
import { afterEach, describe, expect, it } from 'vitest';
import { indexerPlaceholder } from '../../src/wiring/placeholder.js';
import type { PassReport } from '../../src/ports/types.js';
import { NothingToSaveError } from '../../src/wiring/shielded/wallet.js';
import { ConnectError, type UmbraConnection } from '../../src/wiring/types.js';
import { type RestoredUmbraWallet, restoreUmbraWallet, umbraWallet } from '../../src/wiring/wallet.js';
import { hash32, NIGHT, onlyLoopback } from '../standin/index.js';
import { ledgerMs } from '../standin/chain.js';
import { standInPlatform } from '../standin/private/index.js';
import { until } from '../umbradb/setup.js';
import { OWN, pays, publicKey } from '../unshielded/setup.js';
import { HOUR_MS, PLENTY } from './support/paying.js';
import { TOKEN } from './support/shielded.js';
import { DUST_KEYS, newStorage, SHIELDED_KEYS } from './support/wallets.js';
import {
  appendWhole,
  forks,
  NETWORK,
  openConnection,
  type PrivateWorld,
  SEED,
  startPrivateWorld,
  stopAll,
  stopLater,
  tx,
} from './support/world.js';

onlyLoopback();
afterEach(stopAll);

const configurationOf = (txHistoryStorage = newStorage()): DefaultConfiguration => ({
  networkId: NETWORK,
  forks,
  indexerClientConnection: indexerPlaceholder,
  relayURL: new URL('ws://127.0.0.1:9'),
  provingServerUrl: new URL('http://127.0.0.1:9'),
  txHistoryStorage,
  costParameters: { feeBlocksMargin: 5 },
});

/** The node and the prover are not of these tests: nothing here is submitted or proved. */
const withoutServers = {
  submissionService: () => ({
    submitTransaction: () => Promise.reject(new Error('this test submits nothing')),
    close: () => Promise.resolve(),
  }),
};

interface RunningWallet {
  readonly facade: WalletFacade;
  readonly save: () => Promise<Uint8Array>;
  readonly state: () => FacadeState;
  readonly stop: () => Promise<void>;
}

const run = async (facade: WalletFacade, save: () => Promise<Uint8Array>, connection: UmbraConnection) => {
  const seen: FacadeState[] = [];
  const watching = facade.state().subscribe((state) => void seen.splice(0, 1, state));
  const stopped = { is: false };
  const stop = async (): Promise<void> => {
    if (stopped.is) return;
    stopped.is = true;
    watching.unsubscribe();
    await facade.stop();
    await connection.close();
  };
  stopLater(stop);
  await facade.start({ shielded: SEED, unshielded: SEED, dust: SEED });
  const state = (): FacadeState => {
    const [newest] = seen;
    if (newest === undefined) throw new Error('the facade gave no state');
    return newest;
  };
  const wallet: RunningWallet = { facade, save, state, stop };
  await until(() => seen.length > 0 && state().isSynced);
  return wallet;
};

const startNew = async (connection: UmbraConnection): Promise<RunningWallet> => {
  const umbra = umbraWallet(connection);
  const facade = await WalletFacade.init({
    configuration: configurationOf(),
    shielded: (configuration) => umbra.shielded(configuration).startWithSeed(SEED),
    unshielded: (configuration) => umbra.unshielded(configuration).startWithPublicKey(publicKey),
    dust: (configuration) => umbra.dust(configuration).startWithSeed(SEED),
    transactionLifecycleService: umbra.transactionLifecycleService,
    fetchBlockData: umbra.fetchBlockData,
    ...withoutServers,
  });
  return run(facade, umbra.save, connection);
};

const startRestored = async (connection: UmbraConnection, umbra: RestoredUmbraWallet): Promise<RunningWallet> => {
  const { save, history: _history, ...factories } = umbra;
  const facade = await WalletFacade.init({ configuration: configurationOf(), ...factories, ...withoutServers });
  return run(facade, save, connection);
};

/** A chain on which the wallet holds 70 NIGHT that makes Dust, and 100 of a shielded token. */
const startWorld = async (given: Parameters<typeof startPrivateWorld>[1] = {}): Promise<PrivateWorld> => {
  const world = await startPrivateWorld(({ shielded, dust }) => {
    shielded.strangers(12);
    shielded.receive(SHIELDED_KEYS.v9, { value: 100n, type: TOKEN });
    dust.strangers(3);
    dust.register(DUST_KEYS.v9, { value: PLENTY });
  }, given);
  appendWhole(world, { transactions: [pays('the first NIGHT', [70n], { registeredForDustGeneration: true })] });
  appendWhole(world, { timeMs: world.chain.last.timeMs + HOUR_MS });
  return world;
};

const holdings = ({ unshielded, shielded, dust }: FacadeState) => ({
  night: unshielded.balances[NIGHT],
  token: shielded.balances[TOKEN],
  dustCoins: dust.totalCoins.length,
});

/** Pays the wallet in both kinds in one block, and adds the block whose frames tell of it. */
const payBoth = (world: PrivateWorld): void => {
  const { commitment, position } = world.areas.shielded.receive(SHIELDED_KEYS.v9, { value: 5n, type: TOKEN });
  appendWhole(world, {
    transactions: [
      pays('more NIGHT', [30n], { registeredForDustGeneration: true }),
      tx('more of the token', { zswapOutputs: [{ commitment, position }] }),
    ],
  });
  appendWhole(world);
};

const namesIn = async ({ facade }: RunningWallet): Promise<readonly string[]> =>
  (await facade.getAllFromTxHistory()).map(({ hash }) => hash).sort();

describe('a wallet of the SDK’s facade on UmbraDB', () => {
  it('should sync its three parts, follow the chain, and write the entries of what came', async () => {
    const world = await startWorld();
    const wallet = await startNew(world.connection);
    expect(holdings(wallet.state())).toEqual({ night: 70n, token: 100n, dustCoins: 1 });
    expect(await wallet.facade.unshielded.getAddress()).toBeDefined();
    expect(world.chain.outputsOf(OWN)).toHaveLength(1);

    payBoth(world);
    await until(() => wallet.state().shielded.balances[TOKEN] === 105n && wallet.state().isSynced);
    expect(holdings(wallet.state())).toEqual({ night: 100n, token: 105n, dustCoins: 1 });
    // The first payment came after `connect`, so it is of the session as well.
    const names = ['the first NIGHT', 'more NIGHT', 'more of the token'].map(hash32).sort();
    await expect.poll(() => namesIn(wallet), { timeout: 5_000 }).toEqual(names);
  });

  it('should go on from its save with what came meanwhile, its history and its transactions on their way', async () => {
    const world = await startWorld();
    const first = await startNew(world.connection);
    const ttl = new Date(world.chain.last.timeMs + HOUR_MS);
    const recipe = await first.facade.transferTransaction(
      [
        {
          type: 'unshielded',
          outputs: [{ amount: 10n, type: NIGHT, receiverAddress: await first.facade.unshielded.getAddress() }],
        },
      ],
      { ttl },
    );
    await until(
      () => first.state().unshielded.pendingCoins.length === 1 && first.state().dust.pendingCoins.length === 1,
    );
    const saved = await first.save();
    const heldAtSave = holdings(first.state());
    await first.stop();

    payBoth(world);
    const { platform } = standInPlatform();
    const { connection } = await openConnection(world.standIn, {}, {}, platform);
    const umbra = await restoreUmbraWallet(connection, saved);
    const second = await startRestored(connection, umbra);
    await until(() => second.state().shielded.balances[TOKEN] === 105n && second.state().isSynced);
    expect(second.state().unshielded.pendingCoins).toHaveLength(1);
    expect(second.state().dust.pendingCoins).toHaveLength(1);
    expect(holdings(second.state()).night).toBe((heldAtSave.night ?? 0n) + 30n);

    await second.facade.revert(recipe satisfies BalancingRecipe);
    await until(
      () => second.state().unshielded.pendingCoins.length === 0 && second.state().dust.pendingCoins.length === 0,
    );
    expect(holdings(second.state())).toEqual({ night: 100n, token: 105n, dustCoins: 1 });
  });

  it('should save while a pass runs, go on with it after, and be saved again once restored', async () => {
    const world = await startWorld();
    const wallet = await startNew(world.connection);
    const before = holdings(wallet.state());
    const asked = { count: 0 };
    const answers = Promise.withResolvers<void>();
    world.areas.shielded.intercept = async ({ path }, answer) => {
      if (!path.includes('query')) return answer;
      asked.count += 1;
      await answers.promise;
      return answer;
    };
    payBoth(world);
    await until(() => asked.count > 0);
    const saved = await wallet.save();
    expect(asked.count).toBe(1);
    expect(holdings(wallet.state())).toMatchObject({ token: before.token });
    answers.resolve();
    await until(() => wallet.state().shielded.balances[TOKEN] === 105n && wallet.state().isSynced);
    await wallet.stop();

    const { connection } = await openConnection(world.standIn, {}, {}, world.connection.platform);
    const restored = await startRestored(connection, await restoreUmbraWallet(connection, saved));
    await until(() => restored.state().shielded.balances[TOKEN] === 105n && restored.state().isSynced);
    const again = await restored.save();
    await restored.stop();

    const next = await openConnection(world.standIn, {}, {}, world.connection.platform);
    const last = await startRestored(next.connection, await restoreUmbraWallet(next.connection, again));
    expect(holdings(last.state())).toEqual(holdings(restored.state()));
  });

  it('should end the connection when UmbraDB has another block at the height of the save', async () => {
    const world = await startWorld();
    const first = await startNew(world.connection);
    const saved = await first.save();
    await first.stop();
    const { connection } = await openConnection(world.standIn, {}, {}, world.connection.platform);
    const umbra = await restoreUmbraWallet(connection, saved);
    world.standIn.umbradb.fault(/manifest/, {
      kind: 'edit',
      edit: (text) => text.replaceAll(world.chain.last.hash, hash32('another block')),
    });
    const { save: _save, history: _history, ...factories } = umbra;
    const facade = await WalletFacade.init({ configuration: configurationOf(), ...factories, ...withoutServers });
    stopLater(() => facade.stop());
    await facade.start({ shielded: SEED, unshielded: SEED, dust: SEED });
    await until(() => connection.ended !== undefined);
    expect(connection.ended?.code).toBe('wrong-chain');
  });

  it('should hold NIGHT and Dust, pay a fee, and ask nothing shielded without the shielded part', async () => {
    const passes: PassReport[] = [];
    const world = await startWorld({ options: { shielded: false, onPass: (pass) => void passes.push(pass) } });
    const wallet = await startNew(world.connection);
    expect(holdings(wallet.state())).toEqual({ night: 70n, token: undefined, dustCoins: 1 });
    expect(wallet.state().shielded.totalCoins).toEqual([]);
    expect(passes).toMatchObject([{ area: 'dust', reason: 'first', outcome: 'taken' }]);

    payBoth(world);
    await until(() => wallet.state().unshielded.balances[NIGHT] === 100n && wallet.state().isSynced);
    const receiverAddress = await wallet.facade.unshielded.getAddress();
    const recipe = await wallet.facade.transferTransaction(
      [{ type: 'unshielded', outputs: [{ amount: 10n, type: NIGHT, receiverAddress }] }],
      { ttl: new Date(world.chain.last.timeMs + HOUR_MS) },
    );
    await until(() => wallet.state().dust.pendingCoins.length === 1);
    await wallet.facade.revert(recipe satisfies BalancingRecipe);
    await until(() => wallet.state().dust.pendingCoins.length === 0);
    expect(holdings(wallet.state())).toEqual({ night: 100n, token: undefined, dustCoins: 1 });
    expect(world.standIn.umbradb.requestsOf(/^\/shielded\//)).toEqual([]);
  });

  it('should read disconnected without the shielded part when the connection ended', async () => {
    const world = await startWorld({ options: { shielded: false } });
    const wallet = await startNew(world.connection);
    expect(wallet.state().shielded.progress.isConnected).toBe(true);
    world.connection.end(new ConnectError('wrong-chain', 'another chain'));
    await until(() => !wallet.state().shielded.progress.isConnected && !wallet.state().isSynced);
  });

  it('should have the shielded address of its keys without the shielded part', async () => {
    const world = await startWorld();
    const whole = await startNew(world.connection);
    const { connection } = await openConnection(world.standIn, { shielded: false }, {}, world.connection.platform);
    const wallet = await startNew(connection);
    expect(await wallet.facade.shielded.getAddress()).toEqual(await whole.facade.shielded.getAddress());
  });

  it('should be neither saved nor restored without the shielded part', async () => {
    const world = await startWorld();
    const saved = await (await startNew(world.connection)).save();
    const { connection } = await openConnection(world.standIn, { shielded: false }, {}, world.connection.platform);
    await expect(restoreUmbraWallet(connection, saved)).rejects.toBeInstanceOf(RangeError);
    const wallet = await startNew(connection);
    await expect(wallet.save()).rejects.toBeInstanceOf(NothingToSaveError);
    // The refusal leaves the wallet as it was: what comes next still reaches it.
    payBoth(world);
    await until(() => wallet.state().unshielded.balances[NIGHT] === 100n && wallet.state().isSynced);
  });

  it('should give the facade the newest block both modules serve', async () => {
    const world = await startWorld();
    const fetch = await umbraWallet(world.connection).fetchBlockData({ ...configurationOf(), forks });
    const { height, hash, timestamp } = await fetch();
    expect({ height, hash }).toEqual({ height: world.chain.last.height, hash: world.chain.last.hash });
    expect(ledgerMs(timestamp.getTime())).toBe(ledgerMs(world.chain.last.timeMs));
  });

  it('should refuse to save before the facade built it', async () => {
    const world = await startWorld();
    const umbra = umbraWallet(world.connection);
    await expect(umbra.save()).rejects.toBeInstanceOf(NothingToSaveError);
  });

  it('should make each part once, for the chain its connection was checked against', async () => {
    const world = await startWorld();
    const umbra = umbraWallet(world.connection);
    const configuration = configurationOf();
    const make = (given: Partial<DefaultConfiguration>) => () => umbra.dust({ ...configuration, forks, ...given });
    expect(make({ networkId: 'preprod' })).toThrow('configured for preprod');
    expect(make({ forks: { v9: (forks.v9 + 1n) as typeof forks.v9 } })).toThrow('forks.v9');
    expect(make({})).not.toThrow();
    expect(make({})).toThrow('called once');
  });
});
