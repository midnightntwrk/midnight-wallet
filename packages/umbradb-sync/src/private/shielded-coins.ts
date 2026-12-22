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
import type { ShieldedCoinInfo } from '@midnightntwrk/ledger-v9';
import { z } from 'zod';
import { equalBytes } from '../vendor/umbradb/private-sync/merkle/hash.js';
import { GROUP_SIZE, NODE_BYTES } from '../vendor/umbradb/private-sync/merkle/index.js';
import {
  NULLIFIER_ENTRY_BYTES,
  NULLIFIER_RECORD,
  readNullifierRecord,
} from '../vendor/umbradb/private-sync/tables/index.js';
import { fromHex } from './bytes.js';
import type { PassChecks } from './checks.js';
import { groupRecord, type HeldGroups } from './groups.js';
import { decimal, hex32, whole } from './saved.js';
import { findStarts, type Wanted } from './starts.js';
import type { FoundOutput, ShieldedCoinStatus } from './types.js';

/** Seven bytes of the coin's nullifier at an entry of the nullifier file, until the entry's record settles it. */
interface NullifierMatch {
  readonly entry: number;
  /** The height it was first seen at. */
  readonly since: number;
  /** The height at which the record was read and was another nullifier's. A second one, at another height, clears it. */
  readonly cleanAt?: number | undefined;
}

export interface OwnCoin extends ShieldedCoinInfo {
  readonly position: number;
  readonly commitment: string;
  readonly nullifier: string;
  /** Set by the pass that reads the spend's record; the coin is held no longer than that pass. */
  readonly spent?: Extract<ShieldedCoinStatus, { kind: 'spent' }> | undefined;
  readonly matches: readonly NullifierMatch[];
}

/** An output that may be the wallet's, until its record is read. */
export interface Candidate {
  readonly position: number;
  readonly since: number;
  /** The coin, for an output the wallet was told of; the record of any other gives it. */
  readonly found?: Omit<FoundOutput, 'position'> | undefined;
}

const foundCoin = { commitment: hex32, nonce: hex32, type: hex32, value: decimal };
export const ownShielded = z.object({
  candidates: z.array(z.object({ position: whole, since: whole, found: z.object(foundCoin).optional() })),
  coins: z.array(
    // Strict: a coin saved with a spend is of a form in which spent coins were held, and is not an unspent one.
    z.strictObject({
      ...foundCoin,
      position: whole,
      nullifier: hex32,
      matches: z.array(z.object({ entry: whole, since: whole, cleanAt: whole.optional() })),
    }),
  ),
  found: z.array(z.object({ ...foundCoin, position: whole })),
});
/** What the wallet holds of its own, as it is saved. */
export type ShieldedOwn = z.output<typeof ownShielded>;

export const groupOf = (position: number): number => Math.floor(position / GROUP_SIZE);

/** Whether the coin's group is held and has the coin's commitment at its position. Undefined for a group not held. */
export const isInTree = (groups: HeldGroups, { position, commitment }: OwnCoin): boolean | undefined => {
  const at = (position % GROUP_SIZE) * NODE_BYTES;
  const leaf = groups.records.get(groupOf(position))?.subarray(at, at + NODE_BYTES);
  return leaf && equalBytes(leaf, fromHex(commitment));
};

/** The records an unspent coin still waits for. */
export const recordsWaited = (coin: OwnCoin, groups: HeldGroups): readonly string[] => {
  if (coin.matches.length > 0) return coin.matches.map(({ entry }) => `nullifiers/${entry}`);
  const isFound = isInTree(groups, coin);
  if (isFound === undefined) return [groupRecord('paths', groupOf(coin.position))];
  return isFound ? [] : [`leaf/${coin.position}`];
};

/** The coins with every nullifier entry from `first` on that begins as an unspent one's nullifier does. */
export const withMatches = (
  coins: readonly OwnCoin[],
  nullifiers: Uint8Array,
  first: number,
  since: number,
): readonly OwnCoin[] => {
  const matches = new Map<OwnCoin, NullifierMatch[]>(coins.map((coin) => [coin, []]));
  findStarts(
    nullifiers.subarray(first * NULLIFIER_ENTRY_BYTES),
    NULLIFIER_ENTRY_BYTES,
    nullifierStarts(coins),
    (coin, index) => matches.get(coin)?.push({ entry: first + index, since }),
  );
  return coins.map((coin) => ({ ...coin, matches: [...coin.matches, ...(matches.get(coin) ?? [])] }));
};

export const nullifierStarts = (coins: readonly OwnCoin[]): readonly Wanted<OwnCoin>[] =>
  coins
    .filter(({ spent }) => spent === undefined)
    .map((coin) => ({ item: coin, start: fromHex(coin.nullifier).subarray(0, NULLIFIER_ENTRY_BYTES) }));

/** The coin with what the records of its nullifier matches say: a spend, or one clean read more for each. */
export const settled = (
  coin: OwnCoin,
  records: ReadonlyMap<number, Uint8Array>,
  checks: PassChecks,
  height: number,
): OwnCoin => {
  const matches: NullifierMatch[] = [];
  for (const match of coin.matches) {
    const record = records.get(match.entry);
    if (record === undefined || record[NULLIFIER_RECORD.bytes] !== 0) {
      if (record !== undefined) checks.failed(`nullifiers/${match.entry}`);
      matches.push(match);
      continue;
    }
    checks.passed(`nullifiers/${match.entry}`);
    const spend = readNullifierRecord(record.subarray(0, NULLIFIER_RECORD.bytes), fromHex(coin.nullifier));
    if (spend !== undefined) {
      return { ...coin, matches: [], spent: { kind: 'spent', ...spend, nullifierEntry: match.entry } };
    }
    // Not asked for again at the height of the first clean read, so a second one is at another height.
    if (match.cleanAt === undefined) matches.push({ ...match, cleanAt: height });
  }
  return { ...coin, matches };
};
