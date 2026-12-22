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
import { describe, expect, it } from 'vitest';
import { buildDust, buildShielded } from '../../src/private/build.js';
import { openTreeHash } from '../../src/private/kernel.js';
import type { AreaSync, DustPass, PrivateCallReport, ShieldedPass, WaitsFor } from '../../src/private/types.js';
import { onlyLoopback } from '../standin/index.js';
import { dustKey, openWorld, passed, type World, zswapKeys } from './setup.js';

onlyLoopback();

const NIGHT = 5_000_000_000n;

/** The owner of seed 1 gets `coins` shielded coins, each in a group of its own, and spends every third. */
const spreadCoins = (world: World, coins: number): void => {
  for (let i = 0; i < coins; i += 1) {
    world.shielded.strangers(255);
    const coin = world.shielded.receive(zswapKeys(), { value: BigInt(i) });
    if (i % 3 === 0) world.shielded.spend(coin);
  }
  world.shielded.strangers(7);
  world.append();
};

/** The owner of seed 1 gets `chains` registrations, each in groups of its own, and spends every second one's Dust. */
const spreadDust = (world: World, chains: number): void => {
  const registered = Array.from({ length: chains }, () => {
    world.dust.strangers(255);
    return world.dust.register(dustKey(), { value: NIGHT });
  });
  world.append();
  for (const [i, first] of registered.entries()) {
    world.dust.strangerSpends(255);
    if (i % 2 === 0) world.dust.spend(dustKey(), first);
  }
  world.append();
};

const shapeOf = ({ area, table, requests, bytesUp, bytesDown }: PrivateCallReport): unknown => ({
  area,
  table,
  requests,
  bytesUp,
  bytesDown,
});

/** Passes until one is complete, each at a height of its own. */
const passesTo = async <Pass extends { readonly complete: boolean }>(
  world: World,
  sync: { pass(): Promise<Pass>; accept(pass: Pass): void },
): Promise<readonly Pass[]> => {
  const passes = [await passed(sync)];
  while (!passes[passes.length - 1].complete) {
    if (passes.length > 20) throw new Error('the wallet does not complete');
    // Every height changes the group each tree still fills.
    world.shielded.strangers(1);
    world.dust.strangers(1);
    world.append();
    passes.push(await passed(sync));
  }
  return passes;
};

/** The passes made at one height, while a record waits for room in a call. */
const passesHere = async <Pass>(sync: {
  readonly waitsFor: WaitsFor;
  pass(): Promise<Pass>;
  accept(pass: Pass): void;
}): Promise<readonly Pass[]> => {
  const passes: Pass[] = [];
  while (sync.waitsFor === 'room') {
    if (passes.length > 8) throw new Error('the wallet does not complete');
    passes.push(await passed(sync));
  }
  return passes;
};

describe('more to read than a call holds', () => {
  it('waits for the next passes, and every coin of a shielded wallet comes in a bounded number of them', async () => {
    const world = await openWorld({ requestsPerTable: 4 });
    spreadCoins(world, 12);
    const sync = await world.openShielded(zswapKeys());
    const passes = await passesTo(world, sync);
    // Twelve rows of records at four a call; the paths keep up, at three beside the group still filling.
    const kinds = passes.map(({ coins }) => coins.map(({ value, status }) => [Number(value), status.kind]));
    const spent = [0, 3, 6, 9];
    expect(passes).toHaveLength(3);
    expect(kinds.flat().filter(([, kind]) => kind === 'spent')).toEqual(spent.map((value) => [value, 'spent']));
    expect(kinds[2].filter(([, kind]) => kind !== 'spent')).toEqual(
      [1, 2, 4, 5, 7, 8, 10, 11].map((value) => [value, 'unspent']),
    );
    const hash = await openTreeHash(world.context.platform);
    for (const pass of passes) buildShielded(hash, pass, zswapKeys());
    expect(world.calls.every(({ requests }) => requests === 4)).toBe(true);
  });

  it('asks for the first coins first, and never twice for a record that passed', async () => {
    const world = await openWorld({ requestsPerTable: 4 });
    spreadCoins(world, 12);
    const read: string[] = [];
    const own = new Set(Array.from({ length: 12 }, (_, i) => 256 * i + 255));
    world.shielded.tamper = ({ name, key }, record) => {
      if (name === 'commitments' && own.has(key)) read.push(String(key));
      return record;
    };
    await passesTo(world, await world.openShielded(zswapKeys()));
    // Padding may fall on a row of the wallet's own; the first time each is read is what the queue decides.
    const firsts = [...new Set(read)].map(Number);
    for (let i = 0; i < 12; i += 4) {
      const asked = firsts.slice(i, i + 4).toSorted((a, b) => a - b);
      expect(asked).toEqual([0, 1, 2, 3].map((j) => 256 * (i + j) + 255));
    }
  });

  it('is read in the order it came, though every pass brings more', async () => {
    const world = await openWorld({ requestsPerTable: 4 });
    const sync = await world.openShielded(zswapKeys());
    // So that a group is always filling: it has the first of the four places for paths.
    world.shielded.strangers(1);
    let added = 0;
    const add = (coins: number): void => {
      for (let i = 0; i < coins; i += 1) {
        world.shielded.receive(zswapKeys(), { value: BigInt((added += 1)) });
        world.shielded.strangers(255);
      }
      world.append();
    };
    add(8);
    for (const pass of [1, 2, 3, 4]) {
      const { coins } = await passed(sync);
      expect(coins.map(({ value }) => value)).toEqual(Array.from({ length: 4 * pass }, (_, i) => BigInt(i + 1)));
      const isWhole = coins.map(({ status }) => status.kind === 'unspent');
      expect(isWhole).toEqual(coins.map((_, i) => i < 3 * pass));
      add(4);
    }
  });

  it('is read in the order it came for spends too', async () => {
    const world = await openWorld({ requestsPerTable: 4 });
    const coins = [5n, 6n].map((value) => world.shielded.receive(zswapKeys(), { value }));
    world.append();
    const sync = await world.openShielded(zswapKeys());
    await passed(sync);
    const kinds = [];
    for (const { nullifier } of [coins[0], coins[1], coins[1]]) {
      // Four spends of others that begin as the coin's would, each in a row of its own: as many as a call reads.
      for (let i = 0; i < 4; i += 1) {
        world.shielded.nullifier(nullifier.slice(0, 14) + 'ab'.repeat(25), i);
        for (let j = 0; j < 255; j += 1) world.shielded.nullifier('cd'.repeat(32));
      }
      world.append();
      kinds.push((await passed(sync)).coins.map(({ status }) => status.kind));
    }
    expect(kinds).toEqual([
      ['held-back', 'unspent'],
      ['unspent', 'held-back'],
      ['unspent', 'held-back'],
    ]);
  });

  it.each(['shielded', 'dust'] as const)(
    'is read at the same %s height, without reading a file again',
    async (name) => {
      const world = await openWorld({ requestsPerTable: 4 });
      if (name === 'shielded') spreadCoins(world, 12);
      else spreadDust(world, 10);
      const asked: string[] = [];
      world[name].intercept = ({ path }, answer) => {
        asked.push(path.split('/')[1] ?? path);
        return answer;
      };
      const opened = name === 'shielded' ? await world.openShielded(zswapKeys()) : await world.openDust(dustKey());
      // Type cast required because: a sync takes back only its own passes, and this test gives it no other.
      const sync = opened as AreaSync<ShieldedPass | DustPass>;
      const first = await passed(sync);
      expect(asked).toContain('file');
      asked.length = 0;
      const passes = [first, ...(await passesHere(sync))];
      expect(passes.length).toBeGreaterThan(2);
      expect(new Set(passes.map(({ height }) => height))).toEqual(new Set([first.height]));
      expect(passes.map(({ complete }) => complete)).toEqual(passes.map((pass) => pass === passes.at(-1)));
      expect(sync.waitsFor).toBe('nothing');
      // The manifest, and no other call than the first pass sent.
      expect(asked).toEqual(passes.slice(1).flatMap(() => ['manifest', 'query', 'query', 'query']));
      const shapes = world.calls.map(shapeOf);
      expect(shapes).toEqual(passes.flatMap(() => shapes.slice(0, 3)));
    },
  );

  it('counts one clean read of a nullifier at a height, however many passes are made there', async () => {
    const world = await openWorld({ requestsPerTable: 2 });
    const coins = Array.from({ length: 5 }, (_, i) => {
      const coin = world.shielded.receive(zswapKeys(), { value: BigInt(i) });
      world.shielded.strangers(255);
      return coin;
    });
    world.shielded.nullifier(coins[0].nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.append();
    const sync = await world.openShielded(zswapKeys());
    await passed(sync);
    const kinds = (pass: ShieldedPass | undefined): unknown => pass?.coins.map(({ status }) => status.kind);
    const unspent = coins.map(() => 'unspent');
    expect(kinds((await passesHere(sync)).at(-1))).toEqual(['held-back', ...unspent.slice(1)]);
    expect(sync.waitsFor).toBe('height');
    world.append();
    expect(kinds(await passed(sync))).toEqual(unspent);
    expect(sync.waitsFor).toBe('nothing');
  });

  it('is not over while a first Dust coin waits for the groups that prove it', async () => {
    const world = await openWorld({ requestsPerTable: 4 });
    const registered = Array.from({ length: 4 }, () => {
      world.dust.strangers(255);
      return world.dust.register(dustKey(), { value: NIGHT });
    });
    world.append();
    for (const first of registered) {
      world.dust.strangerSpends(255);
      world.dust.spend(dustKey(), first);
    }
    world.dust.strangers(1);
    world.append();
    const passes = await passesTo(world, await world.openDust(dustKey()));
    expect(passes.at(-1)?.chains.map(({ settled, current }) => [settled, current.seq])).toEqual(
      registered.map(() => [true, 1]),
    );
  });

  it('leaves the Dust chains concerned out of the state until all of them are read', async () => {
    const world = await openWorld({ requestsPerTable: 4 });
    spreadDust(world, 10);
    const sync = await world.openDust(dustKey());
    const passes = await passesTo(world, sync);
    expect(passes.length).toBeLessThanOrEqual(8);
    const hash = await openTreeHash(world.context.platform);
    const held = passes.map((pass) => buildDust(hash, pass, dustKey(), []).state.utxos.length);
    expect(held).toEqual(held.toSorted((a, b) => a - b));
    expect(held.at(-1)).toBe(10);
    const spends = passes.flatMap(({ chains }) =>
      chains.flatMap((chain) => chain.spends.map(() => chain.generationIndex)),
    );
    expect(spends.toSorted((a, b) => a - b)).toEqual([0, 2, 4, 6, 8].map((i) => 256 * i + 255));
  });

  it('is asked of each table in equal parts when several tables share a call', async () => {
    const world = await openWorld({ areas: { tables: { commitments: 3, paths: 2 } } });
    spreadCoins(world, 3);
    const pass = await passed(await world.openShielded(zswapKeys()));
    expect(pass.complete).toBe(true);
    // ⌈32 / 3⌉ requests to each of three tables, ⌈32 / 2⌉ to each of two.
    expect(world.calls.map(({ table, requests }) => [table, requests])).toEqual([
      ['commitments', 33],
      ['nullifiers', 32],
      ['paths', 32],
    ]);
    buildShielded(await openTreeHash(world.context.platform), pass, zswapKeys());
  });

  it('goes on when a table is laid out anew', async () => {
    const world = await openWorld();
    spreadCoins(world, 3);
    spreadDust(world, 3);
    const [shielded, dust] = [await world.openShielded(zswapKeys()), await world.openDust(dustKey())];
    await passed(shielded);
    await passed(dust);
    world.shielded.splitInto('commitments', 2);
    world.shielded.splitInto('paths', 2);
    world.dust.splitInto('first-coins', 2);
    world.shielded.receive(zswapKeys(), { value: 77n });
    world.dust.register(dustKey(), { value: NIGHT });
    world.append();
    expect((await passed(shielded)).coins.at(-1)).toMatchObject({ value: 77n, status: { kind: 'unspent' } });
    expect(await passed(dust)).toMatchObject({ complete: true });
  });
});

describe('what the server sees of a pass', () => {
  it('is the same for an empty wallet and a full one, whatever they hold', async () => {
    const world = await openWorld();
    spreadCoins(world, 5);
    spreadDust(world, 5);
    // A connection reads the chain's first block once, before any wallet.
    await world.client.block(0, 'nothing');
    /** Every request of two passes: its route and the bytes sent. */
    const seenOf = async (seed: number): Promise<{ requests: unknown[]; calls: unknown[] }> => {
      const from = [world.standIn.umbradb.requests.length, world.calls.length];
      const shielded = await world.openShielded(zswapKeys(seed));
      const dust = await world.openDust(dustKey(seed));
      for (const sync of [shielded, dust] as const) {
        const pass = await (sync as typeof shielded).pass();
        (sync as typeof shielded).accept(pass);
      }
      const requests = world.standIn.umbradb.requests.slice(from[0]);
      return {
        requests: requests.map(({ method, path, headers, bodyBytes }) => [method, path, headers['range'], bodyBytes]),
        calls: world.calls.slice(from[1]).map(shapeOf),
      };
    };
    const full = await seenOf(1);
    const empty = await seenOf(9);
    expect(empty.calls).toEqual(full.calls);
    expect(empty.requests.toSorted()).toEqual(full.requests.toSorted());
    expect(full.calls.map((call) => (call as { table: string }).table)).toEqual([
      'commitments',
      'nullifiers',
      'paths',
      'first-coins',
      'paths',
      'generation-paths',
    ]);
  });
});
