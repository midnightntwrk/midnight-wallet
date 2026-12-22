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
import { Either } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotFacts } from '../../../src/wiring/save/snapshots.js';
import { hash32, type StandIn, StandInChain } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { ShieldedLedger } from '../support/shielded.js';
import { aWhile, openConnection, SEED, startWorld, stopAll, tx } from '../support/world.js';
import { historyOf, newStorage, type RunningShielded, startShielded } from '../support/wallets.js';

afterEach(stopAll);

/** What the wallet's history says of its shielded coins, by transaction. */
const entriesOf = async ({ history }: Pick<RunningShielded, 'history'>) =>
  Object.fromEntries(
    (await history()).map(({ hash, shielded, status, lifecycle, identifiers }) => [
      hash,
      {
        received: shielded?.receivedCoins.map(({ value }) => value) ?? [],
        spent: shielded?.spentCoins.map(({ value }) => value) ?? [],
        status,
        identifiers,
        height: 'finalizedBlock' in lifecycle ? lifecycle.finalizedBlock?.height : undefined,
      },
    ]),
  );

const settled = async (part: Pick<RunningShielded, 'history'>, count: number) => {
  await historyOf(part, count);
  return entriesOf(part);
};

/** The routes asked since a moment, each once. */
const askedSince = ({ umbradb }: StandIn, from: number): readonly string[] =>
  [...new Set(umbradb.requests.slice(from).map(({ path }) => path))].sort();

const PRIVATE_FREE = ['/chain/blocks'];

describe('the shielded history of a running wallet', () => {
  const running = async (options: Parameters<typeof startWorld>[0] = {}) => {
    const world = await startWorld(options);
    const part = await startShielded(world);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    return { world, part };
  };

  it('should name the transaction that brought a coin and the one that spent it, and ask nothing for them', async () => {
    const { world, part } = await running();
    const from = world.standIn.umbradb.requests.length;
    const incoming = world.standIn.append({
      transactions: [
        tx('somebody else’s', { zswapOutputs: [{ commitment: hash32('not ours'), position: 7 }] }),
        tx('incoming', { zswapOutputs: [part.ledger.receive(5n)], outcome: 'partial' }),
      ],
    });
    part.port.give(part.ledger.pass(incoming));
    await settled(part, 1);
    const height = world.chain.last.height + 1;
    const outgoing = world.standIn.append({
      transactions: [tx('outgoing', { zswapInputs: [part.ledger.spend(0, height)] })],
    });
    part.port.give(part.ledger.pass(outgoing));

    expect(await settled(part, 2)).toEqual({
      [hash32('incoming')]: {
        received: [5n],
        spent: [],
        status: 'PARTIAL_SUCCESS',
        identifiers: [hash32('identifier of incoming')],
        height: incoming.height,
      },
      [hash32('outgoing')]: {
        received: [],
        spent: [5n],
        status: 'SUCCESS',
        identifiers: [hash32('identifier of outgoing')],
        height: outgoing.height,
      },
    });
    expect(askedSince(world.standIn, from)).toEqual(PRIVATE_FREE);
    // An entry has the block's time as it is, its milliseconds included, whichever part writes it.
    const written = (await part.history()).find(({ hash }) => hash === hash32('incoming'));
    expect(written?.lifecycle).toMatchObject({ finalizedBlock: { timestamp: new Date(incoming.timeMs) } });
    expect(incoming.timeMs % 1000).not.toBe(0);
  });

  it('should have both movements of a coin received and spent in one pass', async () => {
    const { world, part } = await running();
    world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(5n)] })] });
    const height = world.chain.last.height + 1;
    const block = world.standIn.append({ transactions: [tx('out', { zswapInputs: [part.ledger.spend(0, height)] })] });
    part.port.give(part.ledger.pass(block));

    const entries = await settled(part, 2);
    expect(entries[hash32('in')]).toMatchObject({ received: [5n], spent: [], height: height - 1 });
    expect(entries[hash32('out')]).toMatchObject({ received: [], spent: [5n], height });
  });

  it('should be one entry for a transaction whose coins come with two passes', async () => {
    const { world, part } = await running();
    const zswapOutputs = [part.ledger.receive(5n), part.ledger.receive(7n)];
    const whole = part.ledger.pass(world.standIn.append({ transactions: [tx('both', { zswapOutputs })] }));
    // The second coin's record is not read yet.
    part.port.build = () => part.core().state;
    part.port.give({ ...whole, coins: whole.coins.slice(0, 1), complete: false });
    expect(await settled(part, 1)).toMatchObject({ [hash32('both')]: { received: [5n] } });

    part.port.build = (pass) => part.ledger.build(pass);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    await until(() => part.core().historyBacklog === undefined);
    await aWhile();
    expect(await entriesOf(part)).toMatchObject({ [hash32('both')]: { received: [5n, 7n] } });
  });

  it('should hold no more coins than the last pass had, however many the wallet had before', async () => {
    const { world, part } = await running();
    for (const position of [0, 1, 2]) {
      world.standIn.append({ transactions: [tx(`in ${position}`, { zswapOutputs: [part.ledger.receive(5n)] })] });
      const height = world.chain.last.height + 1;
      const zswapInputs = [part.ledger.spend(position, height)];
      part.port.give(
        part.ledger.pass(world.standIn.append({ transactions: [tx(`out ${position}`, { zswapInputs })] })),
      );
      await settled(part, 2 * position + 2);
    }
    const { history } = (await part.part.save([])).state;
    expect(history.received).toEqual([2]);
    expect(history.owed).toEqual([]);
    const entries = Object.values(await entriesOf(part));
    expect(entries.flatMap(({ received }) => received)).toHaveLength(3);
    expect(entries.flatMap(({ spent }) => spent)).toHaveLength(3);
  });

  it('should be one entry for a transaction that spends a coin and brings change', async () => {
    const { world, part } = await running();
    part.port.give(
      part.ledger.pass(world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(9n)] })] })),
    );
    await settled(part, 1);
    const height = world.chain.last.height + 1;
    const zswapInputs = [part.ledger.spend(0, height)];
    const zswapOutputs = [part.ledger.receive(4n)];
    part.port.give(
      part.ledger.pass(world.standIn.append({ transactions: [tx('pay', { zswapInputs, zswapOutputs })] })),
    );
    expect((await settled(part, 2))[hash32('pay')]).toMatchObject({ received: [4n], spent: [9n] });
  });

  it('should hold nothing of a pass the wallet refused, until a pass with the same coin is applied', async () => {
    const { world, part } = await running();
    const block = world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(5n)] })] });
    const pass = part.ledger.pass(block);
    part.port.give({ ...pass, tree: { ...pass.tree, root: 'ab'.repeat(32) } });
    await until(() => part.port.rejected.length === 1);
    await aWhile();
    expect(await entriesOf(part)).toEqual({});

    part.port.give(pass);
    expect(await settled(part, 1)).toMatchObject({ [hash32('in')]: { received: [5n] } });
  });

  it('should be empty when history is off, with the same balance', async () => {
    const { world, part } = await running({ options: { history: false } });
    part.port.give(
      part.ledger.pass(world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(5n)] })] })),
    );
    await until(() => part.core().state.coins.size === 1);
    await aWhile();
    expect(await entriesOf(part)).toEqual({});
  });

  it('should give more transactions than one update holds, each once', async () => {
    const { world, part } = await running();
    const transactions = Array.from({ length: 70 }, (_, index) =>
      tx(`in ${index}`, { zswapOutputs: [part.ledger.receive(BigInt(index + 1))] }),
    );
    part.port.give(part.ledger.pass(world.standIn.append({ transactions })));
    const entries = await settled(part, 70);
    expect(Object.values(entries).flatMap(({ received }) => received)).toHaveLength(70);
  });

  it('should leave out a movement of the session that no block has, and say so', async () => {
    const { world, part } = await running();
    part.ledger.receive(5n);
    part.port.give(part.ledger.pass(world.standIn.append({ transactions: [tx('without the output')] })));
    await until(() => world.lines.includes('shielded: 1 movements get no history entry: no block read holds them'));
    expect(await entriesOf(part)).toEqual({});
  });

  it('should wait for a block that cannot be read, and name the transaction once it can', async () => {
    const { world, part } = await running();
    const end = world.standIn.umbradb.fault('/chain/blocks', { kind: 'answer', answer: { status: 400, body: '{}' } });
    part.port.give(
      part.ledger.pass(world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(5n)] })] })),
    );
    await until(() => world.lines.some((line) => line.startsWith('shielded: history waits')));
    expect(await entriesOf(part)).toEqual({});
    expect(part.core().state.coins.size).toBe(1);
    end();
    expect(await settled(part, 1)).toMatchObject({ [hash32('in')]: { received: [5n] } });
  });
});

describe('shielded movements from before the session', () => {
  /**
   * A chain of four days with a coin received on the first, one in the last second of the third, and the first spent on
   * the fourth.
   */
  const oldChain = () => {
    const chain = new StandInChain({ timeMs: Date.UTC(2026, 10, 1, 1) });
    const ledger = new ShieldedLedger(SEED, chain.at(0).timeMs);
    // A block time carries milliseconds; the days of the date map begin at whole seconds.
    const day = (number: number, hour: number) => Date.UTC(2026, 10, 1 + number, hour) + 1;
    const lastSecondOf = (number: number) => day(number + 1, 0) - 64;
    chain.append({ timeMs: day(0, 5), transactions: [tx('day 0', { zswapOutputs: [ledger.receive(5n)] })] });
    chain.append({ timeMs: day(0, 6) });
    ledger.newDay();
    chain.append({ timeMs: day(1, 0), transactions: [tx('not ours')] });
    ledger.newDay();
    chain.append({ timeMs: lastSecondOf(2), transactions: [tx('day 2', { zswapOutputs: [ledger.receive(7n)] })] });
    ledger.newDay();
    chain.append({ timeMs: day(3, 0), transactions: [tx('day 3', { zswapInputs: [ledger.spend(0, 5)] })] });
    chain.append({ timeMs: day(3, 1) });
    return { chain, ledger };
  };

  it('should get no entry by default, and no request', async () => {
    const { chain, ledger } = oldChain();
    const world = await startWorld({ chain });
    const from = world.standIn.umbradb.requests.length;
    const part = await startShielded(world, { ledger });
    part.port.give(ledger.pass(chain.last));
    await until(part.isSynced);
    await aWhile();
    expect(await entriesOf(part)).toEqual({});
    expect(askedSince(world.standIn, from).filter((path) => path !== '/chain/blocks')).toEqual([]);
    expect(world.lines.filter((line) => line.includes('movements'))).toEqual([
      'shielded: 3 movements are from before the session, which historyBeforeSession leaves out',
    ]);
  });

  it('should get their entries from whole days when they are asked for', async () => {
    const { chain, ledger } = oldChain();
    const world = await startWorld({ chain, options: { historyBeforeSession: true } });
    const part = await startShielded(world, { ledger });
    part.port.give(ledger.pass(chain.last));

    expect(await settled(part, 3)).toMatchObject({
      [hash32('day 0')]: { received: [5n], height: 1 },
      [hash32('day 2')]: { received: [7n], height: 4 },
      [hash32('day 3')]: { spent: [5n], height: 5 },
    });
    const pages = world.standIn.umbradb
      .requestsOf('/chain/blocks')
      .filter(({ query }) => query.get('skip') === 'empty')
      .map(({ query }) => [query.get('from'), query.get('to')]);
    expect(pages).toEqual([
      ['0', '2'],
      ['4', '4'],
      ['5', '6'],
    ]);
  });

  it('should come in pages when a day is more than one answer', async () => {
    const { chain, ledger } = oldChain();
    const world = await startWorld({ chain, options: { historyBeforeSession: true } });
    world.standIn.umbradb.limits.rangeHeights = 1;
    const part = await startShielded(world, { ledger });
    part.port.give(ledger.pass(chain.last));
    expect(Object.keys(await settled(part, 3))).toHaveLength(3);
  });
});

describe('a restored shielded history', () => {
  it('should write the entry a crash left out between the pass and its history, with no new pass', async () => {
    const world = await startWorld({ chain: new StandInChain({ timeMs: Date.UTC(2026, 10, 1, 1) }) });
    const { chain } = world;
    const part = await startShielded(world);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    world.standIn.umbradb.fault('/chain/blocks', { kind: 'answer', answer: { status: 400, body: '{}' } });
    part.port.give(
      part.ledger.pass(world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(5n)] })] })),
    );
    await until(() => part.core().state.coins.size === 1);
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save([]);
    expect(await entriesOf(part)).toEqual({});
    await stopAll();

    // The wallet comes back 700 blocks later: the block of the coin is none of the followed ones.
    Array.from({ length: 700 }, () => chain.append());
    const next = await startWorld({ chain });
    const again = await startShielded(next, { ledger: part.ledger, snapshot, saved });
    expect(again.core().state.coins.size).toBe(1);
    again.port.follow({ reached: chain.last.height, waiting: false });
    expect(await settled(again, 1)).toMatchObject({ [hash32('in')]: { received: [5n], height: 2 } });
    expect(again.port.accepted).toHaveLength(0);
  });

  it('should write an entry the SDK still owed at the save, from the details saved with it', async () => {
    const world = await startWorld();
    const storage = newStorage();
    storage.gotFinalized = () => Promise.reject(new Error('the disk is full'));
    const part = await startShielded(world, { storage });
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    part.port.give(
      part.ledger.pass(world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(5n)] })] })),
    );
    const owed = async () => Either.getOrThrow(snapshotFacts(await part.wallet.serializeState())).owed;
    await until(() => part.core().state.coins.size === 1);
    await aWhile();
    expect(await owed()).toEqual([hash32('in')]);
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save(await owed());
    expect(saved.state.directory.map(({ hash }) => hash)).toEqual([hash32('in')]);
    expect(saved.state.history.owed).toEqual([]);

    const { connection } = await openConnection(world.standIn);
    const again = await startShielded(world, { ledger: part.ledger, snapshot, saved, connection });
    expect(await settled(again, 1)).toMatchObject({ [hash32('in')]: { received: [5n] } });
  });

  it('should write nothing again that was written before the save', async () => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    part.port.give(
      part.ledger.pass(world.standIn.append({ transactions: [tx('in', { zswapOutputs: [part.ledger.receive(5n)] })] })),
    );
    await settled(part, 1);
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save([]);

    const { connection } = await openConnection(world.standIn);
    const again = await startShielded(world, { ledger: part.ledger, snapshot, saved, connection });
    again.port.give(part.ledger.pass(world.standIn.append()));
    await until(again.isSynced);
    await aWhile();
    expect(await entriesOf(again)).toEqual({});
  });
});
