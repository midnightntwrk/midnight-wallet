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
import { MerkleTreeCollapsedUpdate, ZswapChainState, ZswapOffer, ZswapOutput } from '@midnightntwrk/ledger-v9';
import { describe, expect, it } from 'vitest';
import { nodePlatform } from '../../src/platform/node.js';
import { buildDust, buildShielded, collapsedUpdate } from '../../src/private/build.js';
import { fromHex, toHex } from '../../src/private/bytes.js';
import { StateMismatchError } from '../../src/private/errors.js';
import { openTreeHash } from '../../src/private/kernel.js';
import { GroupedTree } from '../../src/vendor/umbradb/private-sync/merkle/index.js';
import { onlyLoopback } from '../standin/index.js';
import { dustKey, openWorld, passed, zswapKeys } from './setup.js';

onlyLoopback();

describe('a ledger state built from a pass', () => {
  it('takes collapsed updates of the same bytes the ledger makes', async () => {
    const hash = await openTreeHash(nodePlatform);
    const keys = zswapKeys();
    const outputs = Array.from({ length: 13 }, (_, i) =>
      ZswapOutput.new(
        { nonce: i.toString(16).padStart(64, '0'), type: '00'.repeat(32), value: BigInt(i) },
        0,
        keys.coinPublicKey,
        keys.encryptionPublicKey,
      ),
    );
    const [first, ...others] = outputs.map((output) => ZswapOffer.fromOutput(output));
    const offer = others.reduce((all, one) => all.merge(one), first);
    const [chain] = new ZswapChainState().tryApply(offer);
    const state = chain.postBlockUpdate(new Date(1_750_000_000_000), 3_600n);

    const tree = new GroupedTree(hash);
    for (const { commitment } of offer.outputs) tree.append(fromHex(commitment));
    tree.commit();
    const material = {
      size: tree.size,
      root: toHex(tree.root()),
      openRoot: toHex(tree.openRoot()),
      closedRoots: tree.closedRoots(),
      groups: new Map([[0, tree.record(0)]]),
    };
    for (const [start, end] of [
      [0, 12],
      [0, 0],
      [3, 12],
      [4, 7],
      [5, 11],
      [12, 12],
    ] as const) {
      const made = new MerkleTreeCollapsedUpdate(state, BigInt(start), BigInt(end)).serialize();
      expect(toHex(collapsedUpdate(hash, material, start, end + 1))).toBe(toHex(made));
    }
  });

  it('is refused when its root or its size is not the manifest’s', async () => {
    const world = await openWorld();
    const keys = zswapKeys();
    world.shielded.strangers(300);
    world.shielded.receive(keys, { value: 5n });
    world.dust.register(dustKey(), { value: 5n });
    world.append();
    const hash = await openTreeHash(world.context.platform);
    const pass = await passed(await world.openShielded(keys));
    const dust = await passed(await world.openDust(dustKey()));

    const [coin] = pass.coins;
    const root = 'ab'.repeat(31) + '00';
    expect(() => buildShielded(hash, { ...pass, tree: { ...pass.tree, root } }, keys)).toThrow(StateMismatchError);
    expect(() => buildShielded(hash, { ...pass, coins: [{ ...coin, value: 6n }] }, keys)).toThrow(StateMismatchError);
    const { chains, generationTree } = dust;
    const richer = { ...chains[0], generation: { ...chains[0].generation, value: 6n } };
    expect(() => buildDust(hash, { ...dust, chains: [richer] }, dustKey(), [])).toThrow(StateMismatchError);
    const other = { ...dust, generationTree: { ...generationTree, root } };
    expect(() => buildDust(hash, other, dustKey(), [])).toThrow(StateMismatchError);
  });

  it('holds a reserved Dust coin back until its time, and names a reservation of a coin it does not have', async () => {
    const world = await openWorld();
    const key = dustKey();
    world.dust.register(key, { value: 5_000_000n });
    world.dust.register(key, { value: 6_000_000n });
    world.append();
    const pass = await passed(await world.openDust(key));
    const [{ current: held }, { current: free }] = pass.chains;
    const until = new Date(pass.blockTimeMs + 60_000);

    const hash = await openTreeHash(world.context.platform);
    const reserved = [
      { nullifier: held.nullifier, until },
      { nullifier: 7n, until },
    ];
    const { state, notHeld } = buildDust(hash, pass, key, reserved);
    expect(state.utxos.map(({ nonce }) => nonce)).toEqual([free.nonce]);
    expect(notHeld).toEqual([7n]);
    expect(state.syncTime).toEqual(new Date(pass.blockTimeMs));
    const later = state.processTtls(new Date(until.getTime() + 1_000));
    expect(later.utxos.map(({ nonce }) => nonce).toSorted()).toEqual([free.nonce, held.nonce].toSorted());

    const past = buildDust(hash, pass, key, [{ nullifier: held.nullifier, until: new Date(pass.blockTimeMs - 1_000) }]);
    expect(past.state.utxos).toHaveLength(2);
  });

  it('is an empty state for an empty chain', async () => {
    const world = await openWorld();
    const hash = await openTreeHash(world.context.platform);
    const shielded = await passed(await world.openShielded(zswapKeys()));
    const dust = await passed(await world.openDust(dustKey()));
    expect(buildShielded(hash, shielded, zswapKeys()).firstFree).toBe(0n);
    expect(buildDust(hash, dust, dustKey(), []).state.commitmentTreeFirstFree).toBe(0n);
  });
});
