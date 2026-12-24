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
import { busyWaitMs } from '../../src/private/reads.js';
import type { AreaSync, DustPass, ShieldedPass } from '../../src/private/types.js';
import { UmbraRefusalError, UmbraUnreachableError } from '../../src/umbradb/errors.js';
import { defaultTiming, type Timing } from '../../src/umbradb/timing.js';
import { onlyLoopback, type StandInAnswer } from '../standin/index.js';
import type { AreaRequest } from '../standin/private/index.js';
import { failureOf } from '../umbradb/setup.js';
import { dustKey, openWorld, passed, type World, zswapKeys } from './setup.js';

onlyLoopback();

type Sync = AreaSync<ShieldedPass | DustPass>;

/** The refusal as UmbraDB writes it. */
const noRoom = (code: 'server-busy' | 'height-busy', latest: number, headers = {}): StandInAnswer => ({
  status: 503,
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  body: JSON.stringify({ code, message: 'ask again later', latest, manifest: `/shielded/${latest}/manifest` }),
});

/** A world at height 1 with a coin of each part, whose first pass makes every private call. */
const busyWorld = async (
  timing: Partial<Timing> = {},
): Promise<
  World & { readonly lines: readonly string[]; readonly open: (area: 'shielded' | 'dust') => Promise<Sync> }
> => {
  const lines: string[] = [];
  const world = await openWorld({ timing, onLog: (line) => void lines.push(line) });
  world.shielded.receive(zswapKeys(), { value: 5n });
  world.shielded.nullifier('ab'.repeat(32));
  world.dust.register(dustKey(), { value: 5_000_000n });
  world.append();
  const open = (area: 'shielded' | 'dust'): Promise<Sync> =>
    area === 'shielded' ? world.openShielded(zswapKeys()) : world.openDust(dustKey());
  return { ...world, lines, open };
};

describe('a private call the server has no room for', () => {
  it('is sent again, the same bytes at the same height, until the server answers it', async () => {
    const world = await busyWorld({ busyRetryMs: 10 });
    const sync = await world.open('shielded');
    const sent: (Pick<AreaRequest, 'path' | 'body'> & { readonly at: number })[] = [];
    world.shielded.intercept = ({ path, body }, answer) => {
      if (!path.includes('/query/paths')) return answer;
      sent.push({ path, body, at: performance.now() });
      if (sent.length > 10) return answer;
      world.append();
      return noRoom('server-busy', world.shielded.height);
    };

    const pass = await passed(sync);

    expect(pass).toMatchObject({ height: 1, complete: true });
    expect(sent).toHaveLength(11);
    expect(new Set(sent.map(({ path }) => path)).size).toBe(1);
    for (const { body } of sent) expect(Buffer.compare(body, sent[0].body)).toBe(0);
    // Ten waits of 10 ms and more; a timer may end a millisecond early.
    expect(sent[10].at - sent[0].at).toBeGreaterThanOrEqual(90);
    expect(world.lines.filter((line) => line.startsWith('shielded call of paths: UmbraDB is busy'))).toHaveLength(10);
    expect(world.callsMade().filter((name) => name !== 'paths')).toEqual(['commitments', 'nullifiers']);
  });

  it('ends the pass with an error that says so when the server never has room, and leaves nothing', async () => {
    const world = await busyWorld();
    const sync = await world.open('shielded');
    let refused = 0;
    world.shielded.intercept = ({ path }, answer) => {
      if (!path.includes('/query/paths')) return answer;
      refused += 1;
      return noRoom('server-busy', 1, { 'retry-after': '0' });
    };

    const error = await failureOf(sync.pass());

    expect(error).toBeInstanceOf(UmbraUnreachableError);
    expect(error.message).toBe('UmbraDB is busy: it refused a private call of paths 11 times (server-busy)');
    expect(refused).toBe(11);
    expect(sync.height).toBeUndefined();
    world.shielded.intercept = (_, answer) => answer;
    expect(await passed(sync)).toMatchObject({ height: 1, complete: true });
  });

  it('is no longer waited for once its signal aborts', async () => {
    const world = await busyWorld();
    const sync = await world.open('shielded');
    const cancel = new AbortController();
    let refused = 0;
    world.shielded.intercept = ({ path }, answer) => {
      if (!path.includes('/query/')) return answer;
      refused += 1;
      setTimeout(() => cancel.abort(new Error('enough')), 50);
      return noRoom('server-busy', 1, { 'retry-after': '10' });
    };
    const started = performance.now();

    await expect(sync.pass({ signal: cancel.signal })).rejects.toThrow('enough');

    expect(performance.now() - started).toBeLessThan(5_000);
    expect(refused).toBe(1);
  });

  it('waits as long as the server says, 2 seconds when it does not and 10 at most, and up to as much again', () => {
    const waits = (seconds?: number): readonly number[] =>
      Array.from({ length: 200 }, () => busyWaitMs(defaultTiming, seconds));
    for (const [seconds, least] of [
      [undefined, 2_000],
      [0, 0],
      [5, 5_000],
      [3_600, 10_000],
    ] as const) {
      expect(Math.min(...waits(seconds))).toBeGreaterThanOrEqual(least);
      expect(Math.max(...waits(seconds))).toBeLessThanOrEqual(2 * least);
    }
    expect(new Set(waits(2)).size).toBeGreaterThan(100);
  });
});

describe('a height the server has no room to prepare again', () => {
  it.each([
    ['shielded', 'nullifiers', 'commitments'],
    ['dust', 'paths', 'first-coins'],
  ] as const)('is left for the newest one by the %s pass, which scans nothing twice', async (name, table, file) => {
    const world = await busyWorld();
    const sync = await world.open(name);
    world[name].intercept = ({ path }, answer) => {
      if (path !== `1/query/${table}`) return answer;
      world.shielded.receive(zswapKeys(), { value: 6n });
      world.dust.register(dustKey(), { value: 6_000_000n });
      world.append();
      return noRoom('height-busy', 2, { 'retry-after': '2' });
    };

    const pass = await passed(sync);

    expect(pass).toMatchObject({ height: 2, complete: true });
    expect('coins' in pass ? pass.coins : pass.chains).toHaveLength(2);
    expect(world.standIn.umbradb.requestsOf(`/${name}/1/query/${table}`)).toHaveLength(1);
    expect(world.standIn.umbradb.requestsOf(`/${name}/2/query/${table}`)).toHaveLength(1);
    const fromStart = world.standIn.umbradb
      .requestsOf(new RegExp(`^/${name}/\\d+/file/${file}$`))
      .filter(({ headers }) => headers['range'] === undefined || headers['range'].startsWith('bytes=0-'));
    expect(fromStart).toHaveLength(1);
  });

  it('ends the pass when it stays so at three heights', async () => {
    const world = await busyWorld();
    const sync = await world.open('shielded');
    const heights: string[] = [];
    world.shielded.intercept = ({ path }, answer) => {
      if (!path.includes('/query/')) return answer;
      heights.push(path.split('/')[0]);
      world.append();
      return noRoom('height-busy', world.shielded.height);
    };

    const error = await failureOf(sync.pass());

    expect(error).toBeInstanceOf(UmbraRefusalError);
    expect(error).toMatchObject({ status: 503, code: 'height-busy' });
    expect(heights).toEqual(['1', '2', '3']);
    expect(sync.height).toBeUndefined();
  });
});
