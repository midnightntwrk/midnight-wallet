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
import { equalBytes } from '../vendor/umbradb/private-sync/merkle/hash.js';
import { GROUP_SIZE, type TreeHash } from '../vendor/umbradb/private-sync/merkle/index.js';
import type { PassChecks } from './checks.js';
import { filledIn, groupRoot, publishedRoot, type TreeRoots } from './tree.js';

/** What a wallet holds of a tree's groups of 256. */
export interface HeldGroups {
  /** The leaves of the groups the last pass named, by group. A group nothing names any more is dropped. */
  readonly records: ReadonlyMap<number, Uint8Array>;
  /** The groups still to read, with the height each was first wanted at: the queue for the next pass's call. */
  readonly waiting: ReadonlyMap<number, number>;
}

export const noGroups: HeldGroups = { records: new Map(), waiting: new Map() };

export interface GroupRead {
  /** The table's name. */
  readonly name: string;
  readonly tree: TreeRoots;
  readonly hash: TreeHash;
  readonly height: number;
  readonly checks: PassChecks;
  /** The private call: the records of as many groups as it has room for, the first ones first. */
  readonly call: (groups: readonly number[]) => Promise<ReadonlyMap<number, Uint8Array>>;
}

/** The name a group's record goes by among the failed ones. */
export const groupRecord = (name: string, group: number): string => `${name}/${group}`;

/**
 * Reads the groups wanted that are not held: first the group still filling, which changes and is read every pass, then
 * the others, the one that waited longest first. A record is kept while its group's root stays what it hashes to.
 */
export const readGroups = async (
  { name, tree, hash, height, checks, call }: GroupRead,
  held: HeldGroups,
  wanted: Iterable<number>,
): Promise<HeldGroups> => {
  const hashesTo = (record: Uint8Array, group: number): boolean =>
    equalBytes(groupRoot(hash, record, filledIn(tree.size, group)), publishedRoot(tree, group));
  const filling = tree.size % GROUP_SIZE === 0 ? undefined : Math.floor(tree.size / GROUP_SIZE);

  const records = new Map<number, Uint8Array>();
  const queue: { readonly group: number; readonly since: number }[] = [];
  for (const group of new Set(wanted)) {
    if (group === filling) continue;
    const record = held.records.get(group);
    if (record !== undefined && hashesTo(record, group)) records.set(group, record);
    else queue.push({ group, since: held.waiting.get(group) ?? height });
  }
  queue.sort((a, b) => a.since - b.since);
  const asked = checks.records.inOrder(queue, ({ group }) => groupRecord(name, group)).map(({ group }) => group);
  const answers = await call(filling === undefined ? asked : [filling, ...asked]);
  for (const [group, record] of answers) {
    if (hashesTo(record, group)) {
      records.set(group, record);
      checks.passed(groupRecord(name, group));
    } else {
      checks.failed(groupRecord(name, group), { needed: group === filling });
    }
  }
  const waiting = queue.filter(({ group }) => !records.has(group)).map(({ group, since }) => [group, since] as const);
  return { records, waiting: new Map(waiting) };
};
