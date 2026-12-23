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
import { describe, expect, it, vi } from 'vitest';
import type { Following, PassReport, ShieldedPort } from '../../src/ports/types.js';
import { ConnectionClosedError } from '../../src/umbradb/errors.js';
import { onlyLoopback } from '../standin/index.js';
import { dustKey, later, passed, zswapKeys } from '../private/setup.js';
import { until } from '../umbradb/setup.js';
import { openPorts, type PortWorld, settle } from './setup.js';

onlyLoopback();

const NIGHT = 5_000_000_000n;

describe('a part that follows', () => {
  it('makes its first pass at once, and then sends nothing without a match', async () => {
    const world = await openPorts();
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    const port = await world.openShieldedPort();
    expect(port.following()).toMatchObject({ reached: undefined, waiting: true, refused: undefined });
    const pass = await passed(port);
    expect(pass.height).toBe(1);
    expect(port.following()).toMatchObject({ reached: 1, waiting: false });
    await until(() => port.following().live);

    const requests = world.standIn.umbradb.requests.length;
    for (let i = 0; i < 5; i += 1) {
      world.shielded.strangers(2);
      world.shielded.nullifier('ab'.repeat(32));
      world.append();
    }
    // The message of the newest height comes with the next block.
    await until(() => port.following().reached === 5);
    expect(world.standIn.umbradb.requests.length).toBe(requests);
    expect(port.stats()).toMatchObject({ passes: 1, probes: 0, matches: 0, gaps: 0, lastReason: 'first' });
  });

  it('reads at once after a match with no wait, and stops below the match until the wallet took the pass', async () => {
    const world = await openPorts();
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    await until(() => port.following().live);
    const told: Following[] = [];
    port.onFollowing((following) => told.push(following));
    world.append(2);
    await until(() => port.following().reached === 2);
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append(2);
    const pass = await port.pass();
    expect(pass.coins.map(({ value }) => value)).toEqual([5n]);
    expect(port.following()).toMatchObject({ reached: 3, waiting: true });
    port.accept(pass);
    expect(port.following()).toMatchObject({ reached: 5, waiting: false });
    expect(port.stats()).toMatchObject({ passes: 2, matches: 1, lastReason: 'match' });
    expect(told.at(-1)).toEqual(port.following());
  });

  it('waits the blocks drawn, and one pass reads every match inside them', async () => {
    const world = await openPorts({ privacyBlocks: { blocks: 2, spread: 1 } });
    world.append();
    const port = await world.openDustPort();
    await passed(port);
    await until(() => port.following().live);
    world.callsMade();
    world.dust.register(dustKey(), { value: NIGHT });
    world.append(2);
    await until(() => port.stats().matches === 1);
    const pass = port.pass();
    await settle();
    expect(world.callsMade()).toEqual([]);
    world.dust.register(dustKey(), { value: NIGHT });
    world.append(4);
    const { chains } = await pass;
    expect(chains).toHaveLength(2);
    port.accept(await pass);
    await settle();
    expect(port.stats()).toMatchObject({ passes: 2, failedPasses: 0 });
    expect(port.following().waiting).toBe(false);
  });

  it('compares what comes during a pass after it', async () => {
    const world = await openPorts();
    world.append();
    const port = await world.openShieldedPort();
    const first = await port.pass();
    world.append();
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append(2);
    await settle();
    expect(port.stats().matches).toBe(0);
    port.accept(first);
    const second = await port.pass();
    expect(second.coins).toHaveLength(1);
    port.accept(second);
    expect(port.stats()).toMatchObject({ passes: 2, lastReason: 'match' });
  });

  it('compares a message again when the pass asked for meanwhile is of a height below it', async () => {
    let gate = Promise.resolve();
    const world = await openPorts(
      {},
      {
        platform: {
          scanPool: ({ inline }) => ({
            description: () => 'behind a gate',
            scan: async (entries, scalar) => {
              await gate;
              return inline(entries, scalar);
            },
            close: () => Promise.resolve(),
          }),
        },
      },
    );
    world.standIn.umbradb.sockets.generationsBehind = 0;
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    await until(() => port.following().live);
    // The state the messages are compared with has not the coin yet, so the message of its spend shows nothing.
    const coin = world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    await until(() => port.stats().matches === 1);
    const behind = await world.shielded.answer({
      method: 'GET',
      path: 'manifest',
      query: new URLSearchParams(),
      headers: {},
      body: new Uint8Array(),
    });
    const held = Promise.withResolvers<void>();
    gate = held.promise;
    world.shielded.spend(coin);
    world.shielded.strangers(1);
    world.append();
    await until(() => port.stats().messages === 2);
    await settle(20);

    world.shielded.intercept = ({ path }, answer) => (path === 'manifest' ? behind : answer);
    const pass = port.pass();
    held.resolve();
    expect(await pass).toMatchObject({ height: 2, coins: [{ status: { kind: 'unspent' } }] });
    world.shielded.intercept = (_, answer) => answer;
    port.accept(await pass);
    expect(port.following().reached).toBe(2);
    expect(await passed(port)).toMatchObject({ height: 3, coins: [{ status: { kind: 'spent', height: 3 } }] });
  });

  it('fills a run of missed messages with one probe, and reads privately only when it held something', async () => {
    const world = await openPorts();
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    await until(() => port.following().live);
    world.callsMade();
    world.standIn.umbradb.sockets.skipFrames = 3;
    world.shielded.strangers(3);
    world.append(5);
    await until(() => port.following().reached === 6);
    expect(port.stats()).toMatchObject({ passes: 1, probes: 1, gaps: 1, matches: 0 });
    expect(world.callsMade()).toEqual([]);

    world.standIn.umbradb.sockets.skipFrames = 3;
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append(5);
    await until(() => port.stats().matches === 1);
    expect(port.following().reached).toBe(6);
    expect((await passed(port)).coins).toHaveLength(1);
    expect(port.stats()).toMatchObject({ passes: 2, probes: 2, gaps: 2, lastReason: 'match' });
  });

  it('is not live while its socket is down, and finds what it missed after the next one', async () => {
    const world = await openPorts();
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    await until(() => port.following().live);
    world.standIn.umbradb.sockets.cut();
    await until(() => !port.following().live);
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append(4);
    await until(() => port.following().live);
    world.append(2);
    expect((await passed(port)).coins).toHaveLength(1);
    expect(port.stats()).toMatchObject({ probes: 1 });
  });
});

describe('a new socket', () => {
  const away = async (happen: (world: Awaited<ReturnType<typeof openPorts>>) => void) => {
    const world = await openPorts();
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    await until(() => port.following().live);
    world.standIn.umbradb.sockets.cut();
    await until(() => !port.following().live);
    happen(world);
    await until(() => port.following().live);
    return { world, port };
  };

  it('has what came while there was none read at once, before a message shows it', async () => {
    const { world, port } = await away((opened) => {
      opened.shielded.receive(zswapKeys(), { value: 5n });
      opened.append();
    });
    expect((await passed(port)).coins).toHaveLength(1);
    expect(port.following().reached).toBe(world.chain.last.height);
    expect(port.stats()).toMatchObject({ probes: 1, gaps: 1 });
  });

  it('reads nothing when nothing came', async () => {
    const { port } = await away(() => undefined);
    await settle();
    expect(port.stats()).toMatchObject({ probes: 0, gaps: 0, passes: 1 });
  });
});

describe('a spend', () => {
  it('makes a pass at once, at a height above the last one', async () => {
    const world = await openPorts({ privacyBlocks: { blocks: 9, spread: 0 }, retrySeconds: 60 });
    world.dust.register(dustKey(), { value: NIGHT });
    world.append();
    const port = await world.openDustPort();
    await passed(port);
    const pass = port.pass();
    port.demand('spend');
    setTimeout(() => world.append(), 30);
    expect((await pass).height).toBe(2);
    port.accept(await pass);
    expect(port.stats().lastReason).toBe('spend');
    expect(port.following().waiting).toBe(false);
  });
});

describe('a pass with more to read than a call holds', () => {
  /** A port whose retry time is a minute, for a wallet with five coins, each in rows of its own, at two rows a call. */
  const spread = async (): Promise<{ world: PortWorld; port: ShieldedPort }> => {
    const world = await openPorts({ retrySeconds: 60 }, { requestsPerTable: 2 });
    for (let i = 0; i < 5; i += 1) {
      world.shielded.receive(zswapKeys(), { value: BigInt(i) });
      world.shielded.strangers(255);
    }
    world.append();
    return { world, port: await world.openShieldedPort() };
  };

  it('is followed by the next one at once, at the same height, until nothing waits for room', async () => {
    const { world, port } = await spread();
    const first = await passed(port);
    expect(first).toMatchObject({ height: 1, complete: false });
    expect(port.following()).toMatchObject({ reached: 1, waiting: true });
    const saved = await port.save();
    const finish = async (each: ShieldedPort): Promise<void> => {
      while (each.following().waiting) {
        expect((await passed(each)).height).toBe(1);
        expect(each.stats().lastReason).toBe('more to read');
      }
      expect((await each.save()).height).toBe(1);
    };
    await finish(port);
    expect(port.stats()).toMatchObject({ passes: 3, failedPasses: 0 });
    // A state restored in between goes on as it would have.
    const restored = await world.openShieldedPort(saved);
    await finish(restored);
    expect(restored.stats().passes).toBe(2);
  });

  it('is followed by one above it when a spend waits', async () => {
    const { world, port } = await spread();
    await passed(port);
    port.demand('spend');
    const pass = port.pass();
    setTimeout(() => world.append(), 30);
    expect((await pass).height).toBe(2);
    port.accept(await pass);
    expect(port.stats().lastReason).toBe('spend');
  });
});

describe('a pass that failed', () => {
  it('is made again after the retry time, and says in between why it was refused', async () => {
    const world = await openPorts({ retrySeconds: 0.2 });
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    world.shielded.tamper = ({ name }, record) => (name === 'paths' ? record.toReversed() : record);
    const port = await world.openShieldedPort();
    await expect(port.pass()).rejects.toThrow('did not pass their check');
    expect(port.following()).toMatchObject({ reached: undefined, waiting: true });
    expect(port.following().refused).toMatch('did not pass their check');
    world.shielded.tamper = (_, record) => record;
    const started = performance.now();
    await passed(port);
    expect(performance.now() - started).toBeGreaterThan(150);
    expect(port.following()).toMatchObject({ reached: 1, waiting: false, refused: undefined });
    expect(port.stats()).toMatchObject({ passes: 1, failedPasses: 1, lastReason: 'failed' });
  });

  it('is made again when the wallet does not take it, from the state before it', async () => {
    const world = await openPorts();
    world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    const port = await world.openShieldedPort();
    await port.reject(await port.pass());
    const pass = await passed(port);
    expect(pass.coins).toHaveLength(1);
    expect(port.stats()).toMatchObject({ failedPasses: 1, lastReason: 'failed' });
  });

  it('is one that ran longer than the watchdog allows', async () => {
    const world = await openPorts({}, { timing: { passWatchdogMs: 150 } });
    world.append();
    const port = await world.openShieldedPort();
    let isHung = true;
    world.shielded.intercept = (_, answer) => (isHung ? new Promise(() => undefined) : answer);
    await expect(port.pass()).rejects.toThrow('did not end within 150 ms');
    isHung = false;
    expect((await passed(port)).height).toBe(1);
  });

  it('follows itself without a private call for a coin whose nullifier waits for a second read', async () => {
    const world = await openPorts();
    const coin = world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    await until(() => port.following().live);
    world.shielded.nullifier(coin.nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.append(2);
    expect((await passed(port)).complete).toBe(false);
    expect(port.following().waiting).toBe(true);
    world.append();
    const settled = await passed(port);
    expect(settled.coins[0].status.kind).toBe('unspent');
    expect(port.stats().lastReason).toBe('unsettled');
    expect(port.following().waiting).toBe(false);
  });
});

describe('an output whose ciphertext names a coin it does not hold', () => {
  it('makes two more passes after the retry time each, and the part never waits for them', async () => {
    const lines: string[] = [];
    const world = await openPorts({ retrySeconds: 0.1, onLog: (line) => void lines.push(line) });
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    world.shielded.receive(zswapKeys(9), { value: 1_000n }, { ciphertext: zswapKeys() });
    world.shielded.receive(zswapKeys(), { value: 7n });
    world.append(2);
    expect((await passed(port)).coins.map(({ value }) => value)).toEqual([7n]);
    const waits = [port.following().waiting];
    port.onFollowing(({ waiting }) => void waits.push(waiting));
    for (let tries = 0; tries < 2; tries += 1) {
      const started = performance.now();
      const pass = port.pass();
      world.append(2);
      await pass;
      expect(performance.now() - started).toBeGreaterThan(80);
      expect(port.following()).toMatchObject({ waiting: false, refused: undefined });
      port.accept(await pass);
      expect(port.stats().lastReason).toBe('another try');
    }
    await settle(200);
    expect(waits).not.toContain(true);
    expect(port.stats()).toMatchObject({ passes: 4, failedPasses: 0 });
    expect(lines.filter((line) => /could not be read/.test(line))).toHaveLength(1);
  });
});

describe('a restored part', () => {
  it('probes first, and passes only for what the gap held', async () => {
    const world = await openPorts();
    world.dust.register(dustKey(), { value: NIGHT });
    world.append();
    const before = await world.openDustPort();
    await passed(before);
    const saved = await before.save();
    await before.close();
    world.append(3);
    world.callsMade();

    const quiet = await world.openDustPort(saved);
    expect(quiet.following().reached).toBe(1);
    await until(() => quiet.following().reached === 4);
    await settle();
    expect(world.callsMade()).toEqual([]);
    expect(quiet.stats()).toMatchObject({ passes: 0, probes: 1, matches: 0 });
    await quiet.close();

    world.dust.register(dustKey(), { value: NIGHT });
    world.append();
    const moved = await world.openDustPort(saved);
    expect((await passed(moved)).chains).toHaveLength(2);
    expect(moved.stats()).toMatchObject({ passes: 1, probes: 1, lastReason: 'match' });
  });

  it('makes a pass with no match for what the saved state still waited for', async () => {
    const world = await openPorts();
    const coin = world.shielded.receive(zswapKeys(), { value: 5n });
    world.append();
    world.shielded.nullifier(coin.nullifier.slice(0, 14) + 'ab'.repeat(25));
    world.append();
    const before = await world.openShieldedPort();
    expect((await passed(before)).complete).toBe(false);
    const saved = await before.save();
    await before.close();
    world.append();
    const port = await world.openShieldedPort(saved);
    expect((await passed(port)).coins[0].status.kind).toBe('unspent');
    expect(port.stats().lastReason).toBe('unsettled');
  });

  it('is not live from a failed probe until one succeeds, and says so', async () => {
    const world = await openPorts({ retrySeconds: 0.2 });
    world.append();
    const before = await world.openShieldedPort();
    await passed(before);
    await until(() => before.following().live);
    const saved = await before.save();
    let isAway = true;
    world.shielded.intercept = (_, answer) => (isAway ? { status: 400, body: '' } : answer);
    const port = await world.openShieldedPort(saved);
    const told: boolean[] = [];
    port.onFollowing(({ live }) => told.push(live));
    await until(() => !port.following().live);
    expect(port.following()).toMatchObject({ reached: 1, waiting: false });
    // The other part of the wallet read nothing, and hears the server.
    expect(before.following().live).toBe(true);
    isAway = false;
    await until(() => port.following().live);
    expect(told).toContain(false);
    expect(told.at(-1)).toBe(true);
  });

  it('makes the pass that is due though its probe gets no answer', async () => {
    const world = await openPorts({ retrySeconds: 60 }, { timing: { requestMs: 60_000 } });
    world.append();
    const before = await world.openShieldedPort();
    await passed(before);
    const saved = await before.save();
    world.append();
    const asked = Promise.withResolvers<void>();
    let isProbe = true;
    world.shielded.intercept = (_, answer) => {
      if (!isProbe) return answer;
      isProbe = false;
      asked.resolve();
      return new Promise(() => undefined);
    };
    const port = await world.openShieldedPort(saved);
    await asked.promise;
    port.demand('spend');
    expect((await passed(port)).height).toBe(2);
    expect(port.following()).toMatchObject({ reached: 2, waiting: false });
  });

  it.each(['a probe', 'a pass'])('ends %s that is told 429 without end when the watchdog says', async (what) => {
    const world = await openPorts({}, { timing: { passWatchdogMs: 150 } });
    world.append();
    const before = await world.openShieldedPort();
    await passed(before);
    const saved = await before.save();
    world.shielded.intercept = () => ({ status: 429, headers: { 'retry-after': '0' }, body: '' });
    const port = await world.openShieldedPort(saved);
    if (what === 'a pass') {
      port.demand('spend');
      await expect(port.pass()).rejects.toThrow('did not end within 150 ms');
    }
    await until(() => !port.following().live);
    await until(() => port.stats().probes > 1);
  });

  it('says that the chain is another one when its probe finds another block at its height', async () => {
    const changes: Error[] = [];
    const world = await openPorts({ onChainChanged: (error) => void changes.push(error) });
    world.append();
    const before = await world.openShieldedPort();
    await passed(before);
    const saved = await before.save();
    expect(changes).toEqual([]);
    world.standIn.umbradb.fault(/manifest/, {
      kind: 'edit',
      edit: (text) => text.replaceAll(world.chain.at(1).hash, 'cd'.repeat(32)),
    });
    const port = await world.openShieldedPort(saved);
    await until(() => changes.length > 0);
    expect(changes[0].message).toMatch('another chain');
    expect(port.following().refused).toMatch('another chain');
  });

  it('asks again when its probe fails', async () => {
    const world = await openPorts();
    world.append();
    const before = await world.openShieldedPort();
    await passed(before);
    const saved = await before.save();
    world.append();
    let refusals = 0;
    world.shielded.intercept = (request, answer) => {
      refusals += 1;
      return refusals <= 2 ? { status: 400, body: '' } : answer;
    };
    const port = await world.openShieldedPort(saved);
    await until(() => port.following().reached === 2);
    expect(port.stats().probes).toBeGreaterThan(1);
  });
});

describe('an output told by the block follower', () => {
  it('is read by a pass, and one the wallet already holds makes none', async () => {
    const world = await openPorts();
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    const coin = world.shielded.receive(zswapKeys(), { value: 5n }, { ciphertext: false });
    world.append();
    port.found([coin]);
    expect(port.following().waiting).toBe(true);
    expect((await passed(port)).coins.map(({ value }) => value)).toEqual([5n]);
    expect(port.stats().lastReason).toBe('found output');
    port.found([coin]);
    expect(port.following().waiting).toBe(false);
  });

  it('is read by the next pass when it is told while one waits for the wallet', async () => {
    const world = await openPorts({ retrySeconds: 60 });
    world.append();
    const port = await world.openShieldedPort();
    const first = await port.pass();
    const coin = world.shielded.receive(zswapKeys(), { value: 5n }, { ciphertext: false });
    world.append();
    port.found([coin]);
    port.accept(first);
    expect((await passed(port)).coins).toHaveLength(1);
    expect(port.stats().lastReason).toBe('found output');
  });
});

describe("the Dust part's own clock", () => {
  // Three hours of grace, less the hour a transaction lives and a quarter for the pass.
  const COVERED_MS = 3 * 3_600_000 - 3_600_000 - 900_000;

  it('makes a pass before the state stops covering a transaction, a restored one too, when it is asked to', async () => {
    let now = 0;
    const world = await openPorts({ dustAutoRead: true }, { platform: { now: () => now } });
    world.append();
    now = world.chain.last.timeMs;
    const port = await world.openDustPort();
    await passed(port);
    const saved = await port.save();

    world.standIn.append({ timeMs: now + COVERED_MS });
    now += COVERED_MS - 50;
    const next = port.pass();
    await settle();
    // Not a moment before: the wait is by the clock, which stands still.
    expect(port.stats().passes).toBe(1);
    now += 50;
    port.accept(await next);
    expect(port.stats()).toMatchObject({ passes: 2, lastReason: 'auto read' });

    const restored = await world.openDustPort(saved);
    await passed(restored);
    expect(restored.stats().lastReason).toBe('auto read');
  });

  it('makes none when it is not asked to', async () => {
    let now = 0;
    const world = await openPorts({}, { platform: { now: () => now } });
    world.append();
    now = world.chain.last.timeMs;
    const port = await world.openDustPort();
    await passed(port);
    now += 2 * COVERED_MS;
    world.standIn.append({ timeMs: now });
    void port.pass().catch(() => undefined);
    await settle();
    expect(port.stats().passes).toBe(1);
  });
});

describe('the report of a pass', () => {
  it('says why it was made, for which block, and what the wallet did with it', async () => {
    const reports: PassReport[] = [];
    const world = await openPorts({ onPass: (report) => void reports.push(report) });
    world.append();
    const port = await world.openDustPort();
    const first = await port.pass();
    expect(reports).toEqual([]);
    port.accept(first);
    const { height, blockTimeMs, ms } = first;
    expect(reports).toEqual([{ area: 'dust', reason: 'first', outcome: 'taken', height, blockTimeMs, ms }]);

    world.append();
    port.demand('spend');
    const second = await port.pass();
    await port.reject(second);
    expect(reports[1]).toMatchObject({ reason: 'spend', outcome: 'refused', height: second.height });
  });

  it('is made for one that failed, and not for one that its caller ended', async () => {
    const reports: PassReport[] = [];
    const world = await openPorts({ onPass: (report) => void reports.push(report) });
    world.append();
    world.dust.intercept = () => ({ status: 400, body: '' });
    const port = await world.openDustPort();
    await expect(port.pass()).rejects.toThrow();
    expect(reports).toEqual([
      // Type cast required because: vitest types its matchers as `any`.
      { area: 'dust', reason: 'first', outcome: 'failed', ms: expect.any(Number) as number },
    ]);

    world.dust.intercept = () => new Promise(() => undefined);
    const leaving = new AbortController();
    const left = expect(port.pass(leaving.signal)).rejects.toThrow('nobody waits');
    await settle();
    leaving.abort(new Error('nobody waits'));
    await left;
    expect(reports).toHaveLength(1);
  });
});

describe('closing a port', () => {
  it('ends a pass that is not due, and one the wallet has not answered', async () => {
    const world = await openPorts();
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    await until(() => port.following().live);
    const waiting = expect(port.pass()).rejects.toThrow(ConnectionClosedError);
    await port.close();
    await waiting;
    await expect(port.pass()).rejects.toThrow(ConnectionClosedError);
    const { messages } = port.stats();
    world.append(2);
    await settle();
    expect(port.stats().messages).toBe(messages);

    const other = await world.openDustPort();
    const pass = await other.pass();
    await other.close();
    // The wallet may answer late: there is nothing left to answer.
    other.accept(pass);
    await other.reject(pass);
  });

  it('logs no failure of a pass it ended, nor of one its caller ended', async () => {
    const lines: string[] = [];
    const world = await openPorts({ onLog: (line) => void lines.push(line) });
    world.append();
    world.dust.intercept = () => new Promise(() => undefined);
    const [closed, left] = [await world.openDustPort(), await world.openDustPort()];
    const leaving = new AbortController();
    const ends = [
      expect(closed.pass()).rejects.toThrow(ConnectionClosedError),
      expect(left.pass(leaving.signal)).rejects.toThrow('nobody waits'),
    ];
    await until(() => closed.following().waiting && left.following().waiting);
    await settle();
    leaving.abort(new Error('nobody waits'));
    await closed.close();
    await Promise.all(ends);
    await left.close();
    expect(lines).toEqual([]);
  });

  it('leaves no timer, whether a pass is hung, waits for its retry, or a probe does', async () => {
    const RETRY_MS = 86_400_000;
    const started = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    later(() => Promise.resolve(vi.restoreAllMocks()));
    const world = await openPorts({ retrySeconds: RETRY_MS / 1000 }, { timing: { passWatchdogMs: RETRY_MS } });
    world.append();
    const port = await world.openShieldedPort();
    await passed(port);
    const saved = await port.save();
    world.append();

    world.shielded.intercept = () => ({ status: 400, body: '' });
    const probing = await world.openShieldedPort(saved);
    const retrying = await world.openShieldedPort();
    await expect(retrying.pass()).rejects.toThrow();
    const retried = expect(retrying.pass()).rejects.toThrow(ConnectionClosedError);
    world.dust.intercept = () => new Promise(() => undefined);
    const hung = await world.openDustPort();
    const never = expect(hung.pass()).rejects.toThrow(ConnectionClosedError);
    await settle();
    await Promise.all([port, probing, retrying, hung].map((each) => each.close()));
    await Promise.all([retried, never]);

    const long = started.mock.results.filter((_, i) => (started.mock.calls[i][1] ?? 0) > RETRY_MS - 1_000);
    // The watchdogs of three passes and the probe, the wait for the retried pass, and the probe's. A frame that comes
    // during a wait starts its timer again.
    expect(long.length).toBeGreaterThanOrEqual(6);
    for (const { value } of long) expect(cleared).toHaveBeenCalledWith(value);
  });
});
