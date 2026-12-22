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
import type { Observable } from 'rxjs';
import type { StandInBlock } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { startDust, startShielded } from '../support/wallets.js';
import { aWhile, openConnection, startWorld, stopAll, type World } from '../support/world.js';

afterEach(stopAll);

const parts = {
  shielded: async (world: World) => {
    const part = await startShielded(world);
    return {
      ...part,
      give: (block: StandInBlock) => part.port.give(part.ledger.pass(block)),
      /** The same wallet from its save, on a connection of its own. */
      again: async () => {
        const saved = await part.part.save([]);
        const given = { ledger: part.ledger, snapshot: await part.wallet.serializeState(), saved };
        await world.connection.close();
        return async () => {
          const { connection } = await openConnection(world.standIn, options, timing);
          return { connection, ...(await startShielded(world, { ...given, connection })) };
        };
      },
    };
  },
  dust: async (world: World) => {
    const part = await startDust(world);
    return {
      ...part,
      give: (block: StandInBlock) => part.port.give(part.ledger.pass(block)),
      again: async () => {
        const saved = await part.part.save([]);
        const given = { ledger: part.ledger, snapshot: await part.wallet.serializeState(), saved };
        await world.connection.close();
        return async () => {
          const { connection } = await openConnection(world.standIn, options, timing);
          return { connection, ...(await startDust(world, { ...given, connection })) };
        };
      },
    };
  },
};

/** No advance comes while a test runs, nor a silence that would change what the wallet is told. */
const timing = { advanceMs: 600_000, silenceMs: 60_000 };
const options = { maxBehindBlocks: 2 };

describe.each(['shielded', 'dust'] as const)('the %s part more than `maxBehindBlocks` behind', (area) => {
  const inStep = async () => {
    const world = await startWorld({ options, timing });
    const part = await parts[area](world);
    part.give(world.standIn.append());
    await until(part.isSynced);
    return { world, part };
  };

  const append = (world: World, count: number): number => {
    Array.from({ length: count }, () => world.standIn.append());
    return world.chain.last.height;
  };

  /** UmbraDB is away while the chain grows, for longer than the node's head is kept. @returns The newest height. */
  const outage = async ({ world, part }: Awaited<ReturnType<typeof inStep>>, count: number): Promise<number> => {
    part.port.follow({ live: false });
    await until(() => !part.state().progress.isConnected);
    const newest = append(world, count);
    await until(() => world.connection.blocks.height === newest);
    await aWhile();
    part.port.follow({ live: true });
    await until(() => part.state().progress.isConnected);
    return newest;
  };

  /** Counts what the wallet is told from now on. */
  const told = ({ wallet }: Awaited<ReturnType<(typeof parts)['dust' | 'shielded']>>) => {
    const seen: unknown[] = [];
    const states: Observable<unknown> = wallet.state;
    states.subscribe((state) => void seen.push(state));
    const { length } = seen;
    return () => seen.length - length;
  };

  it('should read synced as soon as a restored one has compared what it missed', async () => {
    const { world, part } = await inStep();
    const { height } = world.chain.last;
    const reopen = await part.again();
    const newest = append(world, 7);
    const again = await reopen();
    // The first status goes out before anything was compared.
    again.port.follow({ reached: height, waiting: false });
    await until(() => again.state().progress.isConnected);
    await aWhile();
    expect(again.isSynced()).toBe(false);

    again.port.follow({ reached: newest });
    await until(again.isSynced, 1_000);
    expect(again.state().progress.appliedIndex).toBe(BigInt(newest));
  });

  it('should read synced as soon as it has compared what an outage left out', async () => {
    const running = await inStep();
    const { part } = running;
    const newest = await outage(running, 7);
    await aWhile();
    expect(part.isSynced()).toBe(false);

    part.port.follow({ reached: newest });
    await until(part.isSynced, 1_000);
  });

  it('should be told once for each height it reaches on the way, and of none once it reads synced', async () => {
    const running = await inStep();
    const { world, part } = running;
    const from = world.chain.last.height;
    const newest = await outage(running, 9);

    const count = told(part);
    await aWhile();
    expect(count()).toBe(0);
    part.port.follow({ reached: from + 3 });
    await aWhile();
    expect(count()).toBe(1);
    part.port.follow({ reached: from + 7 });
    await until(part.isSynced, 1_000);
    expect(count()).toBe(2);
    part.port.follow({ reached: newest });
    await aWhile();
    expect(count()).toBe(2);
  });

  it('should read synced as soon as the node answers again', async () => {
    const { world, part } = await inStep();
    await world.standIn.node.down();
    await aWhile();
    part.port.follow({ live: false });
    part.port.follow({ live: true });
    await until(() => world.lines.some((line) => line.includes('the node did not give its finalized head')));
    await aWhile();
    expect(part.state().progress.isConnected).toBe(false);
    await world.standIn.node.up();
    await until(part.isSynced, 2_000);
  });
});

describe('a shielded part whose followed blocks are behind what it compared', () => {
  it('should read synced as soon as the blocks are read', async () => {
    const world = await startWorld({ options, timing });
    const part = await startShielded(world);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    part.port.follow({ live: false });
    await until(() => !part.state().progress.isConnected);

    const answered = Promise.withResolvers<void>();
    world.standIn.umbradb.fault('/chain/blocks', { kind: 'slow', until: answered.promise });
    Array.from({ length: 7 }, () => world.standIn.append());
    await aWhile();
    part.port.follow({ live: true, reached: world.chain.last.height });
    await until(() => part.state().progress.isConnected);
    await aWhile();
    expect(part.isSynced()).toBe(false);
    answered.resolve();
    await until(part.isSynced, 1_000);
  });
});
