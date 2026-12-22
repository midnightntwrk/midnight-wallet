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
import type { DustSecretKey } from '@midnightntwrk/ledger-v9';
import { z } from 'zod';
import type { DustParameterValues } from '../umbradb/chain.js';
import { equalBytes } from '../vendor/umbradb/private-sync/merkle/hash.js';
import { GROUP_SIZE, NODE_BYTES } from '../vendor/umbradb/private-sync/merkle/index.js';
import { spendPrefixOfElement } from '../vendor/umbradb/private-sync/tables/index.js';
import { commitmentLeaf, generationLeaf, successors } from './dust-coins.js';
import { groupRecord, type HeldGroups } from './groups.js';
import { decimal, hex32, whole } from './saved.js';
import type { SpendChunks } from './spend-chunks.js';
import type { Wanted } from './starts.js';
import type { DustChain, DustCoin, DustSpend } from './types.js';

/** A NIGHT output's Dust as far as its steps were proven, with the steps of the last pass until it is accepted. */
export interface OwnChain extends Omit<DustChain, 'settled'> {
  /** Entries of the spend file that begin as the current coin's nullifier does and were not refused. */
  readonly branches: readonly number[];
  /** The groups of the commitment tree those entries lead to, none of them read yet. */
  readonly unread: readonly number[];
}

/** An entry of the first-coins file that may be the wallet's, until both trees prove its record. */
export interface DustCandidate {
  readonly generationIndex: number;
  readonly since: number;
  /** What its record gives, while a group that would prove it is not read. */
  readonly chain?: OwnChain | undefined;
}

export interface DustGroups {
  readonly paths: HeldGroups;
  readonly 'generation-paths': HeldGroups;
}

const coin = z.object({
  initialValue: decimal,
  nonce: decimal,
  seq: whole,
  createdAtMs: z.int(),
  backingNight: hex32,
  position: whole,
  nullifier: decimal,
});
const chain = z
  .object({
    generationIndex: whole,
    generation: z.object({ value: decimal, initialNonce: hex32, endedAtMs: z.int().nullable() }),
    first: coin,
    current: coin,
    branches: z.array(whole),
    unread: z.array(whole),
  })
  .transform((held): OwnChain => ({ ...held, spends: [] }));

/** The saved form of what a Dust state has of its own. */
export const ownDust = z.object({
  candidates: z.array(z.object({ generationIndex: whole, since: whole, chain: chain.optional() })),
  chains: z.array(chain),
  parameters: z.array(
    z.object({
      from: whole,
      to: whole,
      values: z.object({
        nightDustRatio: decimal,
        generationDecayRate: decimal,
        dustGracePeriodSeconds: decimal,
      }),
    }),
  ),
});

export const groupOf = (position: number): number => Math.floor(position / GROUP_SIZE);

/** Whether `position` of a tree holds `leaf`. Undefined while its group is not read. */
const holds = (groups: HeldGroups, position: number, leaf: Uint8Array): boolean | undefined => {
  const at = (position % GROUP_SIZE) * NODE_BYTES;
  const held = groups.records.get(groupOf(position))?.subarray(at, at + NODE_BYTES);
  return held && equalBytes(held, leaf);
};

/** A step a coin may have made: a spend whose entry begins as its nullifier does. */
interface Step {
  readonly entry: number;
  readonly spend: DustSpend;
}

/** Every coin a walk came to, with the steps it may have made next. */
export type Reached = ReadonlyMap<DustCoin, readonly Step[]>;

/** What a walk needs beside the chain. */
export interface WalkContext {
  readonly key: DustSecretKey;
  readonly spends: SpendChunks;
  /** Filled positions of the Dust commitment tree. */
  readonly leaves: number;
  readonly height: number;
  /** The parameters that may govern a spend in a block from `first` to `last`. */
  readonly parameters: (first: number, last: number) => readonly DustParameterValues[];
}

export const spendStart = <A>(item: A, { nullifier }: DustCoin): Wanted<A> => ({
  item,
  start: spendPrefixOfElement(nullifier),
});

/** The entries from number `from` on that begin as the coin's nullifier does. */
export const branchesOf = (spends: SpendChunks, coin: DustCoin, from: number): readonly number[] => {
  const entries: number[] = [];
  spends.find([spendStart(undefined, coin)], from, (_, entry) => entries.push(entry));
  return entries;
};

/**
 * Every coin a chain's current one may have become, over every branch. Nothing of it is proven: each is compared with
 * what its position holds before the chain moves to it.
 */
export const walk = ({ current, branches, generation }: OwnChain, context: WalkContext): Reached => {
  const { key, spends, leaves, height, parameters } = context;
  const stepsBy = (spent: DustCoin, entry: number): readonly Step[] => {
    const { fromHeight, toHeight, ...values } = spends.entry(entry, height);
    // A coin's follow-up has a later position than it, and one the tree has at this height.
    if (values.position <= spent.position || values.position >= leaves) return [];
    return successors(spent, generation, values, parameters(fromHeight, toHeight), key).map((created) => ({
      entry,
      spend: { spent, created, fee: values.fee, declaredAtMs: values.declaredTime * 1000, fromHeight, toHeight },
    }));
  };

  const reached = new Map<DustCoin, readonly Step[]>();
  const left: { readonly coin: DustCoin; readonly branches: readonly number[] }[] = [{ coin: current, branches }];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { coin: spent, branches: entries } = next;
    const steps = entries.flatMap((entry) => stepsBy(spent, entry));
    reached.set(spent, steps);
    for (const { entry, spend } of steps) {
      left.push({ coin: spend.created, branches: branchesOf(spends, spend.created, entry + 1) });
    }
  }
  return reached;
};

/** The chain moved on over every step whose coin is whole at its position. A branch that is not is dropped. */
export const advance = (before: OwnChain, reached: Reached, paths: HeldGroups, owner: bigint): OwnChain => {
  const isAtPlace = ({ spend: { created } }: Step): boolean | undefined =>
    holds(paths, created.position, commitmentLeaf(created, owner));
  const spends = [...before.spends];
  let { current } = before;
  for (;;) {
    const steps = reached.get(current) ?? [];
    const proven = steps.find((step) => isAtPlace(step) === true);
    if (proven === undefined) {
      const left = steps.filter((step) => isAtPlace(step) === undefined);
      return {
        ...before,
        current,
        spends,
        branches: [...new Set(left.map(({ entry }) => entry))],
        unread: [...new Set(left.map(({ spend }) => groupOf(spend.created.position)))],
      };
    }
    spends.push(proven.spend);
    current = proven.spend.created;
  }
};

/** Whether both trees hold the chain's current coin and its NIGHT output. Undefined while a group is not read. */
export const isProven = (
  { current, generation, generationIndex }: OwnChain,
  groups: DustGroups,
  owner: bigint,
): boolean | undefined => {
  const found = [
    holds(groups.paths, current.position, commitmentLeaf(current, owner)),
    holds(groups['generation-paths'], generationIndex, generationLeaf(generation, owner)),
  ];
  if (found.includes(false)) return false;
  return found.includes(undefined) ? undefined : true;
};

/** The records a chain waits for: none for a settled one. */
export const recordsWaited = (own: OwnChain, groups: DustGroups, owner: bigint): readonly string[] => {
  const { branches, unread, generationIndex } = own;
  if (branches.length > 0) return unread.map((group) => groupRecord('paths', group));
  const isHeld = isProven(own, groups, owner);
  if (isHeld !== undefined) return isHeld ? [] : [`leaf/${generationIndex}`];
  return groupsWaited(own, groups);
};

/** The groups that would prove a chain's current coin and its NIGHT output, and are not read yet. */
export const groupsWaited = ({ current, generationIndex }: OwnChain, groups: DustGroups): readonly string[] =>
  [['paths', current.position] as const, ['generation-paths', generationIndex] as const]
    .filter(([name, position]) => !groups[name].records.has(groupOf(position)))
    .map(([name, position]) => groupRecord(name, groupOf(position)));
