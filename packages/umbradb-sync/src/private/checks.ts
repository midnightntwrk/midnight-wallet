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
import { RecordCheckError } from './errors.js';

/** Heights a record is refused at before it is given up. */
const TRIES = 3;

/**
 * The records that failed their check, each with the heights of the passes that saw it. It outlives a refused pass,
 * which forgets everything else. It holds at most three heights for each record something of the wallet's waits for.
 */
export class FailedRecords {
  readonly #heights: Map<string, Set<number>>;

  constructor(saved: ReturnType<FailedRecords['entries']> = []) {
    this.#heights = new Map(saved.map(([record, heights]) => [record, new Set(heights)]));
  }

  /** Every failed record and its heights, to be saved. */
  entries(): (readonly [record: string, heights: readonly number[]])[] {
    return [...this.#heights].map(([record, heights]) => [record, [...heights]]);
  }

  /** Whether the record failed at three heights: it is reported, asked for last, and stops no pass. */
  isGivenUp(record: string): boolean {
    return (this.#heights.get(record)?.size ?? 0) >= TRIES;
  }

  hasFailed(record: string): boolean {
    return this.#heights.has(record);
  }

  /** The records a queue asks for, those that failed at more heights later and the order kept otherwise. */
  inOrder<A>(queue: readonly A[], recordOf: (item: A) => string): readonly A[] {
    const failures = (item: A): number => this.#heights.get(recordOf(item))?.size ?? 0;
    return [...queue].sort((a, b) => failures(a) - failures(b));
  }

  /**
   * What a pass says of the coins still without a record they need.
   *
   * @param waiting For each such coin, the records it waits for.
   */
  outcome(waiting: readonly (readonly string[])[]): { readonly complete: boolean; readonly unreadable: number } {
    const isGivenUp = (record: string): boolean => this.isGivenUp(record);
    return {
      complete: waiting.every((records) => records.every(isGivenUp)),
      unreadable: waiting.filter((records) => records.some(isGivenUp)).length,
    };
  }

  /** Forgets every record but these: nothing waits for the others any more. */
  keepOnly(records: ReadonlySet<string>): void {
    for (const record of this.#heights.keys()) if (!records.has(record)) this.#heights.delete(record);
  }

  passed(record: string): void {
    this.#heights.delete(record);
  }

  failed(record: string, height: number): void {
    const heights = this.#heights.get(record) ?? new Set();
    if (heights.size < TRIES) heights.add(height);
    this.#heights.set(record, heights);
  }
}

/** The checks of one pass. They are settled after its last call, so a refused record changes no request. */
export class PassChecks {
  readonly records: FailedRecords;
  readonly #height: number;
  #refused = 0;

  constructor(records: FailedRecords, height: number) {
    this.records = records;
    this.#height = height;
  }

  passed(record: string): void {
    this.records.passed(record);
  }

  /** The record is not what the public files say. A pass cannot do without one that is `needed`. */
  failed(record: string, { needed = false }: { readonly needed?: boolean } = {}): void {
    this.records.failed(record, this.#height);
    if (needed || !this.records.isGivenUp(record)) this.#refused += 1;
  }

  /** The record is not what it should be, but may be what its sender made it: the pass goes on without its coin. */
  passedOver(record: string): void {
    this.records.failed(record, this.#height);
  }

  /** Throws when a record failed that is neither given up nor passed over. */
  settle(): void {
    if (this.#refused === 0) return;
    throw new RecordCheckError(`${this.#refused} of the records read privately did not pass their check`);
  }
}
