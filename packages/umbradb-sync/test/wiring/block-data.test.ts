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
import { DustLocalState, LedgerParameters } from '@midnightntwrk/ledger-v9';
import { ScaleBigInt } from '@midnightntwrk/wallet-sdk-address-format';
import { Encoding } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { failureOf, until } from '../umbradb/setup.js';
import { later, MINUTE_MS, payingWallet } from './support/paying.js';
import { rootHex } from './support/shielded.js';
import { startDust } from './support/wallets.js';
import { aWhile, stopAll } from './support/world.js';

afterEach(stopAll);

/** A root as the SDK writes the one of its own state. */
const scaled = (root: bigint | undefined): string => Encoding.encodeHex(ScaleBigInt.encode(root ?? 0n));

/** A wallet whose Dust pass was at a block with 41 shielded outputs. */
const passed = async () => {
  const paying = await payingWallet({
    start: (world) => {
      world.areas.shielded.set(0, { commitments: { entries: 41 } });
      return startDust(world);
    },
  });
  await until(() => paying.world.standIn.umbradb.requestsOf(`/shielded/${paying.block.height}/manifest`).length > 0);
  await aWhile(50);
  const { state } = paying.part.core();
  const expected = {
    height: paying.block.height,
    hash: paying.block.hash,
    timestamp: new Date(paying.block.timeMs),
    protocolVersion: paying.block.protocolVersion,
    zswapEndIndex: 41,
    dustCommitmentEndIndex: 1,
    dustGenerationEndIndex: 1,
    dustCommitmentMerkleTreeRoot: scaled(state.commitmentTreeRoot()),
    dustGenerationMerkleTreeRoot: scaled(state.generatingTreeRoot()),
  };
  return { ...paying, expected };
};

describe('block data', () => {
  it('should be of the newest block both private-sync modules serve', async () => {
    const { world, part, block, expected } = await passed();
    later(world, MINUTE_MS);
    world.areas.shielded.newest = block.height;
    const data = await part.part.blockData.newest();
    expect(data).toMatchObject(expected);
    expect(data.ledgerParameters.toString()).toBe(LedgerParameters.initialParameters().toString());
  });

  it('should be of the newest block of the Dust module alone without the shielded part', async () => {
    const { world, part, block } = await payingWallet({ options: { shielded: false } });
    const newest = later(world, MINUTE_MS);
    world.areas.shielded.newest = block.height;
    // The SDK gives the end of the shielded tree to nobody; its own simulator has the same 1 for it.
    expect(await part.part.blockData.newest()).toMatchObject({ height: newest.height, zswapEndIndex: 1 });
    expect(await part.part.blockData.at(block.height)).toMatchObject({ height: block.height, zswapEndIndex: 1 });
    world.areas.dust.oldest = newest.height;
    expect(await part.part.blockData.at(block.height)).toMatchObject({ height: block.height, zswapEndIndex: 1 });
    expect(world.standIn.umbradb.requestsOf(/^\/shielded\//)).toEqual([]);
  });

  it('should be there for the block of the last Dust pass after UmbraDB dropped its manifests', async () => {
    const { world, part, block, expected } = await passed();
    later(world, MINUTE_MS);
    world.areas.shielded.oldest = block.height + 1;
    world.areas.dust.oldest = block.height + 1;
    expect(await part.part.blockData.at(block.height)).toMatchObject(expected);
  });

  it('should be refused by name for a height nobody holds', async () => {
    const { world, part, block } = await passed();
    later(world, MINUTE_MS);
    world.areas.shielded.oldest = block.height;
    world.areas.dust.oldest = block.height;
    const error = await failureOf(part.part.blockData.at(0));
    expect(error).toMatchObject({ name: 'BlockNotHeldError', height: 0 });
  });

  it('should not call a height unheld because a read of it failed', async () => {
    const { world, part } = await passed();
    world.standIn.umbradb.fault('/shielded/0/manifest', { kind: 'answer', answer: { status: 200, body: '{}' } });
    const error = await failureOf(part.part.blockData.at(0));
    expect(error.name).not.toBe('BlockNotHeldError');
  });

  it('should be refused when the block and the trees are of two chains', async () => {
    const { world, part, block } = await passed();
    world.standIn.umbradb.fault('/chain/block', {
      kind: 'edit',
      edit: (text) => text.replace(block.hash, 'ab'.repeat(32)),
    });
    await expect(part.part.blockData.at(block.height)).rejects.toThrow('has two hashes');
  });

  it('should have an empty tree’s root as the SDK writes it', async () => {
    const { world, part } = await passed();
    const empty = '00'.repeat(32);
    world.areas.dust.set(0, {
      paths: { leaves: 0, root: empty, openRoot: empty },
      'first-coins': { entries: 0 },
      'generation-paths': { root: empty, openRoot: empty },
    });
    const { dustCommitmentMerkleTreeRoot } = await part.part.blockData.newest();
    const nothing = new DustLocalState(LedgerParameters.initialParameters().dust);
    expect(rootHex(nothing.commitmentTreeRoot())).toBe(empty);
    expect(dustCommitmentMerkleTreeRoot).toBe(scaled(nothing.commitmentTreeRoot()));
  });
});
