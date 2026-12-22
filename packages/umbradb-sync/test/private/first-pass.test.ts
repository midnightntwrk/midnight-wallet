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
import { onlyLoopback } from '../standin/index.js';
import { dustKey, openWorld, passed, zswapKeys } from './setup.js';
import { ledgerMs } from '../standin/chain.js';

onlyLoopback();

describe('a first pass', () => {
  it('finds the coins of the wallet among others and gives a Zswap state of the root in the manifest', async () => {
    const world = await openWorld();
    const keys = zswapKeys();
    world.shielded.strangers(3);
    const first = world.shielded.receive(keys, { value: 5n });
    world.shielded.strangers(300);
    const second = world.shielded.receive(keys, { value: 7n, type: '11'.repeat(32) });
    world.append(3);
    world.shielded.spend(first, { transactionIndex: 2 });
    world.append();

    const sync = await world.openShielded(keys);
    const pass = await passed(sync);

    expect(pass.complete).toBe(true);
    expect(pass.coins.map(({ value, status }) => [value, status])).toEqual([
      [5n, { kind: 'spent', height: 4, transactionIndex: 2, nullifierEntry: 0 }],
      [7n, { kind: 'unspent' }],
    ]);
    const state = buildShielded(await openTreeHash(world.context.platform), pass, keys);
    expect([...state.coins].map(({ nonce, mt_index }) => [nonce, mt_index])).toEqual([[second.nonce, 304n]]);
  });

  it('follows a registration over its spends and gives a Dust state of the roots in the manifest', async () => {
    const world = await openWorld();
    const key = dustKey();
    world.dust.strangers(5);
    const first = world.dust.register(key, { value: 5_000_000n });
    world.append(4);
    world.dust.strangers(300);
    const second = world.dust.spend(key, first, { fee: 10n });
    world.append(4);
    const third = world.dust.spend(key, second, { fee: 20n });
    world.dust.strangerSpends(4);
    world.append();
    world.dust.end(third);
    world.append();

    const sync = await world.openDust(key);
    const pass = await passed(sync);

    expect(pass.complete).toBe(true);
    expect(pass.chains).toHaveLength(1);
    const [chain] = pass.chains;
    expect(chain.settled).toBe(true);
    expect(chain.spends.map(({ fee }) => fee)).toEqual([10n, 20n]);
    expect(chain.current.nonce).toBe(third.coin.nonce);
    expect(chain.generation.endedAtMs).toBe(ledgerMs(world.chain.last.timeMs));
    const { state, notHeld } = buildDust(await openTreeHash(world.context.platform), pass, key, []);
    expect(state.utxos.map(({ nonce }) => nonce)).toEqual([third.coin.nonce]);
    expect(notHeld).toEqual([]);
  });
});
