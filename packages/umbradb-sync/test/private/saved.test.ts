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
import type { AreaSync, DustPass, SavedArea, ShieldedPass } from '../../src/private/types.js';
import { onlyLoopback } from '../standin/index.js';
import { dustKey, openWorld, passed, type World, zswapKeys } from './setup.js';

onlyLoopback();

const NIGHT = 5_000_000_000n;
/** What differs between two wallets that know the same: how long, from when, and what an earlier step still holds. */
const OWN_WAY = ['ms', 'groups', 'toHeight'];
const said = (pass: ShieldedPass | DustPass): string =>
  JSON.stringify(pass, (key, value: unknown) =>
    OWN_WAY.includes(key) ? undefined : typeof value === 'bigint' ? String(value) : value,
  );

/** What an envelope keeps of a saved area: bytes, and text. */
const stored = (saved: SavedArea): SavedArea => ({
  ...saved,
  files: Object.fromEntries(
    Object.entries(saved.files).map(([k, file]) => [k, { ...file, bytes: file.bytes.slice() }]),
  ),
  blobs: Object.fromEntries(Object.entries(saved.blobs).map(([k, bytes]) => [k, bytes.slice()])),
  state: JSON.parse(JSON.stringify(saved.state)),
});

interface Part {
  readonly name: 'shielded' | 'dust';
  readonly open: (world: World, saved?: SavedArea) => Promise<AreaSync<ShieldedPass | DustPass>>;
  readonly move: (world: World) => void;
}

const parts: readonly Part[] = [
  {
    name: 'shielded',
    open: (world, saved) => world.openShielded(zswapKeys(), saved),
    move: ({ shielded }) => void shielded.receive(zswapKeys(), { value: 6n }),
  },
  {
    name: 'dust',
    open: (world, saved) => world.openDust(dustKey(), saved),
    move: ({ dust }) => void dust.register(dustKey(), { value: NIGHT }),
  },
];

/** A world with something of the wallet's in both areas, and the saved state of one of them. */
const savedWorld = async (
  part: Part,
): Promise<{ world: World; sync: AreaSync<ShieldedPass | DustPass>; saved: SavedArea }> => {
  const world = await openWorld();
  const coin = world.shielded.receive(zswapKeys(), { value: 5n });
  world.shielded.receive(zswapKeys(), { value: 8n });
  world.shielded.strangers(300);
  const first = world.dust.register(dustKey(), { value: NIGHT });
  world.dust.strangers(300);
  world.append();
  world.shielded.spend(coin);
  world.dust.spend(dustKey(), first);
  world.append();
  const sync = await part.open(world);
  await passed(sync);
  return { world, sync, saved: stored(await sync.save()) };
};

describe.each(parts)('a saved $name part', (part) => {
  it('goes on as if it had never been away', async () => {
    const { world, sync, saved } = await savedWorld(part);
    const loaded = await part.open(world, saved);
    expect(loaded.height).toBe(sync.height);
    part.move(world);
    world.append(3);
    world.callsMade();
    expect(said(await passed(loaded))).toEqual(said(await passed(sync)));
    expect(stored(await loaded.save())).toEqual(stored(await sync.save()));
  });

  it('is told by a probe whether the gap holds something of the wallet’s, with no private call', async () => {
    const { world, saved } = await savedWorld(part);
    const loaded = await part.open(world, saved);
    world.callsMade();
    expect(await loaded.probe()).toEqual({ height: 2, matched: false });
    world.shielded.strangers(3);
    world.dust.strangers(3);
    world.dust.strangerSpends(3);
    world.append(4);
    expect(await loaded.probe()).toEqual({ height: 6, matched: false });
    part.move(world);
    world.append();
    world.append();
    expect(await loaded.probe()).toEqual({ height: 8, matched: true });
    expect(world.callsMade()).toEqual([]);
    expect(loaded.height).toBe(2);
  });

  it('reads a damaged file whole once more, and damaged masks and records again', async () => {
    const { world, sync, saved } = await savedWorld(part);
    const damaged = {
      ...saved,
      files: Object.fromEntries(
        Object.entries(saved.files).map(([name, file]) => [
          name,
          { ...file, bytes: file.bytes.map((byte, i) => (i === 0 ? byte ^ 1 : byte)) },
        ]),
      ),
      blobs: Object.fromEntries(Object.entries(saved.blobs).map(([key, bytes]) => [key, bytes.toReversed()])),
    };
    // The spend file's first byte is its mark, so a damaged one is not even read as chunks.
    const loaded = await part.open(world, damaged);
    part.move(world);
    world.append();
    expect(said(await passed(loaded))).toEqual(said(await passed(sync)));
  });

  it('is not used on another chain, in another form, or when a file is missing: a first sync follows', async () => {
    const { world, saved } = await savedWorld(part);
    const { commitments: _, 'first-coins': __, ...fewer } = saved.files;
    const others: SavedArea[] = [
      { ...saved, genesis: 'ab'.repeat(32) },
      { ...saved, area: part.name === 'dust' ? 'shielded' : 'dust' },
      { ...saved, height: 1 },
      { ...saved, state: { ...(saved.state as object), own: { candidates: 'none' } } },
      { ...saved, state: null },
      { ...saved, files: fewer },
    ];
    world.append();
    const whole = said(await passed(await part.open(world)));
    for (const other of others) {
      const loaded = await part.open(world, other);
      expect(loaded.height).toBeUndefined();
      expect(said(await passed(loaded))).toEqual(whole);
    }
  });

  it('cannot be saved before its first accepted pass', async () => {
    const world = await openWorld();
    const sync = await part.open(world);
    await expect(sync.save()).rejects.toThrow('nothing to save');
  });
});

describe('a saved state', () => {
  it('holds bytes and JSON alone, and says which files a height rewrites', async () => {
    const { saved } = await savedWorld(parts[1]);
    expect(JSON.parse(JSON.stringify(saved.state))).toEqual(saved.state);
    const rewritten = Object.entries(saved.files).filter(([, file]) => file.rewritten);
    expect(rewritten.map(([name]) => name).toSorted()).toEqual(['generation-paths', 'spends']);
  });
});

describe('a message', () => {
  it('matches what is the wallet’s and nothing else, and keeps nothing', async () => {
    const world = await openWorld();
    const { shielded, dust } = world;
    const coin = shielded.receive(zswapKeys(), { value: 5n });
    const first = dust.register(dustKey(), { value: NIGHT });
    world.append();
    const syncs = [await world.openShielded(zswapKeys()), await world.openDust(dustKey())] as const;
    await passed(syncs[0]);
    await passed(syncs[1]);
    world.callsMade();
    /** Whether each part finds something of its own in the next block's message. */
    const matched = async (add: () => void): Promise<readonly boolean[]> => {
      add();
      world.append();
      const { height } = world.chain.last;
      const message = (area: 'shielded' | 'dust') => {
        // Type cast required because: the areas give the message as the JSON value it is sent as.
        const { entries } = world[area].generations(height) as { entries: Record<string, string> };
        const bytes = Object.entries(entries).map(([name, hex]) => [name, Uint8Array.from(Buffer.from(hex, 'hex'))]);
        return { height, entries: Object.fromEntries(bytes) as Record<string, Uint8Array> };
      };
      return Promise.all([syncs[0].peek(message('shielded')), syncs[1].peek(message('dust'))]);
    };
    expect(await matched(() => undefined)).toEqual([false, false]);
    const strangers = (): void => {
      shielded.strangers(2);
      shielded.nullifier('ab'.repeat(32));
      dust.strangers(2);
      dust.strangerSpends(2);
    };
    expect(await matched(strangers)).toEqual([false, false]);
    expect(await matched(() => void shielded.receive(zswapKeys(), { value: 6n }))).toEqual([true, false]);
    expect(await matched(() => shielded.spend(coin))).toEqual([true, false]);
    expect(await matched(() => void dust.register(dustKey(), { value: NIGHT }))).toEqual([false, true]);
    expect(await matched(() => dust.end(first))).toEqual([false, true]);
    expect(await matched(() => void dust.spend(dustKey(), first))).toEqual([false, true]);
    expect(world.callsMade()).toEqual([]);
    expect(syncs.map(({ height }) => height)).toEqual([1, 1]);
  });
});
