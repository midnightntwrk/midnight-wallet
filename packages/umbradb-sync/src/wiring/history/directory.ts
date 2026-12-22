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
 * The transactions the wallet's movements belong to, where the SDK's history writer finds each one's details: it asks
 * by hash, and nothing of an answer comes from a server.
 */
import { Schema } from 'effect';
import type { PlacedTransaction } from './types.js';

export const DirectoryEntrySchema = Schema.Struct({
  hash: Schema.String,
  height: Schema.Number,
  blockHash: Schema.String,
  timeMs: Schema.Number,
  outcome: Schema.Literal('success', 'partial', 'failure'),
  identifiers: Schema.Array(Schema.String),
  /** The Dust the wallet spent in it; null when it spent none, and in the shielded part's directory. */
  fee: Schema.NullOr(Schema.BigInt),
});
export type DirectoryEntry = Schema.Schema.Type<typeof DirectoryEntrySchema>;

export const directoryEntry = (
  { transaction, block }: PlacedTransaction,
  fee: bigint | null = null,
): DirectoryEntry => ({
  hash: transaction.hash,
  height: block.height,
  blockHash: block.hash,
  timeMs: block.timeMs,
  outcome: transaction.outcome,
  identifiers: transaction.identifiers ?? [],
  fee,
});

/** What the SDK's history services ask a transaction's details for. */
export interface TransactionDetails {
  readonly hash: string;
  readonly block: { readonly hash: string; readonly height: number; readonly timestamp: number };
  readonly status: 'SUCCESS' | 'FAILURE' | 'PARTIAL_SUCCESS';
  readonly identifiers: readonly string[];
  readonly fees: bigint | null;
}

const STATUS = { success: 'SUCCESS', partial: 'PARTIAL_SUCCESS', failure: 'FAILURE' } as const;

/** The transactions kept: those waiting to be written, and the newest written ones up to it. */
const MAX_ENTRIES = 1024;

export class TransactionDirectory {
  /** By hash, oldest first. */
  readonly #entries: Map<string, DirectoryEntry>;
  /** A written entry stays while there is room: a change that comes after it makes the SDK write it again. */
  readonly #written = new Set<string>();
  readonly #max: number;

  constructor(saved: readonly DirectoryEntry[] = [], max: number = MAX_ENTRIES) {
    this.#entries = new Map(saved.map((entry) => [entry.hash, entry]));
    this.#max = max;
  }

  /** How many entries can be added now: those not written yet are never dropped. */
  get room(): number {
    return Math.max(0, this.#max - (this.#entries.size - this.#written.size));
  }

  /** Adds or replaces an entry that is to be written, and keeps a fee it had. The oldest written ones make room. */
  add(entry: DirectoryEntry): void {
    const fee = entry.fee ?? this.#entries.get(entry.hash)?.fee ?? null;
    this.#entries.delete(entry.hash);
    this.#written.delete(entry.hash);
    [...this.#written].slice(0, Math.max(0, this.#entries.size + 1 - this.#max)).forEach((hash) => {
      this.#entries.delete(hash);
      this.#written.delete(hash);
    });
    this.#entries.set(entry.hash, { ...entry, fee });
  }

  details(hash: string): TransactionDetails | undefined {
    const entry = this.#entries.get(hash);
    return entry === undefined
      ? undefined
      : {
          hash,
          block: { hash: entry.blockHash, height: entry.height, timestamp: entry.timeMs },
          status: STATUS[entry.outcome],
          identifiers: entry.identifiers,
          fees: entry.fee,
        };
  }

  /** The SDK wrote the transaction's entry. */
  written(hash: string): void {
    if (this.#entries.has(hash)) this.#written.add(hash);
  }

  /** The entries of these transactions, for a save: those the wallet's snapshot still owes. */
  entriesOf(hashes: readonly string[]): readonly DirectoryEntry[] {
    return hashes.flatMap((hash) => this.#entries.get(hash) ?? []);
  }
}
