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
 * The Dust spends the wallet built and does not know the end of. UmbraDB's block routes have no Dust part, so the only
 * way to the transaction of a confirmed spend is to have built it: its follow-up coin's commitment names it.
 */
import type { UnprovenTransaction } from '@midnightntwrk/ledger-v9';
import { Schema } from 'effect';

export const BuiltSpendSchema = Schema.Struct({
  /** The commitment of each follow-up coin the transaction makes for the wallet. */
  commitments: Schema.Array(Schema.BigInt),
  /** Of the transaction the wallet built. One it is merged into keeps them all. */
  identifiers: Schema.Array(Schema.String),
  /** No block of a later time can hold it. */
  untilMs: Schema.Number,
});
export type BuiltSpend = Schema.Schema.Type<typeof BuiltSpendSchema>;

/** The transactions remembered, the newest: far more than a wallet has in flight. */
const MAX_BUILT = 512;

export class BuiltSpends {
  #built: readonly BuiltSpend[];

  constructor(saved: readonly BuiltSpend[] = []) {
    this.#built = saved;
  }

  add(transaction: UnprovenTransaction, untilMs: number): void {
    const commitments = [...(transaction.intents?.values() ?? [])].flatMap(
      ({ dustActions }) => dustActions?.spends.map(({ newCommitment }) => newCommitment) ?? [],
    );
    if (commitments.length === 0) return;
    this.#built = [...this.#built, { commitments, identifiers: transaction.identifiers(), untilMs }].slice(-MAX_BUILT);
  }

  get isEmpty(): boolean {
    return this.#built.length === 0;
  }

  /** The transaction that makes the coin of this commitment. */
  of(commitment: bigint): BuiltSpend | undefined {
    return this.#built.find(({ commitments }) => commitments.includes(commitment));
  }

  /** Every one that is wholly in a transaction with these identifiers. */
  within(identifiers: readonly string[]): readonly BuiltSpend[] {
    const known = new Set(identifiers);
    return this.#built.filter(
      (built) => built.identifiers.length > 0 && built.identifiers.every((identifier) => known.has(identifier)),
    );
  }

  /** Forgets those that are settled. */
  settled(built: readonly BuiltSpend[]): void {
    const gone = new Set(built);
    this.#built = this.#built.filter((one) => !gone.has(one));
  }

  /** Forgets those no block can hold any more, except the ones a movement still waits for. */
  expired(timeMs: number, waiting: ReadonlySet<BuiltSpend>): void {
    this.#built = this.#built.filter((one) => one.untilMs >= timeMs || waiting.has(one));
  }

  save(): readonly BuiltSpend[] {
    return this.#built;
  }
}
