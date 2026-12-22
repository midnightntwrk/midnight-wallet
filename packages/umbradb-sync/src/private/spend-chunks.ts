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
  decodeSpendChunk,
  SPEND_CHUNK_ENTRIES,
  SPEND_PREFIX_BYTES,
  type SpendChunk,
  spendChunkEnd,
  spendChunkEntry,
  SPEND_MAGIC,
  type SpendFileEntry,
} from '../vendor/umbradb/private-sync/tables/index.js';
import { documented } from './reads.js';
import { findStarts, type Wanted } from './starts.js';

/** Where a chunk of the spend file lies. */
interface ChunkPlace {
  readonly start: number;
  readonly end: number;
  /** Its first entry's number in the file. */
  readonly first: number;
  readonly count: number;
  readonly firstHeight: number;
  /** Its entries' first nullifier bytes. */
  readonly prefixes: Uint8Array;
}

/** Where the prefixes of the chunk at `start` begin: after two integers, a byte and three integers. */
const headerEnd = (bytes: Uint8Array, start: number): number => {
  const afterIntegers = (from: number, count: number): number => {
    let at = from;
    for (let i = 0; i < count; i += 1) {
      // Every byte of an integer but its last has the high bit.
      while (bytes[at] >= 0x80) at += 1;
      at += 1;
    }
    return at;
  };
  return afterIntegers(afterIntegers(start + SPEND_MAGIC.length, 2) + 1, 3);
};

/** Chunks of the spend file one after another: searched by their nullifier bytes, decoded only where one matches. */
export class SpendChunks {
  readonly chunks: readonly ChunkPlace[];
  readonly #bytes: Uint8Array;
  readonly #decoded = new Map<ChunkPlace, SpendChunk>();

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.chunks = documented('the spend file', () => {
      const chunks: ChunkPlace[] = [];
      for (let start = 0; start < bytes.length;) {
        const { first, count, firstHeight, end } = spendChunkEnd(bytes, start);
        const at = headerEnd(bytes, start);
        const prefixes = bytes.subarray(at, at + count * SPEND_PREFIX_BYTES);
        chunks.push({ start, end, first, count, firstHeight, prefixes });
        start = end;
      }
      return chunks;
    });
  }

  /** Every entry from number `from` on that begins as one of `wanted` does. */
  find<A>(wanted: readonly Wanted<A>[], from: number, found: (item: A, entry: number) => void): void {
    for (const { first, count, prefixes } of this.chunks) {
      const skipped = Math.max(0, from - first);
      if (skipped >= count) continue;
      const searched = prefixes.subarray(skipped * SPEND_PREFIX_BYTES);
      findStarts(searched, SPEND_PREFIX_BYTES, wanted, (item, index) => found(item, first + skipped + index));
    }
  }

  /** An entry, and the heights its block lies between: its chunk's first and the next chunk's first, or `newest`. */
  entry(number: number, newest: number): SpendFileEntry & { readonly fromHeight: number; readonly toHeight: number } {
    const i = this.chunks.findIndex(({ first, count }) => first <= number && number < first + count);
    const place = this.chunks[i];
    const chunk =
      this.#decoded.get(place) ??
      documented('the spend file', () => decodeSpendChunk(this.#bytes.subarray(place.start, place.end)));
    this.#decoded.set(place, chunk);
    const toHeight = i + 1 < this.chunks.length ? this.chunks[i + 1].firstHeight : newest;
    return { ...spendChunkEntry(chunk, number - place.first), fromHeight: place.firstHeight, toHeight };
  }
}

/** The part of a held spend file that no later height changes: all but the last chunk, while that has room. */
export const closedChunks = (held: Uint8Array): Uint8Array => {
  try {
    const last = new SpendChunks(held).chunks.at(-1);
    return last === undefined || last.count === SPEND_CHUNK_ENTRIES ? held : held.subarray(0, last.start);
  } catch {
    // A damaged copy: the file is read from its first byte.
    return new Uint8Array();
  }
};
