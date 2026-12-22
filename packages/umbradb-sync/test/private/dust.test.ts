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
import { buildDust } from '../../src/private/build.js';
import { openTreeHash } from '../../src/private/kernel.js';
import type { DustPass } from '../../src/private/types.js';
import { onlyLoopback } from '../standin/index.js';
import { dustKey, openWorld, passed, type World } from './setup.js';
import { ledgerMs } from '../standin/chain.js';

onlyLoopback();

const key = dustKey();
const NIGHT = 5_000_000_000n;

/** The state a wallet would hold: it throws when its roots are not the manifest's. */
const stateOf = async (world: World, pass: DustPass): Promise<ReturnType<typeof buildDust>['state']> =>
  buildDust(await openTreeHash(world.context.platform), pass, key, []).state;

describe('a Dust coin spent', () => {
  it('is followed when its first spend and the next come between two passes', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    const sync = await world.openDust(key);
    expect((await passed(sync)).chains[0].spends).toEqual([]);
    world.append(3);
    const second = world.dust.spend(key, first);
    world.append(3);
    const third = world.dust.spend(key, second);
    world.append();
    const [chain] = (await passed(sync)).chains;
    expect(chain.first.nonce).toBe(first.coin.nonce);
    expect(chain.spends.map(({ created }) => created.nonce)).toEqual([second.coin.nonce, third.coin.nonce]);
    expect(chain.current.initialValue).toBe(third.coin.initialValue);
  });

  it('is found among several spends that begin as its nullifier does', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append(2);
    world.dust.strangerSpends(3, { key, coin: first });
    world.append();
    const second = world.dust.spend(key, first);
    world.dust.strangerSpends(2, { key, coin: first });
    world.append();
    world.dust.strangerSpends(1, { key, coin: second });
    world.append();
    const pass = await passed(await world.openDust(key));
    expect(pass.complete).toBe(true);
    const [chain] = pass.chains;
    expect(chain.spends).toHaveLength(1);
    expect(chain.current.nonce).toBe(second.coin.nonce);
    expect((await stateOf(world, pass)).utxos).toHaveLength(1);
  });

  it('stays the wallet’s when every spend that begins as its nullifier does is another’s', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    const sync = await world.openDust(key);
    await passed(sync);
    world.dust.strangers(600);
    world.dust.strangerSpends(2, { key, coin: first });
    world.append();
    const pass = await passed(sync);
    expect(pass).toMatchObject({ complete: true, chains: [{ settled: true, spends: [] }] });
  });

  it.each([
    ['a fee no coin holds', { fee: 2n ** 128n - 1n }],
    ['a time before the coin', { declaredAtMs: 1_000 }],
    ['the latest time an entry holds', { declaredAtMs: Number.MAX_SAFE_INTEGER }],
  ])('stays the wallet’s when another’s spend that begins as its nullifier does has %s', async (_, values) => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    world.dust.strangerSpends(1, { key, coin: first }, values);
    const second = world.dust.spend(key, first);
    world.dust.strangerSpends(1, { key, coin: second }, values);
    world.append();
    const pass = await passed(await world.openDust(key));
    expect(pass).toMatchObject({ complete: true, chains: [{ settled: true, current: { nonce: second.coin.nonce } }] });
    expect(pass.chains[0].spends).toHaveLength(1);
    expect((await stateOf(world, pass)).utxos).toHaveLength(1);
  });

  it('is told of by one accepted pass, and again after a refused one or in a restored state', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    const sync = await world.openDust(key);
    await passed(sync);
    const before = await sync.save();
    const second = world.dust.spend(key, first);
    world.append();
    const made = ({ chains }: DustPass): bigint[] => chains[0].spends.map(({ created }) => created.nonce);
    const refused = await sync.pass();
    expect(made(refused)).toEqual([second.coin.nonce]);
    await sync.reject(refused);
    expect(made(await passed(sync))).toEqual([second.coin.nonce]);
    expect(made(await passed(await world.openDust(key, before)))).toEqual([second.coin.nonce]);

    const restored = await world.openDust(key, await sync.save());
    const third = world.dust.spend(key, second);
    world.append();
    for (const each of [sync, restored]) {
      const pass = await passed(each);
      expect(made(pass)).toEqual([third.coin.nonce]);
      expect(pass.chains[0]).toMatchObject({
        first: { nonce: first.coin.nonce },
        current: { nonce: third.coin.nonce },
      });
      expect((await stateOf(world, pass)).utxos).toHaveLength(1);
    }
    world.append();
    expect(made(await passed(sync))).toEqual([]);
  });

  it('is shown unspent when the server leaves its spend out: the roots still fit', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    world.dust.spend(key, first, { listed: false });
    world.append();
    const pass = await passed(await world.openDust(key));
    expect(pass.chains[0]).toMatchObject({ settled: true, spends: [], current: { nonce: first.coin.nonce } });
    // The wallet would offer the coin, and the node would refuse its spend.
    expect((await stateOf(world, pass)).utxos.map(({ nonce }) => nonce)).toEqual([first.coin.nonce]);
  });

  it('keeps the heights its block lies between', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    world.dust.strangerSpends(1);
    world.append(2);
    world.dust.spend(key, first);
    world.dust.strangerSpends(4_094);
    world.append(2);
    world.dust.strangerSpends(1);
    world.append();
    const pass = await passed(await world.openDust(key));
    expect(pass.chains[0].spends[0]).toMatchObject({ fromHeight: 2, toHeight: 6 });
  });
});

describe('the group of a Dust coin', () => {
  it('is dropped by the pass after the one that read the coin’s spend', async () => {
    const world = await openWorld();
    const first = world.dust.register(dustKey(), { value: 5_000_000_000n });
    world.dust.strangers(300);
    world.append();
    const sync = await world.openDust(dustKey());
    expect([...(await passed(sync)).commitmentTree.groups.keys()].sort()).toEqual([0, 1]);
    world.dust.spend(dustKey(), first);
    world.append();
    await passed(sync);
    world.append();
    expect([...(await passed(sync)).commitmentTree.groups.keys()]).toEqual([1]);
  });
});

describe('the parameters of a spend', () => {
  it.each([2, 3])('are the ones of its block, with %d sets in one chunk of the spend file', async (sets) => {
    const world = await openWorld();
    let coins = [0, 1, 2].map(() => world.dust.register(key, { value: NIGHT }));
    world.dust.strangerSpends(1);
    world.append(5);
    const values: bigint[] = [];
    for (let set = 0; set < sets; set += 1) {
      if (set > 0) world.dust.changeParameters({ generationDecayRate: 8_267n * BigInt(set + 1) });
      world.append(4);
      coins = coins.map((coin, i) => (i === set ? world.dust.spend(key, coin) : coin));
      values.push(coins[set].coin.initialValue);
      world.append(4);
    }
    expect(new Set(values).size).toBe(sets);
    const pass = await passed(await world.openDust(key));
    expect(pass.complete).toBe(true);
    expect(pass.chains.map(({ spends }) => spends.length)).toEqual([1, 1, sets - 2]);
    expect(pass.chains.map(({ current }) => current.nonce)).toEqual(coins.map(({ coin }) => coin.nonce));
    expect(pass.parameters.generationDecayRate).toBe(8_267n * BigInt(sets));
    expect((await stateOf(world, pass)).utxos).toHaveLength(3);
  });

  it('are asked at the same heights whatever the wallet holds, and only once', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    world.dust.spend(key, first);
    world.append(4);
    world.dust.changeParameters({ generationDecayRate: 9_000n });
    world.append(4);
    const asked = (): string[] =>
      world.standIn.umbradb.requestsOf('/chain/parameters').map(({ query }) => query.get('height') ?? '');
    const own = await world.openDust(key);
    await passed(own);
    const byOwner = asked();
    expect(byOwner.length).toBeGreaterThan(2);
    await passed(await world.openDust(dustKey(9)));
    expect(asked().slice(byOwner.length).toSorted()).toEqual(byOwner.toSorted());
    const before = asked().length;
    world.append();
    await passed(own);
    expect(asked().slice(before)).toEqual([String(world.chain.last.height - 1)]);
  });

  it('fail the pass when they cannot be read', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    world.dust.spend(key, first);
    world.append();
    const sync = await world.openDust(key);
    const isBack = world.standIn.umbradb.fault('/chain/parameters', {
      kind: 'answer',
      answer: { status: 404, body: '' },
    });
    await expect(sync.pass()).rejects.toThrow();
    expect(sync.height).toBeUndefined();
    isBack();
    expect((await passed(sync)).chains[0].spends).toHaveLength(1);
  });
});

describe('a registration', () => {
  it('of another owner whose key begins alike is asked for three times, then reported', async () => {
    const world = await openWorld();
    world.dust.register(key, { value: NIGHT });
    world.dust.strangers(1, key);
    world.append();
    const sync = await world.openDust(key);
    for (let i = 0; i < 2; i += 1) {
      await expect(sync.pass()).rejects.toThrow('did not pass their check');
      world.append();
    }
    const pass = await passed(sync);
    expect(pass).toMatchObject({ complete: true, unreadable: 1, chains: [{ settled: true }] });
    expect((await stateOf(world, pass)).utxos).toHaveLength(1);
  });

  it('whose NIGHT is spent between two passes has the end of its Dust', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.dust.strangers(3);
    world.append();
    const sync = await world.openDust(key);
    await passed(sync);
    world.dust.end(first);
    world.append();
    const ended = await passed(sync);
    expect(ended.chains[0].generation.endedAtMs).toBe(ledgerMs(world.chain.last.timeMs));
    await stateOf(world, ended);
  });

  it('whose end is not the one its tree holds is left out of the state after three passes', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.dust.register(key, { value: NIGHT });
    world.append();
    const sync = await world.openDust(key);
    await passed(sync);
    world.dust.end(first, { loggedAtMs: world.chain.last.timeMs - 60_000 });
    world.append();
    await expect(sync.pass()).rejects.toThrow('did not pass their check');
    world.append();
    await expect(sync.pass()).rejects.toThrow('did not pass their check');
    world.append();
    const pass = await passed(sync);
    expect(pass).toMatchObject({ complete: true, unreadable: 1, chains: [{ settled: false }, { settled: true }] });
    expect((await stateOf(world, pass)).utxos).toHaveLength(1);
  });
});

describe('two groups of a chain that never pass their check', () => {
  it('refuse three passes together, and none after them', async () => {
    const world = await openWorld();
    const first = world.dust.register(key, { value: NIGHT });
    world.append();
    const sync = await world.openDust(key);
    await passed(sync);
    world.dust.strangers(255);
    world.dust.spend(key, first);
    world.dust.strangerSpends(255);
    world.dust.strangers(1);
    world.append();
    // The group of the next coin, and the one of the NIGHT output, which is asked for but not waited for before it.
    world.dust.tamper = ({ name, key: group }, record) =>
      (name === 'paths' && group === 1) || (name === 'generation-paths' && group === 0) ? record.toReversed() : record;
    for (let i = 0; i < 2; i += 1) {
      await expect(sync.pass()).rejects.toThrow('did not pass their check');
      world.append();
    }
    for (let i = 0; i < 3; i += 1) {
      expect(await passed(sync)).toMatchObject({ complete: true, unreadable: 1, chains: [{ settled: false }] });
      world.append();
    }
    world.dust.tamper = (_, record) => record;
    expect(await passed(sync)).toMatchObject({ unreadable: 0, chains: [{ settled: true, current: { seq: 1 } }] });
  });
});

describe('an era that starts', () => {
  it('refuses the pass it falls in, and the next one starts over', async () => {
    const world = await openWorld();
    world.dust.register(key, { value: NIGHT });
    world.append();
    const sync = await world.openDust(key);
    await passed(sync);
    world.append();
    let isStarted = false;
    world.dust.intercept = ({ path }, answer) => {
      if (path.includes('/query/') && !isStarted) {
        isStarted = true;
        world.dust.startEra();
        world.append();
        world.dust.restart();
        return {
          status: 410,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: 'era-changed', message: 'a new era', latest: { height: 3 } }),
        };
      }
      return answer;
    };
    await expect(sync.pass()).rejects.toMatchObject({ code: 'era-changed' });
    expect(sync.height).toBe(1);
    expect(await sync.probe()).toEqual({ height: 3, matched: true });

    const again = world.dust.register(key, { value: 7_000_000n });
    world.append();
    const pass = await passed(sync);
    expect(pass.eraFirstHeight).toBe(3);
    expect(pass.chains.map(({ first }) => first.nonce)).toEqual([again.coin.nonce]);
    await stateOf(world, pass);
  });
});
