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
/** Something looked for in a column of a public file by the first bytes it would have there. */
export interface Wanted<A> {
  readonly item: A;
  readonly start: Uint8Array;
}

/**
 * Finds every entry that begins as one of `wanted` does, in one reading of the entries however many are wanted.
 *
 * @param entries Whole entries of `width` bytes, at least four; every `start` is as long as an entry.
 * @param found Told each match, in the entries' order.
 */
export const findStarts = <A>(
  entries: Uint8Array,
  width: number,
  wanted: Iterable<Wanted<A>>,
  found: (item: A, index: number) => void,
): void => {
  const word = (bytes: Uint8Array, at: number): number =>
    bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24);
  const byWord = new Map<number, Wanted<A>[]>();
  // Which first two bytes are wanted: it settles nearly every entry without a look at the map.
  const pairs = new Uint8Array(2 ** 16);
  for (const one of wanted) {
    const same = byWord.get(word(one.start, 0));
    if (same === undefined) byWord.set(word(one.start, 0), [one]);
    else same.push(one);
    pairs[one.start[0] | (one.start[1] << 8)] = 1;
  }
  if (byWord.size === 0) return;
  for (let at = 0, index = 0; at + width <= entries.length; at += width, index += 1) {
    if (pairs[entries[at] | (entries[at + 1] << 8)] === 0) continue;
    for (const { item, start } of byWord.get(word(entries, at)) ?? []) {
      if (start.every((byte, i) => byte === entries[at + i])) found(item, index);
    }
  }
};
