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
import type { Observable } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ShieldedPortFactory } from '../../../src/ports/types.js';
import { defaultTiming } from '../../../src/umbradb/timing.js';
import { ConnectError } from '../../../src/wiring/types.js';
import type { StandInBlock } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { aWhile, startWorld, stopAll, type World } from '../support/world.js';
import { ShieldedLedger } from '../support/shielded.js';
import { SHIELDED_KEYS, startDust, startShielded } from '../support/wallets.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await stopAll();
});

const parts = {
  shielded: async (world: World) => {
    const part = await startShielded(world);
    return { ...part, give: (block: StandInBlock) => part.port.give(part.ledger.pass(block)) };
  },
  dust: async (world: World) => {
    const part = await startDust(world);
    return { ...part, give: (block: StandInBlock) => part.port.give(part.ledger.pass(block)) };
  },
};

describe.each(['shielded', 'dust'] as const)('the readiness of the %s part', (area) => {
  /** The part, in step after its first pass. */
  const inStep = async (given: Parameters<typeof startWorld>[0] = {}) => {
    const world = await startWorld(given);
    const part = await parts[area](world);
    part.give(world.standIn.append());
    await until(part.isSynced);
    return { world, part };
  };

  it('should not read synced before its first pass was applied', async () => {
    const world = await startWorld();
    const part = await parts[area](world);
    await aWhile();
    expect(part.isSynced()).toBe(false);
    expect(part.state().progress.isConnected).toBe(false);
    part.give(world.standIn.append());
    await until(part.isSynced);
  });

  it('should not be connected after each failed pass, and be again after the next good one', async () => {
    const { world, part } = await inStep();
    for (const attempt of [1, 2, 3]) {
      part.port.follow({ waiting: true });
      part.port.fail(new Error(`the read failed ${attempt}`));
      await until(() => world.lines.some((line) => line.includes(`the read failed ${attempt}`)));
      await until(() => !part.state().progress.isConnected);
    }
    await aWhile();
    expect(part.state().progress.isConnected).toBe(false);

    part.give(world.standIn.append());
    await until(part.isSynced);
  });

  it('should not be connected while UmbraDB sends nothing, and be again when it does', async () => {
    const { part } = await inStep();
    part.port.follow({ live: false });
    await until(() => !part.state().progress.isConnected);
    part.port.follow({ live: true });
    await until(part.isSynced);
  });

  it('should not be connected while an answer of UmbraDB is refused, and be again after a whole pass', async () => {
    const { world, part } = await inStep();
    part.port.follow({ refused: 'a root is not the manifest’s' });
    await until(() => !part.state().progress.isConnected);
    await aWhile();
    expect(part.state().progress.isConnected).toBe(false);
    expect(world.lines.filter((line) => line.includes('a root is not the manifest’s'))).toHaveLength(1);

    part.give(world.standIn.append());
    await until(part.isSynced);
  });

  it('should not be connected while the node cannot be read, and be again when it answers', async () => {
    const { world, part } = await inStep();
    await world.standIn.node.down();
    await until(() => !part.state().progress.isConnected);
    expect(world.lines).toContain(`${area}: not connected: the node did not give its finalized head`);
    await world.standIn.node.up();
    await until(part.isSynced);
  });

  it('should not be connected while the node does not answer in time', async () => {
    const { world, part } = await inStep();
    const end = world.standIn.node.fault(/./, { kind: 'slow', until: 1_500 });
    await until(() => !part.state().progress.isConnected);
    end();
    await until(part.isSynced);
  });

  it('should read as catching up while a match waits for its pass', async () => {
    const { world, part } = await inStep();
    part.port.follow({ waiting: true });
    await until(() => !part.isSynced());
    expect(part.state().progress.isConnected).toBe(true);
    part.give(world.standIn.append());
    await until(part.isSynced);
  });

  it('should read as catching up when it falls behind the node’s head, whatever UmbraDB says', async () => {
    // The usual limit for the node's answer: a busy machine is not a node that does not answer.
    const timing = { silenceMs: defaultTiming.silenceMs };
    const { world, part } = await inStep({ options: { maxBehindBlocks: 5 }, timing });
    // The node's head moves on between the two answers a read of it takes.
    world.standIn.node.fault('chain_getFinalizedHead', { kind: 'slow', until: 60 });
    world.standIn.node.finalizedHeight = world.chain.last.height + 5;
    await aWhile();
    expect(part.isSynced()).toBe(true);
    world.standIn.node.finalizedHeight = world.chain.last.height + 6;
    await until(() => !part.isSynced());
    expect(part.state().progress.isConnected).toBe(true);

    const blocks = Array.from({ length: 6 }, () => world.standIn.append());
    await until(() => world.connection.blocks.height === blocks.at(-1)?.height);
    part.port.follow({ reached: blocks.at(-1)?.height });
    await until(part.isSynced);
    expect(part.state().progress.appliedIndex).toBe(BigInt(world.chain.last.height));
  });

  it('should be out of step for good once the connection ended, with the reason', async () => {
    const { world, part } = await inStep();
    world.connection.end(new ConnectError('wrong-chain', 'the protocol version changed'));
    await until(() => !part.state().progress.isConnected);
    part.give(world.standIn.append());
    await aWhile();
    expect(part.state().progress.isConnected).toBe(false);
    expect(part.port.accepted).toHaveLength(1);
    expect(world.lines).toContain(`${area}: not connected: the protocol version changed`);
  });

  it('should tell the wallet where it stands once an advance, and not in between', async () => {
    const { part } = await inStep();
    const seen: unknown[] = [];
    const states: Observable<unknown> = part.wallet.state;
    const watching = states.subscribe((state) => void seen.push(state));
    await aWhile(400);
    watching.unsubscribe();
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.length).toBeLessThan(15);
  });

  it('should close its port and stop with the connection', async () => {
    // An advance this long is no other timer's wait.
    const advanceMs = 54_321;
    const started = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const { world, part } = await inStep({ timing: { advanceMs } });
    await world.connection.close();
    const ticks = started.mock.results.filter((_, index) => started.mock.calls[index]?.[1] === advanceMs);
    expect(ticks).toHaveLength(1);
    expect(cleared).toHaveBeenCalledWith(ticks[0]?.value);
    expect(part.port.isClosed).toBe(true);
    await aWhile(50);
    const { progress } = part.state();
    part.port.follow({ live: false });
    await aWhile();
    expect(part.state().progress).toBe(progress);
  });
});

describe('a class of one wallet', () => {
  it('should refuse the keys of another wallet, and go on with its own', async () => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    const keys = { v8: SHIELDED_KEYS.v8, v9: ShieldedLedger.keysOf(new Uint8Array(32).fill(9)) };
    const feeds = part.wallet.start(keys);
    await feeds.catch(() => undefined);
    await aWhile();
    expect(part.openedWith).toHaveLength(1);
    expect(part.port.accepted).toHaveLength(1);
  });
});

describe('a port that cannot be opened', () => {
  it('should leave the part not connected and be opened again', async () => {
    const world = await startWorld();
    const tries = { count: 0 };
    const inner = await startShielded(world, { isIdle: true });
    const openPort: ShieldedPortFactory = () => {
      tries.count += 1;
      return tries.count < 3 ? Promise.reject(new Error('the scan did not start')) : Promise.resolve(inner.port);
    };
    const part = await startShielded(world, { openPort });
    inner.port.give(inner.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    expect(tries.count).toBe(3);
    expect(world.lines).toContain('shielded: not connected: the scan did not start');
  });
});
