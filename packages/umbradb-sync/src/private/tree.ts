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
  degrade,
  GROUP_DEPTH,
  GROUP_SIZE,
  groupLevels,
  NODE_BYTES,
  TREE_DEPTH,
  type TreeHash,
  zeroNode,
} from '../vendor/umbradb/private-sync/merkle/index.js';
import { equalBytes } from '../vendor/umbradb/private-sync/merkle/hash.js';
import { fromHex } from './bytes.js';
import { StateMismatchError } from './errors.js';
import type { TreeMaterial } from './types.js';

/** The hash of the ledger's trees, by the scan kernel: a third of the time the ledger's own function takes. */
export const kernelTreeHash = (kernel: { hash2(a: Uint8Array, b: Uint8Array): Uint8Array }): TreeHash => ({
  leaf: degrade,
  node: (left, right) => kernel.hash2(left, right),
});

/** The nodes of a group as a heap: the root at 1, the children of node n at 2n and 2n + 1. */
interface GroupNodes {
  readonly filled: number;
  readonly heap: Uint8Array;
}

/** Hashed once a record, and let go with it: 16 kB beside the record's 8. */
const groupNodes = new WeakMap<Uint8Array, GroupNodes>();

/** Nodes over full groups alone, once a file of group roots, and let go with it: at most as many as it has roots. */
const fullNodes = new WeakMap<Uint8Array, Map<string, Uint8Array>>();

/** The nodes over the full groups of `before` are those of `after`, a file that only grew. */
export const carryFullNodes = (before: Uint8Array, after: Uint8Array): void => {
  const nodes = fullNodes.get(before);
  if (nodes !== undefined && before !== after) fullNodes.set(after, new Map(nodes));
};

const heapOf = (hash: TreeHash, record: Uint8Array, filled: number): Uint8Array => {
  const known = groupNodes.get(record);
  if (known?.filled === filled) return known.heap;
  const heap = new Uint8Array(2 * GROUP_SIZE * NODE_BYTES);
  groupLevels(hash, record, filled).forEach((nodes, level) => {
    const first = 2 ** (GROUP_DEPTH - level);
    nodes.forEach((node, i) => heap.set(node, (first + i) * NODE_BYTES));
  });
  groupNodes.set(record, { filled, heap });
  return heap;
};

const nodeAt = (nodes: Uint8Array, i: number): Uint8Array => nodes.subarray(i * NODE_BYTES, (i + 1) * NODE_BYTES);

/** The root of a group's record, of which `filled` positions hold a leaf. */
export const groupRoot = (hash: TreeHash, record: Uint8Array, filled: number): Uint8Array =>
  nodeAt(heapOf(hash, record, filled), 1);

/** Of a tree, everything but the records: what the public files and the manifest say. */
export type TreeRoots = Omit<TreeMaterial, 'groups'>;

/** How many positions of a group hold a leaf. */
export const filledIn = (size: number, group: number): number =>
  Math.min(GROUP_SIZE, Math.max(0, size - group * GROUP_SIZE));

/** The published root of a group that holds a leaf. */
export const publishedRoot = (tree: TreeRoots, group: number): Uint8Array =>
  filledIn(tree.size, group) === GROUP_SIZE ? nodeAt(tree.closedRoots, group) : fromHex(tree.openRoot);

/** A node above the groups. Zeros stand for a subtree without a leaf. */
const upperNode = (hash: TreeHash, tree: TreeRoots, level: number, index: number): Uint8Array => {
  const first = index * 2 ** level;
  if (first >= tree.size) return zeroNode();
  if (level === GROUP_DEPTH) return publishedRoot(tree, index);
  const known = fullNodes.get(tree.closedRoots) ?? new Map<string, Uint8Array>();
  fullNodes.set(tree.closedRoots, known);
  const key = `${level}/${index}`;
  const held = known.get(key);
  if (held !== undefined) return held;
  const node = hash.node(upperNode(hash, tree, level - 1, 2 * index), upperNode(hash, tree, level - 1, 2 * index + 1));
  if (first + 2 ** level <= tree.size) known.set(key, node);
  return node;
};

const treeRoot = (hash: TreeHash, tree: TreeRoots): Uint8Array => upperNode(hash, tree, TREE_DEPTH, 0);

/** The groups' roots have to lead to the manifest's root: throws when they do not. */
export const checkRoot = (hash: TreeHash, tree: TreeRoots, what: string): void => {
  if (!equalBytes(treeRoot(hash, tree), fromHex(tree.root))) {
    throw new StateMismatchError(`the group roots of ${what} do not lead to the manifest's root`);
  }
};

/** A node of the tree, `level` 0 for a leaf. One inside a group needs the group's record. */
const treeNode = (hash: TreeHash, tree: TreeMaterial, level: number, index: number): Uint8Array => {
  if (level >= GROUP_DEPTH) return upperNode(hash, tree, level, index);
  const inGroup = 2 ** (GROUP_DEPTH - level);
  const group = Math.floor(index / inGroup);
  const record = tree.groups.get(group);
  if (record === undefined) throw new StateMismatchError('a group the tree is built from was not read');
  return nodeAt(heapOf(hash, record, filledIn(tree.size, group)), inGroup + (index % inGroup));
};

/** The nodes that cover the filled positions from `first` to before `end`, each as large as it can be, in order. */
export const coveringNodes = (hash: TreeHash, tree: TreeMaterial, first: number, end: number): Uint8Array[] => {
  const nodes: Uint8Array[] = [];
  for (let at = first; at < end;) {
    let level = 0;
    while (at % 2 ** (level + 1) === 0 && at + 2 ** (level + 1) <= end) level += 1;
    nodes.push(treeNode(hash, tree, level, at / 2 ** level));
    at += 2 ** level;
  }
  return nodes;
};
