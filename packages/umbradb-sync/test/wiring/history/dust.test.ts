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
import { afterEach, describe, expect, it } from 'vitest';
import type { DustSpend } from '../../../src/private/types.js';
import { hash32, type StandInBlock } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { OTHER } from '../../unshielded/setup.js';
import { HOUR_MS, later, MINUTE_MS, type Paying, payingWallet, PLENTY } from '../support/paying.js';
import { historyOf, ledgerTransaction, type RunningDust, startDust, unbalanced } from '../support/wallets.js';
import { aWhile, openConnection, stopAll, tx } from '../support/world.js';

afterEach(stopAll);

const entriesOf = async ({ history }: Pick<RunningDust, 'history'>) =>
  Object.fromEntries(
    (await history()).map(({ hash, dust, fees }) => [
      hash,
      { received: dust?.receivedUtxos.length ?? 0, spent: dust?.spentUtxos.length ?? 0, fees },
    ]),
  );

const settled = async (part: Pick<RunningDust, 'history'>, count: number) => {
  await historyOf(part, count);
  return entriesOf(part);
};

/** The wallet adds its fee to a payment. @returns The transaction it built. */
const built = async ({ world, part }: Pick<Paying, 'world' | 'part'>) => {
  const ttl = new Date(world.chain.last.timeMs + HOUR_MS);
  const { transaction } = await part.wallet.balanceTransactions([unbalanced(ttl)], ttl);
  return ledgerTransaction(transaction);
};

const passAt = async ({ part }: Pick<Paying, 'part'>, block: StandInBlock): Promise<void> => {
  const { length } = part.port.accepted;
  part.port.give(part.ledger.pass(block));
  await until(() => part.port.accepted.length === length + 1);
};

const sumOf = (spends: readonly DustSpend[]): bigint => spends.reduce((sum, { fee }) => sum + fee, 0n);

/** The lookups by identifier, the only request a tie makes. */
const lookups = ({ world }: Pick<Paying, 'world'>) =>
  world.asked('/chain/transaction').map(({ query }) => query.get('identifier'));

/** NIGHT whose Dust of an hour is more than half a fee and less than one: a fee takes two coins. */
const HALF = 18_000_000n;

describe('the Dust history of a running wallet', () => {
  it('should name the transaction that spent the wallet’s Dust, with the Dust it cost', async () => {
    const paying = await payingWallet();
    const transaction = await built(paying);
    const identifiers = transaction.identifiers();
    const spends = paying.part.ledger.confirm(transaction, paying.world.chain.last.height + 1);
    await passAt(paying, paying.world.standIn.append({ transactions: [tx('paid', { identifiers })] }));

    expect(await settled(paying.part, 1)).toEqual({ [hash32('paid')]: { received: 1, spent: 1, fees: sumOf(spends) } });
    expect(sumOf(spends)).toBeGreaterThan(0n);
    expect(lookups(paying)).toEqual([`0x${identifiers[0]}`]);
  });

  it('should give one fee, once, for a transaction with several Dust spends', async () => {
    const paying = await payingWallet({ nights: 2, value: HALF });
    const { part, world } = paying;
    const transaction = await built(paying);
    const spends = part.ledger.confirm(transaction, world.chain.last.height + 1);
    expect(spends).toHaveLength(2);
    const identifiers = transaction.identifiers();
    await passAt(paying, world.standIn.append({ transactions: [tx('both', { identifiers })] }));
    expect(await settled(part, 1)).toEqual({ [hash32('both')]: { received: 2, spent: 2, fees: sumOf(spends) } });
    expect(lookups(paying)).toHaveLength(1);
  });

  it('should name each of two transactions that spent one after another of a chain’s coins', async () => {
    const paying = await payingWallet();
    const { part, world } = paying;
    const pay = async (label: string) => {
      const transaction = await built(paying);
      part.ledger.confirm(transaction, world.chain.last.height + 1);
      const identifiers = transaction.identifiers();
      const block = world.standIn.append({
        timeMs: world.chain.last.timeMs + MINUTE_MS,
        transactions: [tx(label, { identifiers })],
      });
      world.areas.dust.set(block.height, part.ledger.names());
      await passAt(paying, block);
    };
    await pay('first');
    await settled(part, 1);
    await until(part.isSynced);
    await pay('second');
    expect(await settled(part, 2)).toMatchObject({ [hash32('first')]: { spent: 1 }, [hash32('second')]: { spent: 1 } });
    expect((await part.part.save([])).state.history).toEqual({ chains: [0], firstCoins: [], spends: [] });
  });

  it('should give no fee while a spend of the transaction is not confirmed yet', async () => {
    const paying = await payingWallet({ nights: 2, value: HALF });
    const { part, world } = paying;
    const transaction = await built(paying);
    const spends = part.ledger.confirm(transaction, world.chain.last.height + 1);
    const identifiers = transaction.identifiers();
    const block = world.standIn.append({ transactions: [tx('both', { identifiers })] });
    const whole = part.ledger.pass(block);
    // The follow-up coin of the second chain is not read yet.
    const chains = whole.chains.map((chain, index) =>
      index === 1 ? { ...chain, spends: [], current: chain.first, settled: false } : chain,
    );
    const build = part.port.build.bind(part.port);
    part.port.build = () => ({ state: part.core().state, notHeld: [] });
    part.port.give({ ...whole, chains, complete: false });
    await until(() => lookups(paying).length > 0);
    await aWhile();
    expect(await entriesOf(part)).toEqual({});

    part.port.build = build;
    await passAt(paying, later(world, MINUTE_MS));
    expect(await settled(part, 1)).toEqual({ [hash32('both')]: { received: 2, spent: 2, fees: sumOf(spends) } });
  });

  it('should name the transaction of a NIGHT output whose Dust the wallet receives', async () => {
    const paying = await payingWallet();
    const { part, world } = paying;
    const created = [part.ledger.night('arrives', PLENTY, world.chain.last.timeMs + 6_000, OTHER)];
    await passAt(paying, world.standIn.append({ transactions: [tx('arrives', { created })] }));
    expect(await settled(part, 1)).toEqual({ [hash32('arrives')]: { received: 1, spent: 0, fees: null } });
    expect(lookups(paying)).toEqual([]);
  });

  it('should have the arrivals of a pass that is applied while a transaction is looked up', async () => {
    const paying = await payingWallet();
    const { part, world } = paying;
    const transaction = await built(paying);
    const answered = Promise.withResolvers<void>();
    world.standIn.umbradb.fault('/chain/transaction', { kind: 'slow', until: answered.promise });
    part.ledger.confirm(transaction, world.chain.last.height + 1);
    const identifiers = transaction.identifiers();
    await passAt(paying, world.standIn.append({ transactions: [tx('paid', { identifiers })] }));
    await until(() => lookups(paying).length > 0);

    const created = [part.ledger.night('arrives', PLENTY, world.chain.last.timeMs + 6_000, OTHER)];
    await passAt(paying, world.standIn.append({ transactions: [tx('arrives', { created })] }));
    answered.resolve();
    expect(Object.keys(await settled(part, 2)).sort()).toEqual([hash32('arrives'), hash32('paid')].sort());
  });

  it('should have the first coin of a chain that was spent before the next pass', async () => {
    const paying = await payingWallet();
    const { part, world } = paying;
    const created = [part.ledger.night('arrives', PLENTY, world.chain.last.timeMs, OTHER)];
    world.standIn.append({ transactions: [tx('arrives', { created })] });
    // Another device with the same keys spent it: that has no entry, and the arrival has.
    const block = world.standIn.append({ transactions: [tx('elsewhere')] });
    part.ledger.spend(1, 0n, new Date(block.timeMs), block.height);
    await passAt(paying, block);
    expect(await settled(part, 1)).toMatchObject({ [hash32('arrives')]: { received: 1, spent: 0 } });
    expect(lookups(paying)).toEqual([]);
  });

  it('should have no entry for what the first pass brought, nor any request for it', async () => {
    const paying = await payingWallet();
    await aWhile();
    expect(await entriesOf(paying.part)).toEqual({});
    expect(lookups(paying)).toEqual([]);
  });

  it('should be empty when history is off', async () => {
    const paying = await payingWallet({ options: { history: false } });
    const transaction = await built(paying);
    paying.part.ledger.confirm(transaction, paying.world.chain.last.height + 1);
    const identifiers = transaction.identifiers();
    await passAt(paying, paying.world.standIn.append({ transactions: [tx('paid', { identifiers })] }));
    await aWhile();
    expect(await entriesOf(paying.part)).toEqual({});
    expect(lookups(paying)).toEqual([]);
  });
});

describe('a restored Dust history', () => {
  it('should take no transaction that has only some of the identifiers of the one built', async () => {
    const paying = await payingWallet();
    const { part, world } = paying;
    const transaction = await built(paying);
    const [identifier = ''] = transaction.identifiers();
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save([]);
    const other = hash32('the other half of what was built');
    const asBuilt = saved.state.built.map((one) => ({ ...one, identifiers: [identifier, other] }));

    const { connection } = await openConnection(world.standIn);
    const restored = { ...saved, state: { ...saved.state, built: asBuilt } };
    const again = await startDust(world, { ledger: part.ledger, snapshot, saved: restored, connection });
    part.ledger.confirm(transaction, world.chain.last.height + 1);
    const namesake = tx('a namesake', { identifiers: [identifier, hash32('another')] });
    again.port.give(part.ledger.pass(world.standIn.append({ transactions: [namesake] })));
    await until(() => lookups(paying).length > 0);
    await aWhile();
    expect(await entriesOf(again)).toEqual({});

    world.standIn.append({ transactions: [tx('the one', { identifiers: [other, identifier] })] });
    expect(await settled(again, 1)).toMatchObject({ [hash32('the one')]: { spent: 1 } });
  });

  it('should write the entry a crash left out between the pass and its lookup, with no new pass', async () => {
    const paying = await payingWallet();
    const { part, world } = paying;
    const transaction = await built(paying);
    const identifiers = transaction.identifiers();
    const refused = { status: 400, body: '{}' };
    const end = world.standIn.umbradb.fault('/chain/transaction', { kind: 'answer', answer: refused });
    const spends = part.ledger.confirm(transaction, world.chain.last.height + 1);
    await passAt(paying, world.standIn.append({ transactions: [tx('paid', { identifiers })] }));
    await until(() => world.lines.some((line) => line.startsWith('dust: history waits')));
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save([]);
    await world.connection.close();
    end();

    const { connection } = await openConnection(world.standIn);
    const again = await startDust(world, { ledger: part.ledger, snapshot, saved, connection });
    expect(await settled(again, 1)).toEqual({ [hash32('paid')]: { received: 1, spent: 1, fees: sumOf(spends) } });
    expect(again.port.accepted).toHaveLength(0);
  });

  it('should name the transaction the wallet built before the save, once its spend is confirmed', async () => {
    const paying = await payingWallet();
    const { part, world } = paying;
    const transaction = await built(paying);
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save([]);
    expect(saved.state.built).toHaveLength(1);

    const { connection } = await openConnection(world.standIn);
    const again = await startDust(world, { ledger: part.ledger, snapshot, saved, connection });
    const spends = part.ledger.confirm(transaction, world.chain.last.height + 1);
    const block = world.standIn.append({ transactions: [tx('paid', { identifiers: transaction.identifiers() })] });
    again.port.give(part.ledger.pass(block));
    expect(await settled(again, 1)).toEqual({ [hash32('paid')]: { received: 1, spent: 1, fees: sumOf(spends) } });
  });
});
