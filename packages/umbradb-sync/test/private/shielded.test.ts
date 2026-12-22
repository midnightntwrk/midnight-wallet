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
import { buildShielded } from '../../src/private/build.js';
import { RecordCheckError, StateMismatchError } from '../../src/private/errors.js';
import { openTreeHash } from '../../src/private/kernel.js';
import type { ShieldedPass, ShieldedSync } from '../../src/private/types.js';
import { onlyLoopback } from '../standin/index.js';
import { openWorld, passed, type World, zswapKeys } from './setup.js';

onlyLoopback();

const statuses = ({ coins }: ShieldedPass): string[] => coins.map(({ status }) => status.kind);
const values = ({ coins }: ShieldedPass): bigint[] => coins.map(({ value }) => value);

/** A wallet with one coin, passed once. */
const withCoin = async (): Promise<{
  world: World;
  sync: ShieldedSync;
  coin: ReturnType<World['shielded']['receive']>;
}> => {
  const world = await openWorld();
  const coin = world.shielded.receive(zswapKeys(), { value: 5n });
  world.append();
  const sync = await world.openShielded(zswapKeys());
  expect(statuses(await passed(sync))).toEqual(['unspent']);
  return { world, sync, coin };
};

describe('a nullifier that begins as a coin’s does', () => {
  it('holds the coin back until two clean reads at two heights', async () => {
    const { world, sync, coin } = await withCoin();
    world.shielded.nullifier(coin.nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.append();
    const first = await passed(sync);
    expect(statuses(first)).toEqual(['held-back']);
    expect(first.complete).toBe(false);
    // Another pass at this height would say the same.
    expect(sync.waitsFor).toBe('height');
    world.append();
    const second = await passed(sync);
    expect(statuses(second)).toEqual(['unspent']);
    expect(second.complete).toBe(true);
    expect(sync.waitsFor).toBe('nothing');
  });

  it('does not count the clean read of a pass the wallet refused', async () => {
    const { world, sync, coin } = await withCoin();
    world.shielded.nullifier(coin.nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.append();
    await sync.reject(await sync.pass());
    world.append();
    expect(statuses(await passed(sync))).toEqual(['held-back']);
  });

  it('does not hide the coin’s own spend', async () => {
    const { world, sync, coin } = await withCoin();
    world.shielded.nullifier(coin.nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.shielded.spend(coin, { transactionIndex: 3 });
    world.append();
    const pass = await passed(sync);
    expect(pass.coins[0].status).toEqual({ kind: 'spent', height: 2, transactionIndex: 3, nullifierEntry: 1 });
    expect(pass.complete).toBe(true);
  });
});

describe('a coin that was spent', () => {
  it('is told of by one accepted pass, and again after a refused one or in a restored state', async () => {
    const { world, sync, coin } = await withCoin();
    const before = await sync.save();
    world.shielded.spend(coin);
    const brief = world.shielded.receive(zswapKeys(), { value: 6n });
    world.shielded.spend(brief);
    world.shielded.receive(zswapKeys(), { value: 7n });
    world.append();
    const refused = await sync.pass();
    // One of them came and went between the two passes.
    expect(statuses(refused)).toEqual(['spent', 'spent', 'unspent']);
    await sync.reject(refused);
    expect(statuses(await passed(sync))).toEqual(['spent', 'spent', 'unspent']);
    const restored = await world.openShielded(zswapKeys(), await sync.save());
    const older = await world.openShielded(zswapKeys(), before);
    expect(values(await passed(older))).toEqual([5n, 6n, 7n]);
    world.append();
    for (const each of [sync, restored, older]) {
      const pass = await passed(each);
      expect(values(pass)).toEqual([7n]);
      buildShielded(await openTreeHash(world.context.platform), pass, zswapKeys());
    }
  });
});

describe('an output without a ciphertext', () => {
  it('is confirmed once the wallet is told of it, after the server has its height', async () => {
    const { world, sync } = await withCoin();
    const coin = world.shielded.receive(zswapKeys(), { value: 8n }, { ciphertext: false });
    world.append();
    expect(values(await passed(sync))).toEqual([5n]);

    const later = world.shielded.receive(zswapKeys(), { value: 9n }, { ciphertext: false });
    sync.addFound([coin, later]);
    const pass = passed(sync);
    setTimeout(() => world.append(), 20);
    const confirmed = await pass;
    expect(values(confirmed)).toEqual([5n, 8n, 9n]);
    expect(statuses(confirmed)).toEqual(['unspent', 'unspent', 'unspent']);
  });

  it('is left out when the coin told does not give its commitment', async () => {
    const { world, sync } = await withCoin();
    const coin = world.shielded.receive(zswapKeys(), { value: 8n }, { ciphertext: false });
    world.append();
    sync.addFound([{ ...coin, value: 9n }]);
    expect(values(await passed(sync))).toEqual([5n]);
  });

  it('is asked for again after a refused pass and after a load', async () => {
    const { world, sync } = await withCoin();
    const coin = world.shielded.receive(zswapKeys(), { value: 8n }, { ciphertext: false });
    world.append();
    sync.addFound([coin]);
    await sync.reject(await sync.pass());
    world.append();
    const loaded = await world.openShielded(zswapKeys(), await sync.save());
    expect(values(await passed(loaded))).toEqual([5n, 8n]);
    expect(values(await passed(sync))).toEqual([5n, 8n]);
  });
});

describe('an output whose ciphertext names a coin it does not hold', () => {
  /** A sender's own coin of 1,000, with the ciphertext made for the wallet. */
  const misleading = (world: World): ReturnType<World['shielded']['receive']> =>
    world.shielded.receive(zswapKeys(9), { value: 1_000n }, { ciphertext: zswapKeys() });

  it('is passed over, with the other coins given at once and the wallet whole', async () => {
    const { world, sync } = await withCoin();
    misleading(world);
    world.shielded.receive(zswapKeys(), { value: 7n });
    world.append();
    const pass = await passed(sync);
    expect(values(pass)).toEqual([5n, 7n]);
    expect(statuses(pass)).toEqual(['unspent', 'unspent']);
    expect(pass).toMatchObject({ complete: true, unreadable: 0 });
    buildShielded(await openTreeHash(world.context.platform), pass, zswapKeys());
  });

  it('is tried at two later heights, in a restored state too, and then reported', async () => {
    const { world, sync } = await withCoin();
    const { position } = misleading(world);
    world.append();
    await passed(sync);
    expect(sync.waitsFor).toBe('another try');
    const restored = await world.openShielded(zswapKeys(), await sync.save());
    for (const each of [sync, restored]) {
      expect(each.waitsFor).toBe('another try');
      world.append();
      expect(await passed(each)).toMatchObject({ complete: true, unreadable: 0 });
      expect(each.waitsFor).toBe('another try');
      world.append();
      const last = await passed(each);
      expect(values(last)).toEqual([5n]);
      expect(last).toMatchObject({ complete: true, unreadable: 1 });
      expect(each.waitsFor).toBe('nothing');
      expect((await each.save()).state).toMatchObject({ failed: [[`commitments/${position}`, { length: 3 }]] });
    }
  });

  it('is asked for after every record that has not failed', async () => {
    const world = await openWorld({ requestsPerTable: 2 });
    // Each in a row of its own: together they fill a call.
    for (let i = 0; i < 2; i += 1) {
      misleading(world);
      world.shielded.strangers(255);
    }
    world.append();
    const sync = await world.openShielded(zswapKeys());
    await passed(sync);
    world.shielded.receive(zswapKeys(), { value: 7n });
    world.append();
    expect(values(await passed(sync))).toEqual([7n]);
  });

  it('does not end the wait of a coin that is held back', async () => {
    const { world, sync, coin } = await withCoin();
    misleading(world);
    world.shielded.nullifier(coin.nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.append();
    expect((await passed(sync)).complete).toBe(false);
    expect(sync.waitsFor).toBe('height');
  });
});

describe('a record that fails its check', () => {
  it('leaves its coin out when only the scan told of it, until a later height has it right', async () => {
    const { world, sync } = await withCoin();
    const broken = world.shielded.receive(zswapKeys(), { value: 6n });
    world.shielded.receive(zswapKeys(), { value: 7n });
    world.append();
    world.shielded.tamper = ({ name, key }, record) =>
      name === 'commitments' && key === broken.position ? record.toReversed() : record;
    expect(values(await passed(sync))).toEqual([5n, 7n]);
    world.append();
    await passed(sync);
    world.append();
    expect(await passed(sync)).toMatchObject({ complete: true, unreadable: 1 });

    const loaded = await world.openShielded(zswapKeys(), await sync.save());
    world.append();
    expect(await passed(loaded)).toMatchObject({ complete: true, unreadable: 1 });
    world.shielded.tamper = (_, record) => record;
    world.append();
    const healed = await passed(sync);
    expect(values(healed)).toEqual([5n, 6n, 7n]);
    expect(healed.unreadable).toBe(0);
  });

  it('refuses three passes at three heights for a coin the wallet was told of, then stops blocking the others', async () => {
    const { world, sync } = await withCoin();
    const told = world.shielded.receive(zswapKeys(), { value: 8n }, { ciphertext: false });
    world.append();
    world.shielded.tamper = ({ name, key }, record) =>
      name === 'commitments' && key === told.position ? record.toReversed() : record;
    sync.addFound([told]);
    await expect(sync.pass()).rejects.toThrow(RecordCheckError);
    // The same height again is not another height.
    await expect(sync.pass()).rejects.toThrow(RecordCheckError);
    world.append();
    await expect(sync.pass()).rejects.toThrow(RecordCheckError);
    world.append();
    const reported = await passed(sync);
    expect(values(reported)).toEqual([5n]);
    expect(reported).toMatchObject({ complete: true, unreadable: 1 });
  });

  it('is forgotten once its coin is spent', async () => {
    const { world, sync, coin } = await withCoin();
    world.shielded.nullifier(coin.nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.append();
    world.shielded.tamper = ({ name, key }, record) =>
      name === 'nullifiers' && key === 0 ? Uint8Array.of(...record, 1) : record;
    for (let i = 0; i < 2; i += 1) {
      await expect(sync.pass()).rejects.toThrow(RecordCheckError);
      world.append();
    }
    expect(await passed(sync)).toMatchObject({ complete: true, unreadable: 1 });
    expect((await sync.save()).state).toMatchObject({ failed: [['nullifiers/0', [2, 3, 4]]] });
    world.shielded.spend(coin);
    world.append();
    expect(statuses(await passed(sync))).toEqual(['spent']);
    expect((await sync.save()).state).toMatchObject({ failed: [] });
  });

  it('says in its error neither which record nor what is in it', async () => {
    const { world, sync, coin } = await withCoin();
    world.shielded.spend(coin);
    world.append();
    // A record is 33 bytes in cells of two: the byte after it is zero in every true one.
    world.shielded.tamper = ({ name }, record) => (name === 'nullifiers' ? Uint8Array.of(...record, 1) : record);
    const error: unknown = await sync.pass().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RecordCheckError);
    expect(String(error)).not.toMatch(new RegExp(`${coin.nullifier.slice(0, 8)}|${coin.nonce.slice(0, 8)}`));
  });

  it('refuses every pass when it is the group still filling, however often', async () => {
    const { world, sync } = await withCoin();
    world.shielded.tamper = ({ name }, record) => (name === 'paths' ? record.toReversed() : record);
    for (let i = 0; i < 4; i += 1) {
      world.append();
      await expect(sync.pass()).rejects.toThrow(RecordCheckError);
    }
    world.shielded.tamper = (_, record) => record;
    expect(statuses(await passed(sync))).toEqual(['unspent']);
  });
});

describe('the group of a coin', () => {
  it('is held no longer than the coin', async () => {
    const { world, sync, coin } = await withCoin();
    world.shielded.strangers(300);
    world.append();
    expect([...(await passed(sync)).tree.groups.keys()].sort()).toEqual([0, 1]);
    world.shielded.spend(coin);
    world.append();
    expect([...(await passed(sync)).tree.groups.keys()]).toEqual([1]);
  });
});

describe('a tree that does not fit its manifest', () => {
  it('is refused, and the state before it stays', async () => {
    const { world, sync } = await withCoin();
    world.shielded.strangers(1);
    world.append();
    world.shielded.intercept = (request, answer) => {
      if (!request.path.startsWith('manifest') || answer === undefined) return answer;
      const text = Buffer.from(answer.body).toString();
      return { ...answer, body: text.replace(/"root":"[0-9a-f]{64}"/, `"root":"${'12'.repeat(31)}00"`) };
    };
    await expect(sync.pass()).rejects.toThrow(StateMismatchError);
    expect(sync.height).toBe(1);
    world.shielded.intercept = (_, answer) => answer;
    expect(statuses(await passed(sync))).toEqual(['unspent']);
  });
});
