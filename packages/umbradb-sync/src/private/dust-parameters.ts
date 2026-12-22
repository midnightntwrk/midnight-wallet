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
import type { DustParameterValues } from '../umbradb/chain.js';
import type { PassReads } from './reads.js';
import { sideBySide } from './reads.js';

/** Dust parameters in force in every block from `from` to `to`. */
export interface ParameterRange {
  readonly from: number;
  readonly to: number;
  readonly values: DustParameterValues;
}

const isEqual = (a: DustParameterValues, b: DustParameterValues): boolean =>
  a.nightDustRatio === b.nightDustRatio &&
  a.generationDecayRate === b.generationDecayRate &&
  a.dustGracePeriodSeconds === b.dustGracePeriodSeconds;

/**
 * The parameters in force in every block between the first and the last of `heights`, as ranges one after another:
 * those held, and what is read at the other heights. Between two heights with different parameters the block of the
 * change is looked for by halves. It asks for the same heights whatever the wallet holds.
 */
export const parametersTo = async (
  reads: PassReads,
  held: readonly ParameterRange[],
  heights: readonly number[],
): Promise<readonly ParameterRange[]> => {
  const at = async (height: number): Promise<ParameterRange> => {
    // A block is governed by what is stored at the one before it.
    const stored = Math.max(0, height - 1);
    const { signal } = reads;
    const read = await reads.patiently(() =>
      reads.context.client.parameters(stored, 'the public files read, by range', { signal }),
    );
    return { from: height, to: height, values: read.dust };
  };
  /** Joins two ranges, `before` first: one range when their parameters are equal, and the ranges between them else. */
  const join = async (before: ParameterRange, after: ParameterRange): Promise<readonly ParameterRange[]> => {
    if (isEqual(before.values, after.values)) return [{ ...before, to: after.to }];
    if (before.to + 1 >= after.from) return [before, after];
    const middle = await at(Math.floor((before.to + after.from) / 2));
    const first = await join(before, middle);
    return [...first.slice(0, -1), ...(await join(first[first.length - 1], after))];
  };

  const isHeld = (height: number): boolean => held.some(({ from, to }) => from <= height && height <= to);
  const missing = [...new Set(heights)].filter((height) => !isHeld(height));
  const known = [...held, ...(await sideBySide(missing, at))].sort((a, b) => a.from - b.from);
  const ranges: ParameterRange[] = [];
  for (const range of known) {
    const before = ranges.pop();
    ranges.push(...(before === undefined ? [range] : await join(before, range)));
  }
  return ranges;
};

/** Every set of parameters in force in a block from `first` to `last`, each once. */
export const parametersWithin = (
  ranges: readonly ParameterRange[],
  first: number,
  last: number,
): readonly DustParameterValues[] => {
  const sets: DustParameterValues[] = [];
  for (const { from, to, values } of ranges) {
    if (from <= last && to >= first && !sets.some((set) => isEqual(set, values))) sets.push(values);
  }
  return sets;
};
