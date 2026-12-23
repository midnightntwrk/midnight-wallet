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
import type { StandInBlock } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { TOKEN } from '../support/shielded.js';
import { aWhile, followed, openConnection, startWorld, stopAll, tx, type World } from '../support/world.js';
import { type RunningShielded, startShielded } from '../support/wallets.js';

afterEach(stopAll);

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** A wallet with a coin of 100 for each payment it can make to itself. */
const started = async ({
  coins = 1,
  ...given
}: Parameters<typeof startWorld>[0] & { readonly coins?: number } = {}) => {
  const world = await startWorld(given);
  const part = await startShielded(world);
  Array.from({ length: coins }, () => part.ledger.receive(100n));
  part.port.give(part.ledger.pass(world.standIn.append()));
  await until(part.isSynced);
  return { world, part };
};

/** Pays the wallet itself, in a transaction that is valid so long after the last block. @returns What it waits for. */
const paid = async ({ world, part }: Pick<Paying, 'world' | 'part'>, ttlMs: number): Promise<readonly string[]> => {
  const known = new Set(part.core().state.pendingOutputs.keys());
  const outputs = [{ type: TOKEN, amount: 60n, receiverAddress: part.state().address }];
  await part.wallet.transferTransaction(outputs, new Date(world.chain.last.timeMs + ttlMs));
  const added = () => [...part.core().state.pendingOutputs.keys()].filter((commitment) => !known.has(commitment));
  await until(() => added().length === 2);
  return added();
};

interface Paying {
  readonly world: World;
  readonly part: RunningShielded;
}

/** The chain takes an output the wallet waits for. @returns The block with it. */
const included = (
  { world, part }: Paying,
  commitment: string,
  timeMs = world.chain.last.timeMs + 6_000,
): StandInBlock => {
  const [coin] = part.core().state.pendingOutputs.get(commitment) ?? [];
  if (coin === undefined) throw new Error('the wallet does not wait for this output');
  return world.standIn.append({
    timeMs,
    transactions: [tx('payment', { zswapOutputs: [part.ledger.receive(coin.value, coin)] })],
  });
};

const foundBy = ({ port }: Pick<RunningShielded, 'port'>): readonly string[] =>
  port.foundOutputs.map(({ commitment }) => commitment);

describe('an output the wallet waits for', () => {
  it('should go to the port once a followed block has it, and leave the state when a pass holds its coin', async () => {
    const { world, part } = await started();
    const [commitment = ''] = await paid({ world, part }, HOUR_MS);
    const [coin] = part.core().state.pendingOutputs.get(commitment) ?? [];
    const block = included({ world, part }, commitment);
    await until(() => part.port.foundOutputs.length > 0);
    expect(part.port.foundOutputs).toEqual([{ ...coin, position: 1, commitment }]);

    part.port.give(part.ledger.pass(block));
    await until(() => part.port.accepted.length === 2);
    expect(part.core().state.pendingOutputs.has(commitment)).toBe(false);
    expect(part.core().state.coins.size).toBe(2);

    world.standIn.append();
    await aWhile();
    expect(part.port.foundOutputs).toHaveLength(1);
  });

  it('should not be looked for among the outputs a contract owns', async () => {
    const { world, part } = await started();
    const [commitment = ''] = await paid({ world, part }, HOUR_MS);
    const output = { commitment, position: 1, contract: 'cc'.repeat(32) };
    const { height } = world.standIn.append({ transactions: [tx('a call', { zswapOutputs: [output] })] });
    await until(() => world.connection.blocks.height === height);
    await aWhile(50);
    expect(part.port.foundOutputs).toEqual([]);
  });

  it('should be given up with its own transaction, and leave those of a later one', async () => {
    const { world, part } = await started({ coins: 2 });
    await paid({ world, part }, MINUTE_MS);
    const later = await paid({ world, part }, 3 * HOUR_MS);
    const block = world.standIn.append({ timeMs: world.chain.last.timeMs + HOUR_MS });
    part.port.follow({ reached: block.height, waiting: false });
    await until(() => part.core().state.pendingOutputs.size === 2);
    expect([...part.core().state.pendingOutputs.keys()].sort()).toEqual([...later].sort());
    expect(part.state().pendingCoins).toHaveLength(2);
    expect(part.core().state.pendingSpends.size).toBe(1);
  });
});

describe('an output that comes while the wallet does not follow', () => {
  /** The wallet as it was saved, on a connection of its own. */
  const restored = async ({ world, part }: Paying) => {
    if (!world.standIn.umbradb.sockets.silent) await followed(world);
    const snapshot = await part.wallet.serializeState();
    const saved = await part.part.save([]);
    await world.connection.close();
    const from = world.chain.last.height;
    return {
      from,
      again: async (beforeStart: () => void = () => undefined) => {
        const { connection, lines } = await openConnection(world.standIn);
        beforeStart();
        const given = { ledger: part.ledger, snapshot, saved, connection };
        return { lines, connection, part: await startShielded(world, given) };
      },
    };
  };

  /** The ranges read for the blocks that were missed. */
  const missedReads = ({ standIn }: World) =>
    standIn.umbradb
      .requestsOf('/chain/blocks')
      .filter(({ query }) => query.get('skip') === 'empty')
      .map(({ query }) => [Number(query.get('from')), Number(query.get('to'))]);

  const append = (world: World, count: number): void =>
    void Array.from({ length: count }, () => world.standIn.append());

  it('should be found in the blocks since the save, which are read once', async () => {
    const paying = await started();
    const { world } = paying;
    const [commitment = ''] = await paid(paying, HOUR_MS);
    const { from, again } = await restored(paying);
    append(world, 5);
    included(paying, commitment);
    append(world, 300);
    const { part } = await again();
    await until(() => part.port.foundOutputs.length > 0);
    expect(foundBy(part)).toEqual([commitment]);
    const to = world.chain.last.height - 1;
    append(world, 1);
    await aWhile();
    expect(missedReads(world)).toEqual([[from + 1, to]]);
  });

  it('should be looked for from the first block the wallet had not followed when it was saved', async () => {
    const paying = await started();
    const { world } = paying;
    const [commitment = ''] = await paid(paying, HOUR_MS);
    await followed(world);
    world.standIn.umbradb.sockets.silent = true;
    const { height } = included(paying, commitment);
    const { again } = await restored(paying);
    world.standIn.umbradb.sockets.silent = false;
    append(world, 5);
    const { part } = await again();
    await until(() => part.port.foundOutputs.length > 0);
    expect(foundBy(part)).toEqual([commitment]);
    expect(missedReads(world)).toEqual([[height, world.chain.last.height - 1]]);
  });

  it('should be found although its transaction is over by now, and not be given up before', async () => {
    const paying = await started();
    const { world } = paying;
    const [commitment = ''] = await paid(paying, 10 * MINUTE_MS);
    const { again } = await restored(paying);
    included(paying, commitment);
    world.standIn.append({ timeMs: world.chain.last.timeMs + HOUR_MS });
    append(world, 3);
    const answered = Promise.withResolvers<void>();
    const { part } = await again(() => {
      world.standIn.umbradb.fault('/chain/blocks', { kind: 'slow', until: answered.promise });
    });
    part.port.follow({ reached: world.chain.last.height, waiting: false });
    await aWhile();
    expect(part.core().state.pendingOutputs.has(commitment)).toBe(true);
    // Nor by a pass of a block after its end, which cannot tell of it.
    const pass = part.ledger.pass(world.chain.last);
    part.port.give({ ...pass, coins: pass.coins.slice(0, 1) });
    await until(() => part.port.accepted.length === 1);
    expect(part.core().state.pendingOutputs.has(commitment)).toBe(true);
    expect(part.port.foundOutputs).toEqual([]);
    answered.resolve();
    await until(() => part.port.foundOutputs.length > 0);
    expect(foundBy(part)).toEqual([commitment]);
    await aWhile();
    expect(part.core().state.pendingOutputs.has(commitment)).toBe(true);
  });

  it.each([
    ['holds its coin', 2],
    ['cannot read it', 1],
  ])('should wait, once found after its end, for the next pass, which %s', async (_, coins) => {
    const paying = await started();
    const { world } = paying;
    const [commitment = ''] = await paid(paying, 10 * MINUTE_MS);
    const { again } = await restored(paying);
    included(paying, commitment);
    world.standIn.append({ timeMs: world.chain.last.timeMs + HOUR_MS });
    append(world, 3);
    const missed = Promise.withResolvers<void>();
    const { part } = await again(() => {
      world.standIn.umbradb.fault('/chain/blocks', { kind: 'slow', until: missed.promise });
    });
    const pass = part.ledger.pass(world.chain.last);
    part.port.give({ ...pass, coins: pass.coins.slice(0, 1) });
    await until(() => part.port.accepted.length === 1);

    const head = Promise.withResolvers<void>();
    world.standIn.node.fault('chain_getFinalizedHead', { kind: 'slow', until: head.promise });
    part.port.follow({ reached: world.chain.last.height, waiting: false });
    const { length } = world.standIn.node.calls;
    await until(() => world.standIn.node.calls.length > length);
    missed.resolve();
    await until(() => part.port.foundOutputs.length > 0);
    head.resolve();
    await aWhile();
    expect(part.core().state.pendingOutputs.has(commitment)).toBe(true);

    const next = part.ledger.pass(world.chain.last);
    part.port.give({ ...next, coins: next.coins.slice(0, coins) });
    await until(() => part.port.accepted.length === 2);
    expect(part.core().state.pendingOutputs.has(commitment)).toBe(false);
    expect(part.core().state.coins.size).toBe(coins);
  });

  it('should cost no request when the wallet waits for none', async () => {
    const paying = await started();
    const { again } = await restored(paying);
    append(paying.world, 5);
    const { part } = await again();
    part.port.follow({ reached: paying.world.chain.last.height, waiting: false });
    await until(part.isSynced);
    expect(missedReads(paying.world)).toEqual([]);
  });

  it('should be looked for no later than its transaction can be included', async () => {
    const paying = await started();
    const { world } = paying;
    await paid(paying, 10 * MINUTE_MS);
    const { from, again } = await restored(paying);
    append(world, 1_000);
    world.standIn.umbradb.limits.rangeHeights = 60;
    const { part, connection } = await again();
    part.port.follow({ reached: world.chain.last.height, waiting: false });
    await until(part.isSynced);
    // Ten minutes are a hundred blocks: two pages of sixty.
    expect(missedReads(world).map(([first]) => first)).toEqual([from + 1, from + 61]);
    expect(connection.blocks.height).toBe(world.chain.last.height);
    await until(() => part.core().state.pendingOutputs.size === 0);
  });

  it('should be read for again with the next block when the read fails, and hold the wallet back until then', async () => {
    const paying = await started({ options: { maxBehindBlocks: 2 } });
    const { world } = paying;
    const [commitment = ''] = await paid(paying, HOUR_MS);
    const { again } = await restored(paying);
    included(paying, commitment);
    append(world, 10);
    const { part, lines } = await again(() => {
      const answer = { status: 400, body: '{}' };
      world.standIn.umbradb.fault('/chain/blocks', { kind: 'answer', answer }, 1);
    });
    part.port.follow({ reached: world.chain.last.height, waiting: false });
    await until(() => part.state().progress.isConnected);
    await aWhile();
    expect(lines.filter((line) => line.startsWith('shielded: the outputs the wallet expects wait'))).toHaveLength(1);
    expect(part.port.foundOutputs).toEqual([]);
    expect(part.isSynced()).toBe(false);

    append(world, 1);
    await until(() => part.port.foundOutputs.length > 0);
    expect(foundBy(part)).toEqual([commitment]);
  });

  it('should be found after a gap the follower leaves out', async () => {
    const paying = await started();
    const { world, part } = paying;
    const [commitment = ''] = await paid(paying, HOUR_MS);
    world.standIn.umbradb.sockets.silent = true;
    included(paying, commitment);
    append(world, 300);
    world.standIn.umbradb.sockets.silent = false;
    append(world, 1);
    await until(() => part.port.foundOutputs.length > 0);
    expect(world.lines.some((line) => line.includes('are left out'))).toBe(true);
    expect(foundBy(part)).toEqual([commitment]);
  });

  it('should be found again when it was not read before the save', async () => {
    const paying = await started();
    const { world, part: first } = paying;
    const [commitment = ''] = await paid(paying, HOUR_MS);
    const { height } = included(paying, commitment);
    append(world, 3);
    await until(() => first.port.foundOutputs.length > 0 && world.connection.blocks.height === height + 3);
    const { again } = await restored(paying);
    append(world, 3);
    const { part } = await again();
    await until(() => part.port.foundOutputs.length > 0);
    expect(foundBy(part)).toEqual([commitment]);
  });
});
