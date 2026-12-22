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
 * Whole UTC days of the chain, for movements older than the followed blocks. A day is read whole, so UmbraDB learns
 * which days the wallet moved shielded coins on, and not which of a day's transactions were the wallet's.
 */
import type { FollowedBlock } from '../../umbradb/chain.js';
import type { UmbraClient } from '../../umbradb/types.js';

export const DAY_MS = 86_400_000;
const tells = 'the days of old shielded movements';

/** The last day before which the file held at most `entry` entries: the day that added it. */
export const dayOfEntry = (entriesBefore: readonly number[], entry: number): number =>
  entriesBefore.findLastIndex((entries) => entries <= entry);

/**
 * Reads days up to `head`, the height of a pass. The bounds of a day are found by a search over block times, about 20
 * reads each; two days that follow one another share one.
 */
export class DayReader {
  readonly #client: Pick<UmbraClient, 'block' | 'blocks'>;
  readonly #head: number;
  readonly #signal: AbortSignal;
  /** The first height at or after a time, by the time. */
  readonly #bounds = new Map<number, Promise<number>>();

  constructor(client: Pick<UmbraClient, 'block' | 'blocks'>, head: number, signal: AbortSignal) {
    this.#client = client;
    this.#head = head;
    this.#signal = signal;
  }

  /** Gives every block of the day that begins at `startMs` to `visit`, except the empty ones. */
  async read(startMs: number, visit: (blocks: readonly FollowedBlock[]) => void): Promise<void> {
    const from = await this.#bound(startMs);
    const to = (await this.#bound(startMs + DAY_MS)) - 1;
    if (from <= to) await this.#pages(from, to, visit);
  }

  async #pages(from: number, to: number, visit: (blocks: readonly FollowedBlock[]) => void): Promise<void> {
    const page = await this.#client.blocks({ from, to, skipEmpty: true, tells }, { signal: this.#signal });
    visit(page.blocks);
    if (page.next !== null) await this.#pages(page.next, to, visit);
  }

  #bound(timeMs: number): Promise<number> {
    const known = this.#bounds.get(timeMs);
    if (known !== undefined) return known;
    const found = this.#firstAt(timeMs, 0, this.#head + 1);
    this.#bounds.set(timeMs, found);
    return found;
  }

  /** The first height of `[from, to)` whose block is at `timeMs` or later, `to` when there is none. */
  async #firstAt(timeMs: number, from: number, to: number): Promise<number> {
    if (from >= to) return from;
    const middle = Math.floor((from + to) / 2);
    const block = await this.#client.block(middle, tells, { signal: this.#signal });
    return block.timeMs >= timeMs ? this.#firstAt(timeMs, from, middle) : this.#firstAt(timeMs, middle + 1, to);
  }
}
