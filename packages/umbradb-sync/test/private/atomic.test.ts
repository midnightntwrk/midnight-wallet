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
import { ChainChangedError } from '../../src/private/errors.js';
import type { AreaSync, DustPass, PassHead, ShieldedPass, ShieldedSync } from '../../src/private/types.js';
import { ConnectionClosedError, UmbraRefusalError } from '../../src/umbradb/errors.js';
import { onlyLoopback, refusal, type StandInAnswer } from '../standin/index.js';
import type { AreaRequest } from '../standin/private/index.js';
import { dustKey, openWorld, passed, type World, zswapKeys } from './setup.js';

onlyLoopback();

type Sync = AreaSync<ShieldedPass | DustPass>;

/** What a pass says, without what differs between two passes over the same height. */
const said = (pass: PassHead): unknown => ({ ...pass, ms: 0 });

/** A world where both parts have been passed once and then moved, and a second pass has a record of each kind to read. */
const movedWorld = async (): Promise<World & { readonly syncs: readonly Sync[] }> => {
  const world = await openWorld();
  const { shielded, dust } = world;
  const coins = [1n, 2n, 3n].map((value) => shielded.receive(zswapKeys(), { value }));
  const registered = dust.register(dustKey(), { value: 5_000_000n });
  world.append();
  // Type cast required because: a sync takes back only its own passes, and these tests give it no other.
  const syncs = [await world.openShielded(zswapKeys()), await world.openDust(dustKey())] as Sync[];
  await passed(syncs[0]);
  await passed(syncs[1]);

  shielded.receive(zswapKeys(), { value: 4n });
  shielded.spend(coins[0]);
  shielded.nullifier(coins[1].nullifier.slice(0, 14) + 'ab'.repeat(25));
  dust.register(dustKey(), { value: 6_000_000n });
  dust.end(dust.spend(dustKey(), registered));
  world.append();
  return { ...world, syncs };
};

describe('a pass that fails', () => {
  it.each(['shielded', 'dust'] as const)('leaves nothing, whichever %s request fails', async (name) => {
    const world = await movedWorld();
    const area = world[name];
    const sync = world.syncs[name === 'shielded' ? 0 : 1];
    const before = await sync.save();
    let count = 0;
    area.intercept = (_, answer) => {
      count += 1;
      return answer;
    };
    const whole = await sync.pass();
    await sync.reject(whole);
    const requests = count;
    expect(requests).toBeGreaterThan(9);

    for (let failing = 1; failing <= requests; failing += 1) {
      count = 0;
      area.intercept = (_, answer) => {
        count += 1;
        return count === failing ? refusal(400, 'bad-call') : answer;
      };
      await expect(sync.pass()).rejects.toThrow(UmbraRefusalError);
      expect(await sync.save()).toEqual(before);
    }
    area.intercept = (_, answer) => answer;
    const pass = await sync.pass();
    expect(said(pass)).toEqual(said(whole));
  });

  it('is cancelled by its signal at every request, and leaves nothing', async () => {
    const world = await movedWorld();
    const [sync] = world.syncs;
    const before = await sync.save();
    for (let failing = 1; failing <= 10; failing += 1) {
      const cancel = new AbortController();
      let count = 0;
      world.shielded.intercept = (_, answer) => {
        count += 1;
        if (count === failing) cancel.abort(new Error('enough'));
        return answer;
      };
      await expect(sync.pass({ signal: cancel.signal })).rejects.toThrow('enough');
      expect(await sync.save()).toEqual(before);
    }
  });

  it('keeps what comes after it waiting until the wallet has answered a pass', async () => {
    const world = await movedWorld();
    const [sync] = world.syncs;
    const pass = await sync.pass();
    let isDone = false;
    const probed = sync.probe().then((probe) => {
      isDone = true;
      return probe;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(isDone).toBe(false);
    await sync.reject(pass);
    expect((await probed).height).toBe(pass.height);
    expect(() => sync.accept(pass)).toThrow('not the last one given');
  });
});

describe('a save', () => {
  it('gives the last accepted state at once, while a pass runs and while it waits for its answer', async () => {
    const world = await movedWorld();
    for (const [index, sync] of world.syncs.entries()) {
      const before = await sync.save();
      const area = [world.shielded, world.dust][index];
      const asked = Promise.withResolvers<void>();
      const answers = Promise.withResolvers<void>();
      area.intercept = async (_, answer) => {
        asked.resolve();
        await answers.promise;
        return answer;
      };
      const passing = sync.pass();
      await asked.promise;
      expect(await sync.save()).toEqual(before);
      answers.resolve();
      const pass = await passing;
      expect(await sync.save()).toEqual(before);
      sync.accept(pass);
      expect((await sync.save()).height).toBe(pass.height);
    }
  });
});

describe('a server that moves on while a pass runs', () => {
  const beforeQuery =
    (work: () => void) =>
    ({ path }: AreaRequest, answer: StandInAnswer | undefined): StandInAnswer | undefined => {
      if (path.includes('/masks/')) work();
      return answer;
    };

  it('fails the pass cleanly when the height leaves the window', async () => {
    const world = await openWorld({ areas: { window: 3 } });
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    const sync = await world.openShielded(zswapKeys());
    let isMoved = false;
    world.shielded.intercept = beforeQuery(() => {
      if (!isMoved) world.append(4);
      isMoved = true;
    });
    await expect(sync.pass()).rejects.toMatchObject({ code: 'height-gone' });
    expect(sync.height).toBeUndefined();
    const pass = await passed(sync);
    expect(pass.height).toBe(5);
    expect(pass.coins).toHaveLength(1);
  });

  it('takes a newer height when a file it reads was rewritten meanwhile', async () => {
    const world = await openWorld();
    world.dust.register(dustKey(), { value: 5_000_000n });
    world.append();
    const sync = await world.openDust(dustKey());
    let manifests = 0;
    world.dust.intercept = ({ path }, answer) => {
      if (path.startsWith('manifest')) {
        manifests += 1;
        world.dust.strangerSpends(1);
        if (manifests < 3) world.append();
      }
      return answer;
    };
    const pass = await passed(sync);
    expect(pass.height).toBe(3);
    expect(pass.chains).toHaveLength(1);
  });

  it('waits and asks again at the same height when it is told 429', async () => {
    const world = await openWorld();
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    const sync = await world.openShielded(zswapKeys());
    let refused = 0;
    world.shielded.intercept = ({ path }, answer) => {
      if (!path.includes('/query/nullifiers') || refused === 9) return answer;
      refused += 1;
      world.append();
      return { status: 429, headers: { 'retry-after': '0' }, body: '' };
    };
    // A nullifier for the call to be made at all.
    world.shielded.nullifier('ab'.repeat(32));
    world.append();
    const pass = await passed(sync);
    expect(refused).toBe(9);
    expect(pass.height).toBe(2);
    expect(new Set(world.calls.map(({ height }) => height))).toEqual(new Set([2]));
  });

  it('waits for a height above the last one when a server behind answers', async () => {
    const world = await openWorld();
    world.append();
    const sync = await world.openShielded(zswapKeys());
    await passed(sync);
    const old = await world.shielded.answer({
      method: 'GET',
      path: 'manifest',
      query: new URLSearchParams(),
      headers: {},
      body: new Uint8Array(),
    });
    world.append(2);
    let behind = 0;
    world.shielded.intercept = ({ path }, answer) => {
      if (!path.startsWith('manifest') || behind === 3) return answer;
      behind += 1;
      return old;
    };
    expect((await passed(sync)).height).toBe(3);
    expect(behind).toBe(3);
  });

  it('refuses the manifest of another chain', async () => {
    const world = await openWorld();
    const sync = await world.openShielded(zswapKeys());
    world.standIn.umbradb.fault(/manifest/, {
      kind: 'edit',
      edit: (text) => text.replaceAll(world.context.genesis, 'cd'.repeat(32)),
    });
    await expect(sync.pass()).rejects.toThrow(ChainChangedError);
  });

  it('refuses another block at the height of the state held, in a probe and in a pass', async () => {
    const world = await openWorld({ requestsPerTable: 1 });
    // Two rows to read, and one place a call: the next pass may be at the same height.
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.shielded.strangers(255);
    world.shielded.receive(zswapKeys(), { value: 6n });
    world.append();
    const sync = await world.openShielded(zswapKeys());
    await passed(sync);
    const before = await sync.save();
    expect(await sync.probe()).toEqual({ height: 1, matched: false });
    world.standIn.umbradb.fault(/manifest/, {
      kind: 'edit',
      edit: (text) => text.replaceAll(world.chain.at(1).hash, 'cd'.repeat(32)),
    });
    await expect(sync.probe()).rejects.toThrow(ChainChangedError);
    await expect(sync.pass()).rejects.toThrow(ChainChangedError);
    expect(await sync.save()).toEqual(before);
    world.append();
    expect(await sync.probe()).toMatchObject({ height: 2 });
  });
});

describe('a turn', () => {
  /** A sync whose probe holds the turn until `release` is called: its first request is answered no sooner. */
  const heldTurn = async (): Promise<{ sync: ShieldedSync; probe: Promise<unknown>; release: () => void }> => {
    const world = await openWorld();
    world.append();
    const sync = await world.openShielded(zswapKeys());
    await passed(sync);
    world.append();
    const asked = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    let requests = 0;
    world.shielded.intercept = (_, answer) => {
      requests += 1;
      if (requests > 1) return answer;
      asked.resolve();
      return released.then(() => answer);
    };
    const probe = sync.probe();
    await asked.promise;
    return { sync, probe, release };
  };

  it('is no longer waited for once the signal aborts, and goes to the next one', async () => {
    const { sync, probe, release } = await heldTurn();
    const cancel = new AbortController();
    const pass = expect(sync.pass({ signal: cancel.signal })).rejects.toThrow('enough');
    const other = expect(sync.probe({ signal: cancel.signal })).rejects.toThrow('enough');
    const next = sync.pass();
    cancel.abort(new Error('enough'));
    await pass;
    await other;
    // The turn is still the first probe's.
    let isDone = false;
    void next.then(() => (isDone = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(isDone).toBe(false);
    release();
    expect(await probe).toMatchObject({ height: 2 });
    expect((await next).height).toBe(2);
    sync.accept(await next);
  });

  it('is no longer waited for once the sync closes, whatever was asked for', async () => {
    const { sync, probe } = await heldTurn();
    const message = { height: 2, entries: { commitments: new Uint8Array(), nullifiers: new Uint8Array() } };
    const asked = [probe, sync.pass(), sync.probe(), sync.peek(message)];
    const ended = Promise.all(asked.map((each) => expect(each).rejects.toThrow(ConnectionClosedError)));
    const started = performance.now();
    await sync.close();
    await ended;
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('closing', () => {
  it('ends a pass that hangs, at once, and whatever is asked after it', async () => {
    const world = await openWorld();
    world.append();
    const sync = await world.openShielded(zswapKeys());
    const asked = Promise.withResolvers<void>();
    world.shielded.intercept = ({ path }, answer) => {
      if (!path.includes('/masks/') && !path.includes('/query/')) return answer;
      asked.resolve();
      return new Promise(() => undefined);
    };
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    const pass = expect(sync.pass()).rejects.toThrow(ConnectionClosedError);
    const waiting = expect(sync.probe()).rejects.toThrow(ConnectionClosedError);
    await asked.promise;
    const started = performance.now();
    await sync.close();
    await pass;
    await waiting;
    expect(performance.now() - started).toBeLessThan(500);
    await expect(sync.pass()).rejects.toThrow(ConnectionClosedError);
    await sync.close();
  });

  it('ends while a pass waits for the wallet’s answer', async () => {
    const world = await openWorld();
    world.append();
    const sync = await world.openShielded(zswapKeys());
    await sync.pass();
    await sync.close();
  });
});
