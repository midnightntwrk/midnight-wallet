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
import { type UnprovenTransaction } from '@midnightntwrk/ledger-v9';
import { afterEach, describe, expect, it } from 'vitest';
import { openDustPort, openShieldedPort } from '../../src/ports/index.js';
import type { PrivateCallReport } from '../../src/private/types.js';
import { hash32, type NewBlock, type StandInBlock } from '../standin/index.js';
import type { StandInDustCoin } from '../standin/private/index.js';
import { until } from '../umbradb/setup.js';
import { HOUR_MS, PLENTY } from './support/paying.js';
import { TOKEN } from './support/shielded.js';
import {
  DUST_KEYS,
  historyOf,
  ledgerTransaction,
  type RunningShielded,
  SHIELDED_KEYS,
  startDust,
  startShielded,
  unbalanced,
} from './support/wallets.js';
import {
  appendWhole,
  aWhile,
  type GivenWorld,
  openConnection,
  type PrivateWorld,
  startPrivateWorld,
  stopAll,
  tx,
} from './support/world.js';
import type { UmbraConnection } from '../../src/wiring/types.js';
import { ledgerMs } from '../standin/chain.js';

afterEach(stopAll);

const { v9: shieldedKeys } = SHIELDED_KEYS;
const { v9: dustKey } = DUST_KEYS;

/** The options of a world, and the private calls its connection reports. */
const reporting = () => {
  const calls: PrivateCallReport[] = [];
  return { calls, options: { onPrivateCall: (call: PrivateCallReport) => void calls.push(call) } };
};

/** Adds a block and one after it, whose frame carries what the first added to the private areas. */
const appendTold = (world: PrivateWorld, block?: NewBlock): StandInBlock => {
  const appended = appendWhole(world, block);
  appendWhole(world);
  return appended;
};

/** An hour after the last block: Dust grows, and the chain's own time stays with blocks that register or spend. */
const anHourLater = ({ standIn, chain }: PrivateWorld) => standIn.append({ timeMs: chain.last.timeMs + HOUR_MS });

const append = (world: PrivateWorld, count: number): void =>
  void Array.from({ length: count }, () => appendWhole(world));

/** The server is away for seven blocks, and sends two more when it is back. */
const outage = async (
  world: PrivateWorld,
  { topics }: Pick<UmbraConnection, 'topics'>,
  isSynced: () => boolean,
): Promise<void> => {
  await world.standIn.umbradb.down();
  await until(() => !isSynced());
  append(world, 7);
  // Longer than the node's head is kept.
  await aWhile();
  await world.standIn.umbradb.up();
  await until(() => topics.connected);
  append(world, 2);
};

/** A wallet that is behind after three blocks. While a test runs nothing but a rise of its height tells it of one. */
const strict: Parameters<typeof startPrivateWorld>[1] = {
  options: { maxBehindBlocks: 2 },
  timing: { advanceMs: 600_000, silenceMs: 60_000, heightPollMs: 50 },
};

describe('a shielded wallet on a stand-in UmbraDB', () => {
  /** Saves the wallet and closes its connection. @returns What restores it on another one. */
  const savedOf = async (world: PrivateWorld, { wallet, part }: RunningShielded) => {
    const given = { openPort: openShieldedPort, snapshot: await wallet.serializeState(), saved: await part.save([]) };
    await world.connection.close();
    return async ({ options, timing }: GivenWorld = {}) => {
      const { platform } = world.connection;
      const opened = await openConnection(world.standIn, { privacyBlocks: '0 0', ...options }, timing, platform);
      return { opened, again: await startShielded({ ...world, ...opened }, given) };
    };
  };

  const started = async (options: Parameters<typeof startPrivateWorld>[1] = {}) => {
    const world = await startPrivateWorld(({ shielded }) => {
      shielded.strangers(20);
      shielded.receive(shieldedKeys, { value: 100n, type: TOKEN });
      shielded.strangers(3);
    }, options);
    const part = await startShielded(world, { openPort: openShieldedPort });
    await until(part.isSynced);
    return { world, part };
  };

  it('should find its coins at the first pass, and those of a later block at the pass after the match', async () => {
    const { calls, options } = reporting();
    const { world, part } = await started({ options });
    expect(part.state().balances[TOKEN]).toBe(100n);
    const afterFirst = calls.length;

    world.areas.shielded.strangers(5);
    const quiet = appendTold(world);
    await until(() => part.core().progress.appliedIndex === BigInt(quiet.height));
    expect(calls).toHaveLength(afterFirst);

    const { commitment, position } = world.areas.shielded.receive(shieldedKeys, { value: 5n, type: TOKEN });
    appendTold(world, { transactions: [tx('incoming', { zswapOutputs: [{ commitment, position }] })] });
    await until(() => part.state().balances[TOKEN] === 105n);
    expect(calls.length).toBeGreaterThan(afterFirst);
    await until(part.isSynced);
    const history = await historyOf(part, 1);
    expect(history.map(({ hash }) => hash)).toEqual([hash32('incoming')]);
  });

  /** The wallet pays itself 60 of its coin of 100. @returns What puts the payment on the chain. */
  const paid = async (world: PrivateWorld, part: RunningShielded) => {
    const ttl = new Date(world.chain.last.timeMs + HOUR_MS);
    const outputs = [{ type: TOKEN, amount: 60n, receiverAddress: part.state().address }];
    const payment = await part.wallet.transferTransaction(outputs, ttl);
    await until(() => part.core().state.pendingOutputs.size === 2);
    const [coin] = [...part.core().state.coins];
    const nullifier = coin === undefined ? '' : part.core().coinHashes[coin.nonce].nullifier;
    const expected = [...part.core().state.pendingOutputs.values()].map(([info]) => info);
    const identifiers = ledgerTransaction(payment).identifiers();
    const { shielded } = world.areas;
    return (hasCiphertext: (index: number) => boolean): void => {
      const zswapOutputs = expected.map((info, index) => {
        const { commitment, position } = shielded.receive(shieldedKeys, info, {
          ciphertext: hasCiphertext(index) ? shieldedKeys : false,
        });
        return { commitment, position };
      });
      shielded.nullifier(nullifier);
      const transactions = [tx('payment', { identifiers, zswapOutputs, zswapInputs: [{ nullifier }] })];
      appendTold(world, { transactions });
    };
  };

  it('should have the outputs of its own payment, one of which only its commitment tells of', async () => {
    const { world, part } = await started();
    const include = await paid(world, part);
    include((index) => index === 0);

    await until(() => part.core().state.pendingSpends.size === 0 && part.core().state.pendingOutputs.size === 0);
    await until(part.isSynced);
    expect(part.state().balances[TOKEN]).toBe(100n);
    expect([...part.core().state.coins].map(({ value }) => value).sort()).toEqual([40n, 60n]);
  });

  it('should not take a pass whose records are not the chain’s, and be in step once they are', async () => {
    const world = await startPrivateWorld(({ shielded }) => {
      shielded.receive(shieldedKeys, { value: 100n, type: TOKEN });
      shielded.strangers(300);
    });
    const { shielded } = world.areas;
    const { tamper } = shielded;
    shielded.tamper = ({ name }, record) => (name === 'paths' ? record.map((byte) => byte ^ 1) : record);
    const part = await startShielded(world, { openPort: openShieldedPort });
    await aWhile(400);
    expect(part.state().progress.isConnected).toBe(false);
    expect(part.state().balances[TOKEN]).toBeUndefined();

    shielded.tamper = tamper;
    await until(part.isSynced);
    expect(part.state().balances[TOKEN]).toBe(100n);
  });

  it('should read synced at once when it is restored, or its server comes back, many blocks later', async () => {
    const { world, part } = await started(strict);
    const reopen = await savedOf(world, part);
    append(world, 7);
    const { opened, again } = await reopen(strict);
    await until(again.isSynced, 2_000);

    await outage(world, opened.connection, again.isSynced);
    await until(again.isSynced, 2_000);
    expect(again.core().progress.appliedIndex).toBeGreaterThanOrEqual(BigInt(world.chain.last.height - 2));
  });

  it('should have an output that came while it was saved, which only its commitment tells of', async () => {
    const { world, part } = await started();
    const include = await paid(world, part);
    const reopen = await savedOf(world, part);
    include(() => false);
    append(world, 3);

    const { again } = await reopen();
    await until(() => again.core().state.pendingOutputs.size === 0);
    await until(again.isSynced);
    expect([...again.core().state.coins].map(({ value }) => value).sort()).toEqual([40n, 60n]);
  });

  it('should resume from its save without a pass, and make one when a block has something of it', async () => {
    const { world, part } = await started();
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save([]);
    await world.connection.close();
    world.areas.shielded.strangers(4);
    appendTold(world);

    const { calls, options } = reporting();
    const { connection } = await openConnection(world.standIn, options, {}, world.connection.platform);
    const again = await startShielded({ ...world, connection }, { openPort: openShieldedPort, snapshot, saved });
    await until(again.isSynced);
    await until(() => again.core().progress.appliedIndex === BigInt(world.chain.last.height));
    expect(again.state().balances[TOKEN]).toBe(100n);
    expect(calls).toHaveLength(0);

    world.areas.shielded.receive(shieldedKeys, { value: 7n, type: TOKEN });
    appendTold(world);
    await until(() => again.state().balances[TOKEN] === 107n);
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('a Dust wallet on a stand-in UmbraDB', () => {
  const started = async (options: Parameters<typeof startPrivateWorld>[1] = {}) => {
    const coins: StandInDustCoin[] = [];
    const world = await startPrivateWorld(({ dust }) => {
      dust.strangers(10);
      coins.push(dust.register(dustKey, { value: PLENTY }));
      dust.strangers(2);
    }, options);
    anHourLater(world);
    const part = await startDust(world, { openPort: openDustPort });
    await until(part.isSynced);
    return { world, part, coins };
  };

  /** The payment's Dust spends reach the chain, as the wallet declared them. */
  const confirmed = (world: PrivateWorld, transaction: UnprovenTransaction, coins: readonly StandInDustCoin[]) => {
    const actions = [...(transaction.intents?.values() ?? [])].flatMap(({ dustActions }) => dustActions ?? []);
    const [action] = actions;
    const [spend] = action?.spends ?? [];
    const [coin] = coins;
    if (action === undefined || spend === undefined || coin === undefined) throw new Error('nothing was spent');
    const next = world.areas.dust.spend(dustKey, coin, { fee: spend.vFee, declaredAtMs: action.ctime.getTime() });
    const identifiers = transaction.identifiers();
    return { next, fee: spend.vFee, block: appendTold(world, { transactions: [tx('paid', { identifiers })] }) };
  };

  it('should read synced at once when it is restored, or its server comes back, many blocks later', async () => {
    const { world, part } = await started(strict);
    const given = {
      openPort: openDustPort,
      snapshot: await part.wallet.serializeState(),
      saved: await part.part.save([]),
    };
    await world.connection.close();
    append(world, 7);
    const { platform } = world.connection;
    const opened = await openConnection(world.standIn, strict.options, strict.timing, platform);
    const again = await startDust({ ...world, ...opened }, given);
    await until(again.isSynced, 2_000);

    await outage(world, opened.connection, again.isSynced);
    await until(again.isSynced, 2_000);
    expect(again.core().progress.appliedIndex).toBeGreaterThanOrEqual(BigInt(world.chain.last.height - 2));
  });

  it('should pay a fee dated by its pass, and hold what is left once the spend is on chain', async () => {
    const { world, part, coins } = await started();
    const declared = world.chain.last.timeMs;
    const ttl = new Date(declared + HOUR_MS);
    const { transaction } = await part.wallet.balanceTransactions([unbalanced(ttl)], ttl);
    await until(() => part.core().pendingDust.length === 1);
    expect(part.core().pendingDust[0]?.declaredTime.getTime()).toBe(ledgerMs(declared));

    const { fee } = confirmed(world, ledgerTransaction(transaction), coins);
    await until(() => part.core().pendingDust.length === 0);
    await until(part.isSynced);
    const [held] = part.core().state.utxos;
    expect(held?.seq).toBe(1);
    expect(await historyOf(part, 1)).toMatchObject([{ hash: hash32('paid'), fees: fee }]);
  });

  it('should pay a second fee with the coin the first one left', async () => {
    const { world, part, coins } = await started();
    const pay = async (): Promise<UnprovenTransaction> => {
      const ttl = new Date(world.chain.last.timeMs + HOUR_MS);
      const { transaction } = await part.wallet.balanceTransactions([unbalanced(ttl)], ttl);
      return ledgerTransaction(transaction);
    };
    const { next } = confirmed(world, await pay(), coins);
    await until(() => part.core().state.utxos.some(({ seq }) => seq === 1) && part.isSynced());
    confirmed(world, await pay(), [next]);
    await until(() => part.core().state.utxos.some(({ seq }) => seq === 2) && part.isSynced());
    expect(part.core().pendingDust).toEqual([]);
  });

  it('should make one pass for a fee when the state it holds is too old for the TTL', async () => {
    const { calls, options } = reporting();
    const { world, part } = await started({ options });
    const afterFirst = calls.length;
    anHourLater(world);
    anHourLater(world);
    const newest = anHourLater(world);
    const ttl = new Date(newest.timeMs + 30 * 60_000);
    const { transaction } = await part.wallet.balanceTransactions([unbalanced(ttl)], ttl);
    const [intent] = [...(ledgerTransaction(transaction).intents?.values() ?? [])].filter(
      ({ dustActions }) => dustActions !== undefined,
    );
    expect(intent?.dustActions?.ctime.getTime()).toBe(ledgerMs(newest.timeMs));
    expect(calls.length).toBeGreaterThan(afterFirst);
  });
});
