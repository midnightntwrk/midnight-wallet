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
/**
 * The block data the SDK and the facade ask for, from UmbraDB and from what the last Dust pass kept: nothing reads an
 * indexer. A height neither of them holds fails.
 */
import { LedgerParameters } from '@midnightntwrk/ledger-v9';
import { ScaleBigInt } from '@midnightntwrk/wallet-sdk-address-format';
import type { SyncService } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { type Effect, Encoding, Schema } from 'effect';
import type { DustPass, PassHead } from '../private/types.js';
import { UmbraAnswerError, UmbraRefusalError } from '../umbradb/errors.js';
import type { AreaClient } from '../umbradb/types.js';
import type { Manifest } from '../vendor/umbradb/private-sync/tables/manifest.js';
import type { UmbraConnection } from './types.js';

/** What the SDK reads of a block; the facade's `fetchBlockData` gives the same. */
export type BlockData = Effect.Effect.Success<
  ReturnType<SyncService.SyncService<unknown, unknown, unknown>['blockData']>
>;

export const HeldBlockSchema = Schema.Struct({
  height: Schema.Number,
  hash: Schema.String,
  timeMs: Schema.Number,
  /** False when the pass left records for the next one. */
  complete: Schema.Boolean,
});
/** The block of the last pass a part's wallet holds. */
export type HeldBlock = Schema.Schema.Type<typeof HeldBlockSchema>;

const TreeAtSchema = Schema.Struct({ size: Schema.Number, root: Schema.String });

export const HeldDustBlockSchema = Schema.Struct({
  ...HeldBlockSchema.fields,
  commitments: TreeAtSchema,
  generations: TreeAtSchema,
  /** The size of the shielded tree at the block; absent when it could not be read while UmbraDB served it. */
  zswapSize: Schema.optional(Schema.Number),
});
/** The block of the last Dust pass, with what block data needs of it once UmbraDB no longer serves its manifests. */
export type HeldDustBlock = Schema.Schema.Type<typeof HeldDustBlockSchema>;

export const heldBlock = ({ height, blockHash, blockTimeMs, complete }: PassHead): HeldBlock => ({
  height,
  hash: blockHash,
  timeMs: blockTimeMs,
  complete,
});

export const heldDustBlock = (pass: DustPass): HeldDustBlock => ({
  ...heldBlock(pass),
  commitments: { size: pass.commitmentTree.size, root: pass.commitmentTree.root },
  generations: { size: pass.generationTree.size, root: pass.generationTree.root },
});

/** The block of the last pass the wallet took. */
export const lastBlock = <Block extends HeldBlock>(
  restored: Block | undefined,
): { readonly get: () => Block | undefined; readonly set: (block: Block) => void } => {
  const last = { block: restored };
  return {
    get: () => last.block,
    set: (block) => {
      last.block = block;
    },
  };
};

/** Block data was asked for a height that no Dust pass kept and UmbraDB no longer serves. */
export class BlockNotHeldError extends Error {
  override readonly name = 'BlockNotHeldError';
  readonly height: number;
  constructor(height: number, options?: ErrorOptions) {
    super(`the block data of height ${height} is held by no Dust pass and is no longer served by UmbraDB`, options);
    this.height = height;
  }
}

export interface BlockDataSource {
  /** The newest block every private-sync module the wallet reads serves: also the facade's `fetchBlockData`. */
  readonly newest: () => Promise<BlockData>;
  /**
   * The data of one height: the last Dust pass's, or one still in UmbraDB's window.
   *
   * @throws BlockNotHeldError For any other height.
   */
  readonly at: (height: number) => Promise<BlockData>;
  /** Whether UmbraDB still has this block at its height. */
  readonly holds: (block: Pick<HeldBlock, 'height' | 'hash'>) => Promise<boolean>;
  /** The number of shielded outputs up to a height, for the block of a Dust pass that was just made. */
  readonly zswapSizeAt: (height: number) => Promise<number>;
}

/**
 * What stands for the number of shielded outputs where the shielded part is left out. The SDK's Dust wallet and facade
 * do not read it, and the SDK's own simulator gives the same.
 */
const NO_ZSWAP_SIZE = 1;

export const blockDataSource = (
  { client, options }: Pick<UmbraConnection, 'client' | 'options'>,
  held: () => HeldDustBlock | undefined,
): BlockDataSource => {
  const tells = 'the wallet prepares a transaction';
  const shielded = client.area('shielded');
  const dust = client.area('dust');

  const dataOf = async (height: number, trees: () => Promise<Trees>): Promise<BlockData> => {
    const [block, parameters, { hash, ...ends }] = await Promise.all([
      client.block(height, tells),
      client.parameters(height, tells),
      trees(),
    ]);
    if (block.hash !== hash) throw new UmbraAnswerError(`the block of height ${height} has two hashes`);
    return {
      height,
      hash,
      protocolVersion: block.protocolVersion,
      ledgerParameters: LedgerParameters.deserialize(parameters.serialized),
      timestamp: new Date(block.timeMs),
      ...ends,
    };
  };

  const manifestAt = (area: AreaClient, height: number, newest?: Manifest): Promise<Manifest> =>
    newest?.height === height ? Promise.resolve(newest) : area.manifestAt(height, { tells });

  const servedTrees = async (height: number, newestShielded?: Manifest, newestDust?: Manifest): Promise<Trees> =>
    treesOf(
      options.shielded ? await manifestAt(shielded, height, newestShielded) : undefined,
      await manifestAt(dust, height, newestDust),
    );

  return {
    newest: async () => {
      const [ofShielded, ofDust] = await Promise.all([
        options.shielded ? shielded.latestManifest({ tells }) : undefined,
        dust.latestManifest({ tells }),
      ]);
      const height = Math.min(ofShielded?.height ?? ofDust.height, ofDust.height);
      return dataOf(height, () => servedTrees(height, ofShielded, ofDust));
    },
    at: async (height) => {
      const kept = held();
      if (kept?.height === height && kept.zswapSize !== undefined) {
        const { hash, zswapSize, commitments, generations } = kept;
        return dataOf(height, () => Promise.resolve(blockTrees(hash, zswapSize, commitments, generations)));
      }
      return dataOf(height, () => servedTrees(height)).catch((error: unknown) => {
        throw error instanceof UmbraRefusalError ? new BlockNotHeldError(height, { cause: error }) : error;
      });
    },
    holds: async ({ height, hash }) => (await client.block(height, tells)).hash === hash,
    zswapSizeAt: async (height) =>
      options.shielded
        ? entriesOf(
            await shielded.manifestAt(height, { tells: 'a private pass was made, and its height' }),
            'commitments',
          )
        : NO_ZSWAP_SIZE,
  };
};

interface TreeAt {
  readonly size: number;
  readonly root: string;
}

type Trees = Pick<
  BlockData,
  | 'hash'
  | 'zswapEndIndex'
  | 'dustCommitmentEndIndex'
  | 'dustGenerationEndIndex'
  | 'dustCommitmentMerkleTreeRoot'
  | 'dustGenerationMerkleTreeRoot'
>;

const blockTrees = (hash: string, zswapSize: number, commitments: TreeAt, generations: TreeAt): Trees => ({
  hash,
  zswapEndIndex: zswapSize,
  dustCommitmentEndIndex: commitments.size,
  dustGenerationEndIndex: generations.size,
  dustCommitmentMerkleTreeRoot: scaleRoot(commitments.root),
  dustGenerationMerkleTreeRoot: scaleRoot(generations.root),
});

const treesOf = (shielded: Manifest | undefined, dust: Manifest): Trees => {
  if (shielded !== undefined && shielded.blockHash !== dust.blockHash) {
    throw new UmbraAnswerError(`the manifests of height ${dust.height} name two blocks`);
  }
  return blockTrees(
    dust.blockHash,
    shielded === undefined ? NO_ZSWAP_SIZE : entriesOf(shielded, 'commitments'),
    { size: fieldOf(dust, 'paths', 'leaves'), root: fieldOf(dust, 'paths', 'root') },
    { size: entriesOf(dust, 'first-coins'), root: fieldOf(dust, 'generation-paths', 'root') },
  );
};

const entriesOf = (manifest: Manifest, name: string): number => fieldOf(manifest, name, 'entries');

const fieldOf = <Field extends 'entries' | 'leaves' | 'root'>(
  manifest: Manifest,
  name: string,
  field: Field,
): NonNullable<Manifest['names'][string][Field]> => {
  const value = manifest.names[name]?.[field];
  if (value === undefined) throw new UmbraAnswerError(`the ${manifest.module} manifest has no ${field} of ${name}`);
  return value;
};

/** A root as the SDK compares it, from its 32 little-endian bytes: SCALE's shortest form, whose leading zeros go. */
const scaleRoot = (littleEndian: string): string => {
  const bigEndian = (littleEndian.match(/../g) ?? []).toReversed().join('');
  return Encoding.encodeHex(ScaleBigInt.encode(BigInt(`0x${bigEndian}`)));
};
