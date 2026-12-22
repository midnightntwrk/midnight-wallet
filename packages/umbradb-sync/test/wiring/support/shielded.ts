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
  coinCommitment,
  coinNullifier,
  createShieldedCoinInfo,
  shieldedToken,
  type ShieldedCoinInfo,
  ZswapLocalState,
  ZswapSecretKeys,
} from '@midnightntwrk/ledger-v9';
import type { ShieldedPort } from '../../../src/ports/types.js';
import { StateMismatchError } from '../../../src/private/errors.js';
import type { FoundOutput, ShieldedCoin, ShieldedPass } from '../../../src/private/types.js';
import type { StandInBlock, StandInTransaction } from '../../standin/index.js';
import { FakePort, ledgerMs } from './port.js';

const DAY_MS = 86_400_000;

type OutputRow = NonNullable<StandInTransaction['zswapOutputs']>[number];
type InputRow = NonNullable<StandInTransaction['zswapInputs']>[number];

export const TOKEN = shieldedToken().raw;

/** 32 little-endian bytes in hex, as a manifest gives a root. */
export const rootHex = (root: bigint | undefined): string =>
  (root ?? 0n).toString(16).padStart(64, '0').match(/../g)?.toReversed().join('') ?? '';

export const NO_TREE = { openRoot: '00'.repeat(32), closedRoots: new Uint8Array(), groups: new Map() };

/**
 * Shielded coins of one wallet on a chain where every output is the wallet's: real coins, commitments and nullifiers,
 * and passes a ledger state is built from. The coin of position N is the Nth received. A spent coin is in the passes up
 * to the first that is accepted.
 */
export class ShieldedLedger {
  readonly keys: ZswapSecretKeys;
  #coins: ShieldedCoin[] = [];
  /** Positions of spent coins that an accepted pass had. */
  #told: ReadonlySet<number> = new Set();
  /** Entries each file held before each day's first block; one day unless `newDay` is called. */
  #dates: { t0Ms: number; commitments: number[]; nullifiers: number[] };
  #nullifiers = 0;

  constructor(seed: Uint8Array, t0Ms: number) {
    this.keys = ShieldedLedger.keysOf(seed);
    this.#dates = { t0Ms: Math.floor(t0Ms / DAY_MS) * DAY_MS, commitments: [0], nullifiers: [0] };
  }

  static keysOf(seed: Uint8Array): ZswapSecretKeys {
    return ZswapSecretKeys.fromSeed(seed);
  }

  get coins(): readonly ShieldedCoin[] {
    return this.#coins;
  }

  coin(position: number): ShieldedCoin {
    const coin = this.#coins[position];
    if (coin === undefined) throw new Error(`no coin was received at ${position}`);
    return coin;
  }

  /** Later coins and spends are in the day that many days after the last. */
  newDay(days = 1): void {
    const { commitments, nullifiers } = this.#dates;
    for (let day = 0; day < days; day += 1) {
      commitments.push(this.#coins.length);
      nullifiers.push(this.#nullifiers);
    }
  }

  /** The wallet receives a coin. @returns The output as a block shows it. */
  receive(value: bigint, info: ShieldedCoinInfo = createShieldedCoinInfo(TOKEN, value)): OutputRow {
    const position = this.#coins.length;
    const commitment = coinCommitment(info, this.keys.coinPublicKey);
    const nullifier = coinNullifier(info, this.keys.coinSecretKey);
    this.#coins.push({ ...info, position, commitment, nullifier, status: { kind: 'unspent' } });
    return { commitment, position };
  }

  /** The coin is spent in a transaction. @returns The input as a block shows it. */
  spend(position: number, height: number, transactionIndex = 0): InputRow {
    const nullifierEntry = this.#nullifiers;
    this.#nullifiers += 1;
    this.#set(position, { kind: 'spent', height, transactionIndex, nullifierEntry });
    return { nullifier: this.coin(position).nullifier };
  }

  /** Seven bytes of the coin's nullifier were seen, and nothing settled it. */
  holdBack(position: number): void {
    this.#set(position, { kind: 'held-back' });
  }

  free(position: number): void {
    this.#set(position, { kind: 'unspent' });
  }

  /** A pass with these coins was accepted. */
  forget(coins: readonly ShieldedCoin[]): void {
    const spent = coins.filter(({ status }) => status.kind === 'spent').map(({ position }) => position);
    this.#told = new Set([...this.#told, ...spent]);
  }

  pass(block: StandInBlock, given: Partial<ShieldedPass> = {}): ShieldedPass {
    const coins = this.#coins.filter(({ position }) => !this.#told.has(position));
    return {
      area: 'shielded',
      height: block.height,
      blockHash: block.hash,
      blockTimeMs: ledgerMs(block.timeMs),
      complete: coins.every(({ status }) => status.kind !== 'held-back'),
      unreadable: 0,
      ms: 1,
      tree: { size: this.#coins.length, root: rootHex(this.#whole(this.#coins).merkleTreeRoot), ...NO_TREE },
      coins,
      dateMap: structuredClone(this.#dates),
      ...given,
    };
  }

  build(pass: ShieldedPass): ZswapLocalState {
    const all = this.#coins.slice(0, pass.tree.size);
    const whole = this.#whole(all);
    if (whole.firstFree !== BigInt(pass.tree.size) || rootHex(whole.merkleTreeRoot) !== pass.tree.root) {
      throw new StateMismatchError('the shielded state is not at the root of the manifest');
    }
    const free = new Set(pass.coins.flatMap(({ position, status }) => (status.kind === 'unspent' ? [position] : [])));
    return all
      .filter(({ position }) => !free.has(position))
      .reduce((state, { nullifier }) => state.removeCoinByNullifier(nullifier), whole);
  }

  #whole(coins: readonly ShieldedCoin[]): ZswapLocalState {
    return coins.reduce(
      (state, { type, nonce, value }) => state.insertCoin(this.keys, { type, nonce, value }),
      new ZswapLocalState(),
    );
  }

  #set(position: number, status: ShieldedCoin['status']): void {
    this.#coins = this.#coins.with(position, { ...this.coin(position), status });
  }
}

export class FakeShieldedPort extends FakePort<ShieldedPass> implements ShieldedPort {
  readonly foundOutputs: FoundOutput[] = [];
  /** Set to make every build throw. */
  buildError: Error | undefined;
  readonly #ledger: ShieldedLedger;

  constructor(ledger: ShieldedLedger) {
    super('shielded');
    this.#ledger = ledger;
  }

  build(pass: ShieldedPass): ZswapLocalState {
    if (this.buildError !== undefined) throw this.buildError;
    return this.#ledger.build(pass);
  }

  found(outputs: readonly FoundOutput[]): void {
    this.foundOutputs.push(...outputs);
    this.follow({ waiting: true });
  }

  protected override forget({ coins }: ShieldedPass): void {
    this.#ledger.forget(coins);
  }
}
