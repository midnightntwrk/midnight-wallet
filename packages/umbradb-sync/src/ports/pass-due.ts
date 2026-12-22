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
import { cryptoRandom } from '../vendor/umbradb/private-sync/tables/index.js';
import type { WaitsFor } from '../private/types.js';
import type { PassReason, PrivacyBlocks } from './types.js';

/** What a pass the wallet took says for the next one. */
export interface TakenPass {
  readonly height: number;
  readonly waitsFor: WaitsFor;
  /** When the state it gave stops covering a new transaction, by the wall clock; undefined for no clock. */
  readonly autoReadAt: number | undefined;
}

export interface DueOptions {
  readonly privacyBlocks: PrivacyBlocks;
  readonly retryMs: number;
  /** Milliseconds that never go back. */
  readonly monotonic: () => number;
  /** The wall clock. */
  readonly now: () => number;
}

/** Something of the wallet's waits above the last pass. */
interface Match {
  readonly reason: 'match' | 'found output';
  /** Every height below it holds nothing the wallet was not given. */
  readonly height: number;
  /** The height at which its pass is due. */
  readonly dueAt: number;
}

/**
 * When a private read is due: the one place that decides it. Nothing else of the wallet's makes one, so the times of
 * its private calls say no more than this file does.
 */
export class PassDue {
  readonly #options: DueOptions;
  #isFirst = true;
  #isSpend = false;
  #match: Match | undefined;
  /** A pass failed, or gave a state with records still to read: when the next one may start. */
  #again: { readonly reason: 'failed' | 'unsettled' | 'more to read' | 'another try'; readonly at: number } | undefined;
  #autoReadAt: number | undefined;
  /** The highest height heard of, by which the privacy wait is counted. */
  #heard = 0;

  constructor(options: DueOptions) {
    this.#options = options;
  }

  /** The first height that may hold something the wallet was not given. */
  get matchedAt(): number | undefined {
    return this.#match?.height;
  }

  /**
   * Whether a pass is due, now or after its wait. Not the auto read, nor another try of an output that was passed over:
   * nothing of the wallet's waits for them.
   */
  get isWaiting(): boolean {
    const isAgain = this.#again !== undefined && this.#again.reason !== 'another try';
    return this.#isFirst || this.#isSpend || this.#match !== undefined || isAgain;
  }

  heard(height: number): void {
    this.#heard = Math.max(this.#heard, height);
  }

  /** A match joins the one that already waits, whose number of blocks was drawn when it came. */
  matched(reason: Match['reason'], height: number): void {
    if (this.#match !== undefined) return;
    const { blocks, spread } = this.#options.privacyBlocks;
    const wait = Math.max(0, blocks - spread + cryptoRandom(2 * spread + 1));
    this.#match = { reason, height, dueAt: this.#heard + wait };
  }

  spend(): void {
    this.#isSpend = true;
  }

  /** A pass starts: a spend asked for from here on needs another one. */
  started(): void {
    this.#isSpend = false;
  }

  /** The pass failed, or the wallet did not take it. What it was for still waits. */
  failed(): void {
    this.#again = { reason: 'failed', at: this.#options.monotonic() + this.#options.retryMs };
  }

  /** The wallet took a pass, or was restored from the state of one: it is not the first any more. */
  taken({ height, waitsFor, autoReadAt }: TakenPass): void {
    this.#isFirst = false;
    this.#autoReadAt = autoReadAt;
    if (this.#match !== undefined && this.#match.height <= height) this.#match = undefined;
    const now = this.#options.monotonic();
    if (waitsFor === 'nothing') this.#again = undefined;
    else if (waitsFor === 'room') this.#again = { reason: 'more to read', at: now };
    else this.#again = { reason: waitsFor === 'height' ? 'unsettled' : waitsFor, at: now + this.#options.retryMs };
  }

  /** Why a pass is due now, or the milliseconds after which to ask again when nothing changes before. */
  next(): { readonly reason: PassReason } | { readonly askInMs: number | undefined } {
    if (this.#isSpend) return { reason: 'spend' };
    if (this.#again !== undefined) {
      const left = this.#again.at - this.#options.monotonic();
      // A match that came meanwhile is read by an unsettled pass's own, and never before a failed one's time.
      if (left <= 0) return { reason: this.#again.reason };
      if (this.#again.reason === 'failed' || !this.#isMatchDue()) return { askInMs: left };
    }
    if (this.#isFirst) return { reason: 'first' };
    if (this.#match !== undefined && this.#isMatchDue()) return { reason: this.#match.reason };
    if (this.#autoReadAt === undefined) return { askInMs: undefined };
    const left = this.#autoReadAt - this.#options.now();
    return left <= 0 ? { reason: 'auto read' } : { askInMs: left };
  }

  #isMatchDue(): boolean {
    return this.#match !== undefined && this.#heard >= this.#match.dueAt;
  }
}
