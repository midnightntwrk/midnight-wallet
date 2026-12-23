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
 * What the wallet reserved and expects, over a state built anew from each pass. The ledger's state holds coins reserved
 * for a transaction and outputs the wallet waits for; a built state has neither, so both are put on it again. A coin
 * that is held back is in no built state: its reservation is parked here until the coin is unspent again.
 */
import {
  type Bindingish,
  type PreProof,
  type Proofish,
  type ShieldedCoinInfo,
  type Signaturish,
  type Transaction,
  type ZswapLocalState,
  ZswapOffer,
  ZswapOutput,
  type ZswapSecretKeys,
} from '@midnightntwrk/ledger-v9';
import { CoinHashesMap, type CoreWallet } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Schema } from 'effect';
import type { FoundOutput, ShieldedCoin, ShieldedPass } from '../../private/types.js';
import type { FollowedBlock } from '../../umbradb/chain.js';

type AnyTransaction = Transaction<Signaturish, Proofish, Bindingish>;
type Bookings = NonNullable<CoreWallet['bookings']>;

/** A transaction the wallet built, by what it takes and waits for. */
const BuiltTransactionSchema = Schema.Struct({
  identifiers: Schema.Array(Schema.String),
  nullifiers: Schema.Array(Schema.String),
  outputs: Schema.Array(Schema.String),
  untilMs: Schema.Number,
});
type BuiltTransaction = Schema.Schema.Type<typeof BuiltTransactionSchema>;

const ParkedSchema = Schema.Struct({
  nullifier: Schema.String,
  /** Of the transaction it was made for; empty when the wallet does not know it. */
  identifiers: Schema.Array(Schema.String),
  seenMs: Schema.optional(Schema.Number),
  ttlMs: Schema.optional(Schema.Number),
});
type Parked = Schema.Schema.Type<typeof ParkedSchema>;

export const SavedReservationsSchema = Schema.Struct({
  built: Schema.Array(BuiltTransactionSchema),
  parked: Schema.Array(ParkedSchema),
  /** Every block up to this height was looked in for the outputs the wallet waited for. */
  lookedTo: Schema.optional(Schema.Number),
});
/** Kept with a saved wallet. */
export type SavedReservations = Schema.Schema.Type<typeof SavedReservationsSchema>;

/** The transactions remembered, the newest: far more than a wallet has in flight. */
const MAX_BUILT = 512;

export interface HeldState {
  readonly state: ZswapLocalState;
  readonly bookings: Bookings;
  readonly parked: readonly Parked[];
}

export class ShieldedReservations {
  #built: readonly BuiltTransaction[];
  #parked: readonly Parked[];
  #expected: ReadonlyMap<string, ShieldedCoinInfo> = new Map();
  /** The expected outputs found in a block, and its height, until the wallet holds their coins. */
  #found: ReadonlyMap<string, number> = new Map();
  #lookedTo: number | undefined;

  constructor(saved?: SavedReservations) {
    this.#built = saved?.built ?? [];
    this.#parked = saved?.parked ?? [];
    this.#lookedTo = saved?.lookedTo;
  }

  /** Every block up to this height was looked in for expected outputs. Undefined before the first was. */
  get lookedTo(): number | undefined {
    return this.#lookedTo;
  }

  /** When the last transaction that may still bring an expected output is over; undefined when there is none. */
  get waitsUntilMs(): number | undefined {
    const waiting = this.#built.filter(({ outputs }) =>
      outputs.some((commitment) => this.#expected.has(commitment) && !this.#found.has(commitment)),
    );
    return waiting.length === 0 ? undefined : Math.max(...waiting.map(({ untilMs }) => untilMs));
  }

  /** The wallet built a transaction: `before` and `after` are its states, `untilMs` when it can no longer be included. */
  built(transaction: AnyTransaction, before: CoreWallet, after: CoreWallet, untilMs: number): void {
    const known = { spends: before.state.pendingSpends, outputs: before.state.pendingOutputs };
    const record: BuiltTransaction = {
      identifiers: transaction.identifiers(),
      nullifiers: [...after.state.pendingSpends.keys()].filter((nullifier) => !known.spends.has(nullifier)),
      outputs: [...after.state.pendingOutputs.keys()].filter((commitment) => !known.outputs.has(commitment)),
      untilMs,
    };
    this.#built = [...this.#built, record].slice(-MAX_BUILT);
  }

  /** The transaction will not be included: a reservation parked for it does not come back. */
  declined(transaction: AnyTransaction): void {
    this.#release(transaction, [transaction.guaranteedOffer, ...(transaction.fallibleOffer?.values() ?? [])]);
  }

  /** These segments of the transaction failed: what they took is free again. */
  segmentsFailed(transaction: AnyTransaction, segments: readonly number[]): void {
    this.#release(
      transaction,
      segments.map((segment) => transaction.fallibleOffer?.get(segment)),
    );
  }

  /** The outputs the wallet waits for now, as its newest state says. */
  expecting(wallet: CoreWallet): void {
    this.#expected = new Map([...wallet.state.pendingOutputs].map(([commitment, [coin]]) => [commitment, coin]));
    this.#found = new Map([...this.#found].filter(([commitment]) => this.#expected.has(commitment)));
  }

  /** The blocks up to `height` were all looked in, or hold nothing the wallet waits for. */
  looked(height: number): void {
    this.#lookedTo = height;
  }

  /** The expected outputs among a block's. Those a contract owns are nobody's coins. */
  foundIn(block: FollowedBlock): readonly FoundOutput[] {
    const outputs = block.zswapOutputs.flatMap(({ commitment, position, contract }) => {
      const coin = contract === null ? this.#expected.get(commitment) : undefined;
      return coin === undefined
        ? []
        : [{ position, commitment, nonce: coin.nonce, type: coin.type, value: coin.value } satisfies FoundOutput];
    });
    this.#found = new Map([...this.#found, ...outputs.map(({ commitment }) => [commitment, block.height] as const)]);
    return outputs;
  }

  /**
   * The state built from a pass with the wallet's reservations and expected outputs on it. A reservation ends when its
   * coin is spent, an expected output when the pass holds its coin or its transaction can no longer be included. It
   * changes nothing here: `hold` does, once the wallet takes the state.
   */
  onto(built: ZswapLocalState, pass: ShieldedPass, wallet: CoreWallet, keys: ZswapSecretKeys): HeldState {
    const coins = new Map(pass.coins.map((coin) => [coin.nullifier, coin]));
    const ofTransaction = (nullifier: string): readonly string[] =>
      this.#built.findLast(({ nullifiers }) => nullifiers.includes(nullifier))?.identifiers ?? [];
    const reserved = [...wallet.state.pendingSpends].map(([nullifier, [{ nonce }]]): Parked => {
      const booking = wallet.bookings?.[nonce];
      return {
        nullifier,
        identifiers: ofTransaction(nullifier),
        ...(booking?.seen === undefined ? {} : { seenMs: booking.seen.getTime() }),
        ...(booking?.ttl === undefined ? {} : { ttlMs: booking.ttl.getTime() }),
      };
    });
    const inState = new Set(reserved.map(({ nullifier }) => nullifier));
    const placed = [...reserved, ...this.#parked.filter(({ nullifier }) => !inState.has(nullifier))].flatMap(
      (reservation) => {
        const coin = coins.get(reservation.nullifier);
        return coin === undefined || coin.status.kind === 'spent' ? [] : [{ reservation, coin }];
      },
    );
    const free = placed.filter(({ coin }) => coin.status.kind === 'unspent');
    const withSpends = free.reduce((state, { coin }) => state.spend(keys, qualified(coin), 0)[0], built);
    return {
      state: this.#withOutputs(withSpends, pass, wallet, keys),
      bookings: Object.fromEntries(free.map(({ reservation, coin }) => [coin.nonce, bookingOf(reservation)])),
      parked: placed.filter(({ coin }) => coin.status.kind === 'held-back').map(({ reservation }) => reservation),
    };
  }

  /** The wallet took the state `onto` gave for `pass`. */
  hold({ parked }: HeldState, pass: ShieldedPass): void {
    this.#parked = parked;
    if (pass.complete) this.#forget(pass.height, pass.blockTimeMs);
  }

  /**
   * The wallet without the outputs whose transaction is over at `height`, a block of `timeMs` that was applied. One
   * that was found in a block is not among them: the pass that reads it decides.
   */
  expire(wallet: CoreWallet, keys: ZswapSecretKeys, height: number, timeMs: number): CoreWallet {
    const over = [...wallet.state.pendingOutputs]
      .filter(([commitment]) => !this.#found.has(commitment) && this.#isOver(commitment, height, timeMs))
      .map(([, [coin]]) => coin);
    this.#forget(height, timeMs);
    if (over.length === 0) return wallet;
    // The ledger gives up an expected output when the offer that was to bring it is reported as failed.
    const state = over.reduce((expecting, coin) => expecting.applyFailed(offerOf(coin, keys)), wallet.state);
    const coins = CoinHashesMap.pickAllCoins(state);
    return { ...wallet, state, coinHashes: CoinHashesMap.updateWithCoins(keys, wallet.coinHashes, coins) };
  }

  save(): SavedReservations {
    const kept = { built: this.#built, parked: this.#parked };
    if (this.#lookedTo === undefined) return kept;
    // An output that was found and is not read yet is looked for again, from its block on.
    return { ...kept, lookedTo: Math.min(this.#lookedTo, ...[...this.#found.values()].map((height) => height - 1)) };
  }

  #withOutputs(state: ZswapLocalState, pass: ShieldedPass, wallet: CoreWallet, keys: ZswapSecretKeys): ZswapLocalState {
    const held = new Set(pass.coins.map(({ commitment }) => commitment));
    const isOver = (commitment: string): boolean =>
      pass.complete && this.#isOver(commitment, pass.height, pass.blockTimeMs);
    return [...wallet.state.pendingOutputs]
      .filter(([commitment]) => !held.has(commitment) && !isOver(commitment))
      .reduce((expecting, [, [coin]]) => expecting.watchFor(keys.coinPublicKey, coin), state);
  }

  /** Whether no block can bring the output any more: those up to `height` were looked in, and later ones are too late. */
  #isOver(commitment: string, height: number, timeMs: number): boolean {
    return (
      (this.#lookedTo ?? -1) >= height &&
      this.#built.some(({ outputs, untilMs }) => outputs.includes(commitment) && untilMs < timeMs)
    );
  }

  /** Forgets the transactions that are over at a height, but for those of a found output that no pass has read yet. */
  #forget(height: number, timeMs: number): void {
    if ((this.#lookedTo ?? -1) < height) return;
    this.#built = this.#built.filter(
      ({ outputs, untilMs }) => untilMs >= timeMs || outputs.some((commitment) => this.#found.has(commitment)),
    );
  }

  #release(transaction: AnyTransaction, offers: readonly (AnyTransaction['guaranteedOffer'] | undefined)[]): void {
    if (this.#parked.length === 0) return;
    const nullifiers = new Set(offers.flatMap((offer) => offer?.inputs.map(({ nullifier }) => nullifier) ?? []));
    const identifiers = new Set(transaction.identifiers());
    this.#parked = this.#parked.filter(
      (parked) => !(nullifiers.has(parked.nullifier) && parked.identifiers.every((id) => identifiers.has(id))),
    );
  }
}

const offerOf = (coin: ShieldedCoinInfo, keys: ZswapSecretKeys): ZswapOffer<PreProof> => {
  const output = ZswapOutput.new(coin, 0, keys.coinPublicKey, keys.encryptionPublicKey);
  return ZswapOffer.fromOutput(output, coin.type, coin.value);
};

const qualified = (coin: ShieldedCoin): Parameters<ZswapLocalState['spend']>[1] => ({
  type: coin.type,
  nonce: coin.nonce,
  value: coin.value,
  mt_index: BigInt(coin.position),
});

const bookingOf = ({ seenMs, ttlMs }: Parked): Bookings[string] => ({
  ...(seenMs === undefined ? {} : { seen: new Date(seenMs) }),
  ...(ttlMs === undefined ? {} : { ttl: new Date(ttlMs) }),
});
