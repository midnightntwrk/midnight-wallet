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
import {
  DustLocalState,
  DustParameters,
  type DustSecretKey,
  DustStateMerkleTreeCollapsedUpdate,
  MerkleTreeCollapsedUpdate,
  ZswapLocalState,
  type ZswapSecretKeys,
} from '@midnightntwrk/ledger-v9';
import type { TreeHash } from '../vendor/umbradb/private-sync/merkle/index.js';
import { fromHex, fromLittleEndian, joined, toLittleEndian } from './bytes.js';
import { generationOf, qualified } from './dust-coins.js';
import { StateMismatchError } from './errors.js';
import { coveringNodes } from './tree.js';
import type { DustPass, ShieldedPass, TreeMaterial } from './types.js';

/** What the ledger's serialized collapsed updates begin with, of its Zswap tree and of both Dust trees. */
const UPDATE_TAG = 'midnight:merkle-tree-collapsed-update[v1]:';

/** An integer as the ledger writes it: two bits of length, then the integer in 6, 14, 30 bits or in whole bytes. */
const compact = (value: bigint): Uint8Array => {
  const bytes = toLittleEndian(value);
  const length = bytes.findLastIndex((byte) => byte !== 0) + 1;
  if (value < 1n << 30n) {
    const [size, mode] = value < 1n << 6n ? [1, 0n] : value < 1n << 14n ? [2, 1n] : [4, 2n];
    return toLittleEndian((value << 2n) | mode).subarray(0, size);
  }
  return joined([Uint8Array.of(((length - 4) << 2) | 3), bytes.subarray(0, length)]);
};

/** The ledger's collapsed update of the filled positions from `first` to before `end`. */
export const collapsedUpdate = (hash: TreeHash, tree: TreeMaterial, first: number, end: number): Uint8Array => {
  const nodes = coveringNodes(hash, tree, first, end);
  return joined([
    new TextEncoder().encode(UPDATE_TAG),
    compact(BigInt(first)),
    compact(BigInt(end - 1)),
    compact(BigInt(nodes.length)),
    ...nodes.map((node) => compact(fromLittleEndian(node))),
  ]);
};

/** One way through a tree: the wallet's own positions inserted, everything between them skipped by updates. */
const fill = <State>(
  hash: TreeHash,
  tree: TreeMaterial,
  state: State,
  own: readonly { readonly position: number; readonly insert: (state: State) => State }[],
  skip: (state: State, update: Uint8Array) => State,
): State => {
  let filled = state;
  let at = 0;
  const skipTo = (position: number): void => {
    if (position > at) filled = skip(filled, collapsedUpdate(hash, tree, at, position));
    at = position;
  };
  for (const { position, insert } of own.toSorted((a, b) => a.position - b.position)) {
    skipTo(position);
    filled = insert(filled);
    at = position + 1;
  }
  skipTo(tree.size);
  return filled;
};

const checkTree = (tree: TreeMaterial, what: string, size: bigint, root: bigint | undefined): void => {
  // An empty tree has no root in the ledger, and zeros in a manifest.
  if (size !== BigInt(tree.size) || (root ?? 0n) !== fromLittleEndian(fromHex(tree.root))) {
    throw new StateMismatchError(`the ${what} built has not the manifest's size and root`);
  }
};

/** The Zswap state of a pass: every unspent coin, in a tree of the manifest's size and root. */
export const buildShielded = (hash: TreeHash, pass: ShieldedPass, keys: ZswapSecretKeys): ZswapLocalState => {
  const unspent = pass.coins.filter(({ status }) => status.kind === 'unspent');
  const state = fill(
    hash,
    pass.tree,
    new ZswapLocalState(),
    unspent.map(({ position, nonce, type, value }) => ({
      position,
      insert: (before) => before.insertCoin(keys, { nonce, type, value }),
    })),
    (before, update) => before.applyCollapsedUpdate(MerkleTreeCollapsedUpdate.deserialize(update)),
  );
  checkTree(pass.tree, 'shielded state', state.firstFree, state.merkleTreeRoot);
  return state;
};

/**
 * The Dust state of a pass: every settled chain's coin, in trees of the manifest's sizes and roots, as of the pass's
 * block. A coin a transaction not on chain yet spent is added with the time its reservation ends.
 *
 * @returns The state, and the reserved nullifiers that are no settled chain's coin.
 */
export const buildDust = (
  hash: TreeHash,
  pass: DustPass,
  key: DustSecretKey,
  reserved: readonly { readonly nullifier: bigint; readonly until: Date }[],
): { readonly state: DustLocalState; readonly notHeld: readonly bigint[] } => {
  const { nightDustRatio, generationDecayRate, dustGracePeriodSeconds } = pass.parameters;
  const owner = key.publicKey;
  const settled = pass.chains.filter((chain) => chain.settled);
  const skip = (update: Uint8Array): DustStateMerkleTreeCollapsedUpdate =>
    DustStateMerkleTreeCollapsedUpdate.deserialize(update);

  let state = new DustLocalState(new DustParameters(nightDustRatio, generationDecayRate, dustGracePeriodSeconds));
  state = fill(
    hash,
    pass.commitmentTree,
    state,
    settled.map(({ current }) => ({
      position: current.position,
      insert: (before) => before.insertCommitment(BigInt(current.position), qualified(current, owner), true),
    })),
    (before, update) => before.applyCommitmentCollapsedUpdate(skip(update)),
  );
  state = fill(
    hash,
    pass.generationTree,
    state,
    settled.map(({ generationIndex, generation }) => ({
      position: generationIndex,
      insert: (before) =>
        before.insertGenerationInfo(BigInt(generationIndex), generationOf(generation, owner), generation.initialNonce),
    })),
    (before, update) => before.applyGenerationCollapsedUpdate(skip(update)),
  );
  const until = new Map(reserved.map((one) => [one.nullifier, one.until]));
  for (const { current } of settled) {
    state = state.addUtxo(current.nullifier, qualified(current, owner), until.get(current.nullifier));
    until.delete(current.nullifier);
  }
  checkTree(pass.commitmentTree, 'Dust state', state.commitmentTreeFirstFree, state.commitmentTreeRoot());
  checkTree(pass.generationTree, 'Dust state', state.generatingTreeFirstFree, state.generatingTreeRoot());
  const time = new Date(pass.blockTimeMs);
  state.syncTime = time;
  return { state: state.processTtls(time), notHeld: [...until.keys()] };
};
