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
 * Which transaction brought each shielded coin the wallet received, and which spent it. A movement is tied to its
 * transaction in the followed blocks, by the coin's position and commitment or by its whole nullifier; an older one in
 * its whole day.
 */
import { ZswapStateChanges } from '@midnightntwrk/ledger-v9';
import { Array as EArray, Schema } from 'effect';
import type { ShieldedCoin, ShieldedPass } from '../../private/types.js';
import type { FollowedBlock } from '../../umbradb/chain.js';
import type { UmbraConnection } from '../types.js';
import { DAY_MS, dayOfEntry, DayReader } from './days.js';
import { directoryEntry, type TransactionDirectory } from './directory.js';
import type { HistoryBatch, PartHistory, PlacedTransaction } from './types.js';

const MovementSchema = Schema.Struct({
  position: Schema.Number,
  commitment: Schema.String,
  nullifier: Schema.String,
  nonce: Schema.String,
  type: Schema.String,
  value: Schema.BigInt,
  /** When the UTC day of its transaction begins. */
  dayMs: Schema.Number,
  /** The transaction that spent the coin, by its place; absent for the coin's arrival. */
  spent: Schema.optional(Schema.Struct({ height: Schema.Number, transactionIndex: Schema.Number })),
  /** It came with the wallet's first pass: it is given up when no followed block holds it and older history is off. */
  isOld: Schema.Boolean,
});
type Movement = Schema.Schema.Type<typeof MovementSchema>;

export const SavedShieldedHistorySchema = Schema.Struct({
  /** The first pass the wallet ever took: what it held is from before the session. */
  start: Schema.optional(Schema.Struct({ height: Schema.Number, size: Schema.Number })),
  /** Positions of the last pass's coins: any other coin of the next one arrived since. */
  received: Schema.Array(Schema.Number),
  owed: Schema.Array(MovementSchema),
});
/** Kept with a saved wallet. */
export type SavedShieldedHistory = Schema.Schema.Type<typeof SavedShieldedHistorySchema>;

interface Tie extends PlacedTransaction {
  readonly movement: Movement;
}

/** By transaction hash. */
type Ties = ReadonlyMap<string, readonly Tie[]>;

/** Transactions given to the SDK in one update. */
const MAX_BATCH = 64;

/** Holds the coins of one pass, and the movements that are owed. A pass gives each spent coin once. */
export class ShieldedHistory implements PartHistory<ShieldedPass, ZswapStateChanges> {
  readonly #connection: Pick<UmbraConnection, 'blocks' | 'client' | 'options' | 'log'>;
  readonly #directory: TransactionDirectory;
  #received: ReadonlySet<number>;
  #start: SavedShieldedHistory['start'];
  #owed: readonly Movement[];
  /** Ties not given yet. */
  #tied: Ties = new Map();
  #batch: { readonly changes: HistoryBatch<ZswapStateChanges>; readonly ties: Ties } | undefined;
  /** Of the last pass: every movement owed is of a block up to it. */
  #height: number | undefined;

  /** @param saved Of the wallet this one is restored from, with the block of its last pass. */
  constructor(
    connection: Pick<UmbraConnection, 'blocks' | 'client' | 'options' | 'log'>,
    directory: TransactionDirectory,
    saved?: { readonly history: SavedShieldedHistory; readonly block: { readonly height: number } },
  ) {
    this.#connection = connection;
    this.#directory = directory;
    this.#start = saved?.history.start;
    this.#received = new Set(saved?.history.received);
    this.#owed = saved?.history.owed ?? [];
    this.#height = saved?.block.height;
  }

  passed(pass: ShieldedPass): void {
    const start = (this.#start ??= { height: pass.height, size: pass.tree.size });
    const { t0Ms, commitments, nullifiers } = pass.dateMap;
    const arrived = pass.coins.filter(({ position }) => !this.#received.has(position));
    const left = pass.coins.flatMap((coin) => (coin.status.kind === 'spent' ? [{ coin, spent: coin.status }] : []));
    this.#owed = [
      ...this.#owed,
      ...arrived.map((coin) => ({
        ...coinOf(coin),
        dayMs: t0Ms + dayOfEntry(commitments, coin.position) * DAY_MS,
        isOld: coin.position < start.size,
      })),
      ...left.map(({ coin, spent: { height, transactionIndex, nullifierEntry } }) => ({
        ...coinOf(coin),
        dayMs: t0Ms + dayOfEntry(nullifiers, nullifierEntry) * DAY_MS,
        spent: { height, transactionIndex },
        isOld: height <= start.height,
      })),
    ];
    this.#received = new Set(pass.coins.map(({ position }) => position));
    this.#height = pass.height;
  }

  async tie(signal: AbortSignal): Promise<void> {
    const { blocks, client, options } = this.#connection;
    const height = this.#height;
    // A pass may be applied during the reads below, which go up to this one: the next call looks for what it brings.
    const looked = new Set(this.#untied());
    const unfound = (): readonly Movement[] => this.#untied().filter((movement) => looked.has(movement));
    if (height === undefined || looked.size === 0) return;
    await blocks.readTo(height, { signal });
    const kept = blocks.range();
    if (kept !== undefined) {
      this.#take(EArray.range(kept.from, kept.to).flatMap((at) => blocks.at(at) ?? []));
    }
    if (!options.historyBeforeSession) {
      this.#giveUp(
        unfound().filter(({ isOld }) => isOld),
        'are from before the session, which historyBeforeSession leaves out',
      );
    }
    const days = new DayReader(client, height, signal);
    const wanted = [...new Set(unfound().map(({ dayMs }) => dayMs))].toSorted((a, b) => a - b);
    await wanted.reduce(
      (before, day) =>
        before.then(async () => {
          await days.read(day, (page) => this.#take(page));
          this.#giveUp(
            unfound().filter(({ dayMs }) => dayMs === day),
            'get no history entry: no block read holds them',
          );
        }),
      Promise.resolve(),
    );
  }

  next(): HistoryBatch<ZswapStateChanges> | undefined {
    return (this.#batch ??= this.#nextBatch())?.changes;
  }

  given(): void {
    const ties: Ties = this.#batch?.ties ?? new Map();
    const done = new Set([...ties.values()].flat().map(({ movement }) => movement));
    this.#batch = undefined;
    this.#owed = this.#owed.filter((movement) => !done.has(movement));
    // A movement tied to one of these transactions since is still owed: the next call of `tie` finds it again.
    this.#tied = new Map([...this.#tied].filter(([hash]) => !ties.has(hash)));
  }

  save(): SavedShieldedHistory {
    return {
      ...(this.#start === undefined ? {} : { start: this.#start }),
      received: [...this.#received],
      owed: this.#owed,
    };
  }

  #nextBatch(): { readonly changes: HistoryBatch<ZswapStateChanges>; readonly ties: Ties } | undefined {
    const [first] = this.#tied.values();
    const protocolVersion = first?.[0]?.block.protocolVersion;
    if (protocolVersion === undefined || this.#directory.room === 0) return undefined;
    const batch = [...this.#tied]
      .filter(([, ties]) => ties[0]?.block.protocolVersion === protocolVersion)
      .slice(0, Math.min(MAX_BATCH, this.#directory.room));
    batch.flatMap(([, ties]) => ties.slice(0, 1)).forEach((tie) => this.#directory.add(directoryEntry(tie)));
    const changes = batch.map(([hash, ties]) => changesOf(hash, ties));
    return { changes: { changes, protocolVersion }, ties: new Map(batch) };
  }

  #untied(): readonly Movement[] {
    const tied = new Set([...this.#tied.values()].flatMap((ties) => ties.map(({ movement }) => movement)));
    return this.#owed.filter((movement) => !tied.has(movement));
  }

  #take(blocks: readonly FollowedBlock[]): void {
    const found = tiesIn(this.#untied(), blocks);
    this.#tied = found.reduce(
      (tied, tie) => tied.set(tie.transaction.hash, [...(tied.get(tie.transaction.hash) ?? []), tie]),
      new Map(this.#tied),
    );
  }

  #giveUp(movements: readonly Movement[], why: string): void {
    if (movements.length === 0) return;
    const gone = new Set(movements);
    this.#owed = this.#owed.filter((movement) => !gone.has(movement));
    this.#connection.log(`shielded: ${movements.length} movements ${why}`);
  }
}

const coinOf = ({
  position,
  commitment,
  nullifier,
  nonce,
  type,
  value,
}: ShieldedCoin): Omit<Movement, 'dayMs' | 'isOld'> => ({ position, commitment, nullifier, nonce, type, value });

/** An arrival's output is at the coin's position with its commitment; a spend's input has the coin's whole nullifier. */
const tiesIn = (movements: readonly Movement[], blocks: readonly FollowedBlock[]): readonly Tie[] => {
  const arrivals = new Map(movements.filter(({ spent }) => spent === undefined).map((made) => [made.position, made]));
  const spends = new Map(movements.filter(({ spent }) => spent !== undefined).map((made) => [made.nullifier, made]));
  if (arrivals.size === 0 && spends.size === 0) return [];
  return blocks.flatMap((block) => {
    const tie = (movement: Movement, transactionIndex: number): readonly Tie[] => {
      const transaction = block.transactions.find(({ index }) => index === transactionIndex);
      return transaction === undefined ? [] : [{ movement, transaction, block }];
    };
    return [
      ...block.zswapOutputs.flatMap(({ position, commitment, transactionIndex }) => {
        const arrival = arrivals.get(position);
        return arrival?.commitment === commitment ? tie(arrival, transactionIndex) : [];
      }),
      ...block.zswapInputs.flatMap(({ nullifier, transactionIndex }) => {
        const spend = spends.get(nullifier);
        return spend?.spent?.height === block.height && spend.spent.transactionIndex === transactionIndex
          ? tie(spend, transactionIndex)
          : [];
      }),
    ];
  });
};

const changesOf = (hash: string, ties: readonly Tie[]): ZswapStateChanges => {
  const [arrived, left] = EArray.partition(ties, ({ movement }) => movement.spent !== undefined);
  const coins = (moved: readonly Tie[]): ConstructorParameters<typeof ZswapStateChanges>[1] =>
    moved.map(({ movement: { type, nonce, value, position } }) => ({ type, nonce, value, mt_index: BigInt(position) }));
  return new ZswapStateChanges(hash, coins(arrived), coins(left));
};
