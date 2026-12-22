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
import type { FollowedBlock } from './chain.js';
import { closable } from './http.js';
import { messageOf } from './redact.js';
import type { BlockFollower, ReadOptions, UmbraClient } from './types.js';
import { orAborted } from './wait.js';

export interface BlockFollowerOptions {
  readonly client: Pick<UmbraClient, 'blocks'>;
  /** The first height to read. */
  readonly from: number;
  readonly log: (line: string) => void;
  /** Blocks kept, the newest. */
  readonly keep?: number;
  /** A jump of more heights reads the newest `maxGap` of them and leaves the older ones out. */
  readonly maxGap?: number;
}

export const createBlockFollower = (options: BlockFollowerOptions): BlockFollower => new Follower(options);

class Follower implements BlockFollower {
  readonly #client: Pick<UmbraClient, 'blocks'>;
  readonly #log: (line: string) => void;
  readonly #keep: number;
  readonly #maxGap: number;
  readonly #listeners = new Set<(block: FollowedBlock) => void>();
  readonly #closable = closable();
  /** The newest blocks read, at consecutive heights. */
  #blocks: FollowedBlock[] = [];
  /** The next height to read: every kept block is below it. */
  #next: number;
  #height: number | undefined;
  #target = -1;
  #reading: Promise<void> | undefined;

  constructor({ client, from, log, keep = 512, maxGap = 200 }: BlockFollowerOptions) {
    this.#client = client;
    this.#log = log;
    this.#keep = keep;
    this.#maxGap = maxGap;
    this.#next = from;
  }

  get height(): number | undefined {
    return this.#height;
  }

  at(height: number): FollowedBlock | undefined {
    const [oldest] = this.#blocks;
    return oldest === undefined ? undefined : this.#blocks[height - oldest.height];
  }

  range(): { readonly from: number; readonly to: number } | undefined {
    const oldest = this.#blocks[0];
    const newest = this.#blocks.at(-1);
    return oldest === undefined || newest === undefined ? undefined : { from: oldest.height, to: newest.height };
  }

  async readTo(height: number, { signal }: ReadOptions = {}): Promise<void> {
    while (height >= this.#next) {
      this.#closable.closed.throwIfAborted();
      this.#target = Math.max(this.#target, height);
      this.#reading ??= this.#read().finally(() => {
        this.#reading = undefined;
        this.#target = -1;
      });
      try {
        await orAborted(this.#reading, signal);
      } catch (error) {
        // The read went on to a height another caller asked for, past this one.
        if (height >= this.#next || signal?.aborted === true) throw error;
      }
    }
  }

  onBlock(listener: (block: FollowedBlock) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  close(): void {
    this.#closable.close();
    this.#listeners.clear();
  }

  /** Reads on to the target, which a caller may raise meanwhile. */
  async #read(): Promise<void> {
    while (this.#next <= this.#target) {
      if (this.#target - this.#next >= this.#maxGap) {
        this.#log(`blocks ${this.#next} to ${this.#target - this.#maxGap} are left out: the gap is too long`);
        this.#next = this.#target - this.#maxGap + 1;
        this.#blocks = [];
      }
      const { blocks } = await this.#client.blocks(
        { from: this.#next, to: this.#target },
        { signal: this.#closable.closed },
      );
      for (const block of blocks) this.#take(block);
    }
  }

  #take(block: FollowedBlock): void {
    this.#blocks.push(block);
    if (this.#blocks.length > this.#keep) this.#blocks.shift();
    this.#height = block.height;
    this.#next = block.height + 1;
    for (const listener of [...this.#listeners]) {
      try {
        listener(block);
      } catch (error) {
        this.#log(`a listener of the followed blocks failed: ${messageOf(error)}`);
      }
    }
  }
}
