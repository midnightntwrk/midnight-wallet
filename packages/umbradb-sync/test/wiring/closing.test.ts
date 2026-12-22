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
import type { World } from './support/world.js';
import { until } from '../umbradb/setup.js';
import { PLENTY } from './support/paying.js';
import { OTHER } from '../unshielded/setup.js';
import { startDust, startShielded } from './support/wallets.js';
import { aWhile, startWorld, stopAll, tx } from './support/world.js';

afterEach(stopAll);

/** Closes the connection. @returns The lines it logs from then on. */
const linesAfterClose = async ({
  connection,
  lines,
}: Pick<World, 'connection' | 'lines'>): Promise<readonly string[]> => {
  const { length } = lines;
  await connection.close();
  await aWhile();
  return lines.slice(length);
};

describe('a connection that is closed', () => {
  it('should log nothing of the read a Dust pass left', async () => {
    const world = await startWorld();
    const part = await startDust(world);
    const block = world.standIn.append();
    const manifest = `/shielded/${block.height}/manifest`;
    world.standIn.umbradb.fault(manifest, { kind: 'slow', until: 1_000 });
    part.port.give(part.ledger.pass(block));
    await until(() => world.asked(manifest).length === 1);
    expect(await linesAfterClose(world)).toEqual([]);
  });

  it('should log nothing of a shielded transaction that is looked for', async () => {
    const world = await startWorld({ options: { historyBeforeSession: true } });
    const part = await startShielded(world);
    part.ledger.receive(5n);
    world.standIn.umbradb.fault('/chain/block', { kind: 'slow', until: 1_000 });
    const asked = world.asked('/chain/block').length;
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => world.asked('/chain/block').length > asked);
    expect(await linesAfterClose(world)).toEqual([]);
  });

  it('should log nothing of a Dust transaction that is looked for', async () => {
    const world = await startWorld();
    const part = await startDust(world);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    world.standIn.umbradb.fault('/chain/blocks', { kind: 'slow', until: 1_000 });
    const created = [part.ledger.night('arrives', PLENTY, world.chain.last.timeMs, OTHER)];
    part.port.give(part.ledger.pass(world.standIn.append({ transactions: [tx('arrives', { created })] })));
    await until(() => part.port.accepted.length === 2);
    expect(await linesAfterClose(world)).toEqual([]);
  });

  it('should log nothing of the node’s head that is read', async () => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    world.standIn.node.fault(/./, { kind: 'slow', until: 1_000 });
    const { length } = world.standIn.node.calls;
    await until(() => world.standIn.node.calls.length > length);
    expect(await linesAfterClose(world)).toEqual([]);
  });
});
