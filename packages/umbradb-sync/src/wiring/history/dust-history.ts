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
 * Which transaction brought each NIGHT output's Dust, and which spent the wallet's Dust. A first coin is tied to the
 * followed block that made its NIGHT output; a spend to the transaction the wallet built it for, whose hash one lookup
 * by identifier gives. Movements of neither kind get no entry.
 */
import { dustCommitment, dustInitialNonce, DustStateChanges, nativeToken } from '@midnightntwrk/ledger-v9';
import { Array as EArray, Schema } from 'effect';
import type { DustCoin, DustPass } from '../../private/types.js';
import type { UmbraConnection } from '../types.js';
import type { BuiltSpend, BuiltSpends } from './built-spends.js';
import { directoryEntry, type TransactionDirectory } from './directory.js';
import type { HistoryBatch, PartHistory, PlacedTransaction } from './types.js';

type QualifiedDust = ConstructorParameters<typeof DustStateChanges>[1][number];

const DustCoinSchema = Schema.Struct({
  initialValue: Schema.BigInt,
  nonce: Schema.BigInt,
  seq: Schema.Number,
  createdAtMs: Schema.Number,
  backingNight: Schema.String,
  position: Schema.Number,
  nullifier: Schema.BigInt,
});

const FirstCoinSchema = Schema.Struct({ first: DustCoinSchema });
type FirstCoin = Schema.Schema.Type<typeof FirstCoinSchema>;

const OwnSpendSchema = Schema.Struct({
  spent: DustCoinSchema,
  created: DustCoinSchema,
  fee: Schema.BigInt,
  /** Of `created`: what names the transaction the wallet built. */
  commitment: Schema.BigInt,
});
type OwnSpend = Schema.Schema.Type<typeof OwnSpendSchema>;

export const SavedDustHistorySchema = Schema.Struct({
  /** The generation indexes of the last pass's chains: any other chain of the next one is new. */
  chains: Schema.Array(Schema.Number),
  firstCoins: Schema.Array(FirstCoinSchema),
  spends: Schema.Array(OwnSpendSchema),
});
/** Kept with a saved wallet. */
export type SavedDustHistory = Schema.Schema.Type<typeof SavedDustHistorySchema>;

/** Everything of the wallet's in one transaction: given in one change, with its whole fee. */
interface Tied extends PlacedTransaction {
  readonly firstCoins: readonly FirstCoin[];
  readonly spends: readonly OwnSpend[];
  readonly built: readonly BuiltSpend[];
}

/** Transactions given to the SDK in one update. */
const MAX_BATCH = 64;

/** Holds the chains of one pass, by number, and what is owed. A pass gives each spend of a chain once. */
export class DustHistory implements PartHistory<DustPass, DustStateChanges> {
  readonly #connection: Pick<UmbraConnection, 'blocks' | 'client'>;
  readonly #directory: TransactionDirectory;
  readonly #built: BuiltSpends;
  readonly #owner: () => bigint;
  #chains: ReadonlySet<number>;
  #firstCoins: readonly FirstCoin[];
  #spends: readonly OwnSpend[];
  #tied: ReadonlyMap<string, Tied> = new Map();
  #batch: { readonly changes: HistoryBatch<DustStateChanges>; readonly tied: readonly Tied[] } | undefined;
  /** Of the last pass: what is owed is of blocks up to it. */
  #height: number | undefined;

  /**
   * @param owner The wallet's Dust public key, asked for once the wallet's keys are here.
   * @param saved Of the wallet this one is restored from, with the block of its last pass.
   */
  constructor(
    connection: Pick<UmbraConnection, 'blocks' | 'client'>,
    directory: TransactionDirectory,
    built: BuiltSpends,
    owner: () => bigint,
    saved?: { readonly history: SavedDustHistory; readonly block: { readonly height: number } },
  ) {
    this.#connection = connection;
    this.#directory = directory;
    this.#built = built;
    this.#owner = owner;
    this.#chains = new Set(saved?.history.chains);
    this.#firstCoins = saved?.history.firstCoins ?? [];
    this.#spends = saved?.history.spends ?? [];
    this.#height = saved?.block.height;
  }

  passed(pass: DustPass): void {
    const owner = this.#owner();
    const firstCoins = pass.chains
      .filter(({ generationIndex }) => !this.#chains.has(generationIndex))
      .map(({ first }): FirstCoin => ({ first }));
    const spends = (this.#built.isEmpty ? [] : pass.chains)
      .flatMap((chain) => chain.spends)
      .map(({ spent, created, fee }) => ({
        spent,
        created,
        fee,
        commitment: dustCommitment(qualified(created, owner)),
      }))
      .filter(({ commitment }) => this.#built.of(commitment) !== undefined);
    this.#chains = new Set(pass.chains.map(({ generationIndex }) => generationIndex));
    this.#firstCoins = [...this.#firstCoins, ...firstCoins];
    this.#spends = [...this.#spends, ...spends];
    this.#height = pass.height;
    if (pass.complete) {
      const waiting = this.#spends.flatMap(({ commitment }) => this.#built.of(commitment) ?? []);
      this.#built.expired(pass.blockTimeMs, new Set(waiting));
    }
  }

  async tie(signal: AbortSignal): Promise<void> {
    const height = this.#height;
    if (height === undefined || (this.#firstCoins.length === 0 && this.#spends.length === 0)) return;
    // A pass may be applied during the reads below: its first coins are looked for by the next call.
    const looked = new Set(this.#firstCoins);
    if (looked.size > 0) await this.#connection.blocks.readTo(height, { signal });
    const placed = this.#arrivals();
    const spent = await this.#spentIn(signal);
    // Some of them may have been given meanwhile.
    const arrivals = placed.filter(({ coin }) => this.#firstCoins.includes(coin));
    const hashes = [...new Set([...arrivals, ...spent].map(({ transaction }) => transaction.hash))];
    const tied = hashes.flatMap((hash) => {
      const firstCoins = arrivals.filter(({ transaction }) => transaction.hash === hash);
      const place = firstCoins[0] ?? spent.find(({ transaction }) => transaction.hash === hash);
      return place === undefined
        ? []
        : (this.#whole(
            place,
            firstCoins.map(({ coin }) => coin),
          ) ?? []);
    });
    this.#tied = new Map([...this.#tied, ...tied.map((one) => [one.transaction.hash, one] as const)]);
    const arrived = new Set(arrivals.map(({ coin }) => coin));
    // A first coin whose block is not followed has no other way to its transaction.
    this.#firstCoins = this.#firstCoins.filter((coin) => !looked.has(coin) || arrived.has(coin));
  }

  next(): HistoryBatch<DustStateChanges> | undefined {
    return (this.#batch ??= this.#nextBatch())?.changes;
  }

  given(): void {
    const given = this.#batch?.tied ?? [];
    const firstCoins = new Set(given.flatMap((tied) => tied.firstCoins));
    const spends = new Set(given.flatMap((tied) => tied.spends));
    const hashes = new Set(given.map(({ transaction }) => transaction.hash));
    this.#batch = undefined;
    this.#firstCoins = this.#firstCoins.filter((coin) => !firstCoins.has(coin));
    this.#spends = this.#spends.filter((spend) => !spends.has(spend));
    // Something tied to one of these transactions since is still owed: the next call of `tie` finds it again.
    this.#tied = new Map([...this.#tied].filter(([hash]) => !hashes.has(hash)));
    this.#built.settled(given.flatMap(({ built }) => built));
  }

  save(): SavedDustHistory {
    return { chains: [...this.#chains], firstCoins: this.#firstCoins, spends: this.#spends };
  }

  #nextBatch(): { readonly changes: HistoryBatch<DustStateChanges>; readonly tied: readonly Tied[] } | undefined {
    const [first] = this.#tied.values();
    if (first === undefined || this.#directory.room === 0) return undefined;
    const { protocolVersion } = first.block;
    const tied = [...this.#tied.values()]
      .filter(({ block }) => block.protocolVersion === protocolVersion)
      .slice(0, Math.min(MAX_BATCH, this.#directory.room));
    const owner = this.#owner();
    tied.forEach((one) => this.#directory.add(directoryEntry(one, feeOf(one.spends))));
    return { changes: { changes: tied.map((one) => changesOf(one, owner)), protocolVersion }, tied };
  }

  /** The first coins whose NIGHT output a followed block made: the coin's backing names the output. */
  #arrivals(): readonly (PlacedTransaction & { readonly coin: FirstCoin })[] {
    const { blocks } = this.#connection;
    const kept = blocks.range();
    if (kept === undefined || this.#firstCoins.length === 0) return [];
    const byBacking = new Map(this.#firstCoins.map((coin) => [coin.first.backingNight, coin]));
    const night = nativeToken().raw;
    return EArray.range(kept.from, kept.to).flatMap((height) => {
      const block = blocks.at(height);
      return (block?.unshieldedCreated ?? []).flatMap(({ tokenType, outputNo, intentHash, transactionIndex }) => {
        if (tokenType !== night || block === undefined) return [];
        const coin = byBacking.get(dustInitialNonce(BigInt(outputNo), intentHash));
        const transaction = block.transactions.find(({ index }) => index === transactionIndex);
        return coin === undefined || transaction === undefined ? [] : [{ coin, transaction, block }];
      });
    });
  }

  /**
   * The transactions of the confirmed spends: one lookup for each transaction the wallet built, accepted only when it
   * carries every identifier of the one built.
   */
  async #spentIn(signal: AbortSignal): Promise<readonly PlacedTransaction[]> {
    const wanted = new Set(this.#spends.flatMap(({ commitment }) => this.#built.of(commitment) ?? []));
    const known = new Set([...this.#tied.values()].flatMap(({ built }) => built));
    const found = await Promise.all(
      [...wanted]
        .filter((built) => !known.has(built))
        .map(async ({ identifiers }) => {
          const [identifier] = identifiers;
          if (identifier === undefined) return [];
          const carrying = await this.#connection.client.transactionsByIdentifier(identifier, { signal });
          const whole = carrying.find(
            (transaction) =>
              transaction.kind === 'regular' && identifiers.every((one) => transaction.identifiers?.includes(one)),
          );
          return whole === undefined ? [] : [{ transaction: whole, block: whole.block }];
        }),
    );
    return found.flat();
  }

  /** Undefined while a spend of the transaction is not confirmed yet: its fee is given once, and whole. */
  #whole(place: PlacedTransaction, firstCoins: readonly FirstCoin[]): Tied | undefined {
    const built = this.#built.within(place.transaction.identifiers ?? []);
    const commitments = built.flatMap((one) => one.commitments);
    const spends = this.#spends.filter(({ commitment }) => commitments.includes(commitment));
    const { transaction, block } = place;
    return spends.length < commitments.length ? undefined : { transaction, block, firstCoins, spends, built };
  }
}

const feeOf = (spends: readonly OwnSpend[]): bigint | null =>
  spends.length === 0 ? null : spends.reduce((sum, { fee }) => sum + fee, 0n);

const changesOf = ({ transaction, firstCoins, spends }: Tied, owner: bigint): DustStateChanges =>
  new DustStateChanges(
    transaction.hash,
    [...firstCoins.map(({ first }) => first), ...spends.map(({ created }) => created)].map((coin) =>
      qualified(coin, owner),
    ),
    spends.map(({ spent }) => qualified(spent, owner)),
  );

const qualified = (coin: DustCoin, owner: bigint): QualifiedDust => ({
  initialValue: coin.initialValue,
  owner,
  nonce: coin.nonce,
  seq: coin.seq,
  ctime: new Date(coin.createdAtMs),
  backingNight: coin.backingNight,
  mtIndex: BigInt(coin.position),
});
