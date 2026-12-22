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
  dustCommitment,
  dustFirstNonce,
  type DustGenerationInfo,
  dustInitialNonce,
  DustLocalState,
  dustNullifier,
  type DustParameters,
  DustSecretKey,
  LedgerParameters,
  type QualifiedDustOutput,
  successorDustUtxo,
  type UnprovenTransaction,
} from '@midnightntwrk/ledger-v9';
import type { BuiltDust, DustPort, ReservedDust } from '../../../src/ports/types.js';
import { StateMismatchError } from '../../../src/private/errors.js';
import type { DustChain, DustCoin, DustPass, DustSpend } from '../../../src/private/types.js';
import { hash32, NIGHT, type StandInBlock, type StandInUnshielded } from '../../standin/index.js';
import { FakePort, ledgerMs } from './port.js';
import { NO_TREE, rootHex } from './shielded.js';

/**
 * Dust of one wallet on a chain where every NIGHT output and every Dust coin is the wallet's: real coins, and spends
 * confirmed as the chain would, from a transaction the wallet built. A spend is in the passes up to the first that is
 * accepted.
 */
export class DustLedger {
  readonly key: DustSecretKey;
  readonly parameters: DustParameters = LedgerParameters.initialParameters().dust;
  #chains: DustChain[] = [];
  /** Nullifiers of the spends that an accepted pass had. */
  #told: ReadonlySet<bigint> = new Set();
  #size = 0;

  constructor(seed: Uint8Array) {
    this.key = DustLedger.keyOf(seed);
  }

  static keyOf(seed: Uint8Array): DustSecretKey {
    return DustSecretKey.fromSeed(seed);
  }

  get chains(): readonly DustChain[] {
    return this.#chains;
  }

  chain(index: number): DustChain {
    const chain = this.#chains[index];
    if (chain === undefined) throw new Error(`there is no Dust chain ${index}`);
    return chain;
  }

  /** A NIGHT output starts to generate Dust. @returns The output as a block shows it. */
  night(label: string, value: bigint, createdAtMs: number, owner: string): StandInUnshielded {
    const intentHash = hash32(`intent of ${label}`);
    const backingNight = dustInitialNonce(0n, intentHash);
    const first = this.#coin({
      initialValue: 0n,
      nonce: dustFirstNonce(backingNight, this.key.publicKey),
      seq: 0,
      createdAtMs,
      backingNight,
    });
    this.#chains.push({
      generationIndex: this.#chains.length,
      generation: { value, initialNonce: backingNight, endedAtMs: null },
      first,
      current: first,
      settled: true,
      spends: [],
    });
    return { intentHash, outputNo: 0, owner, tokenType: NIGHT, value, registeredForDustGeneration: true };
  }

  /** The chain takes a transaction the wallet built: each of its Dust spends makes its follow-up coin. */
  confirm(transaction: UnprovenTransaction, height: number): readonly DustSpend[] {
    return [...(transaction.intents?.values() ?? [])].flatMap(({ dustActions }) =>
      (dustActions?.spends ?? []).map((spend) => {
        const index = this.#chains.findIndex(({ current }) => current.nullifier === spend.oldNullifier);
        const confirmed = this.spend(index, spend.vFee, dustActions?.ctime ?? new Date(0), height);
        const commitment = dustCommitment(this.qualified(confirmed.created));
        if (commitment !== spend.newCommitment) throw new Error('the follow-up coin is not the one built');
        return confirmed;
      }),
    );
  }

  /** The chain's current coin is spent, by whoever has the wallet's keys. */
  spend(index: number, fee: bigint, declaredAt: Date, height: number): DustSpend {
    const chain = this.chain(index);
    const next = successorDustUtxo(
      this.qualified(chain.current),
      declaredAt,
      fee,
      BigInt(this.#size),
      this.#generation(chain),
      this.key,
      this.parameters,
    );
    const { initialValue, nonce, seq, ctime, backingNight } = next;
    const created = this.#coin({ initialValue, nonce, seq, createdAtMs: ctime.getTime(), backingNight });
    const spend: DustSpend = {
      spent: chain.current,
      created,
      fee,
      declaredAtMs: declaredAt.getTime(),
      fromHeight: height,
      toHeight: height,
    };
    this.#chains[index] = { ...chain, current: created, spends: [...chain.spends, spend] };
    return spend;
  }

  /** A coin after the chain's current one may exist unread. */
  unsettle(index: number, settled = false): void {
    this.#chains[index] = { ...this.chain(index), settled };
  }

  /** What a manifest names of both trees, as they are now. */
  names(): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
    const whole = this.#whole();
    return {
      paths: { leaves: this.#size, root: rootHex(whole.commitmentTreeRoot()) },
      'first-coins': { entries: this.#chains.length },
      'generation-paths': { root: rootHex(whole.generatingTreeRoot()) },
    };
  }

  /** A pass with these chains was accepted. */
  forget(chains: readonly DustChain[]): void {
    this.#told = new Set([
      ...this.#told,
      ...chains.flatMap(({ spends }) => spends.map(({ spent }) => spent.nullifier)),
    ]);
  }

  pass(block: StandInBlock, given: Partial<DustPass> = {}): DustPass {
    const chains = this.#chains.map((chain) => ({
      ...chain,
      spends: chain.spends.filter(({ spent }) => !this.#told.has(spent.nullifier)),
    }));
    const whole = this.#whole();
    const { nightDustRatio, generationDecayRate, dustGracePeriodSeconds } = this.parameters;
    return {
      area: 'dust',
      height: block.height,
      blockHash: block.hash,
      blockTimeMs: ledgerMs(block.timeMs),
      complete: chains.every(({ settled }) => settled),
      unreadable: 0,
      ms: 1,
      eraFirstHeight: 0,
      parameters: { nightDustRatio, generationDecayRate, dustGracePeriodSeconds },
      commitmentTree: { size: this.#size, root: rootHex(whole.commitmentTreeRoot()), ...NO_TREE },
      generationTree: { size: chains.length, root: rootHex(whole.generatingTreeRoot()), ...NO_TREE },
      chains,
      ...given,
    };
  }

  build(pass: DustPass, reserved: readonly ReservedDust[]): BuiltDust {
    const whole = this.#whole(pass.generationTree.size, pass.commitmentTree.size);
    if (rootHex(whole.commitmentTreeRoot()) !== pass.commitmentTree.root) {
      throw new StateMismatchError('the Dust state is not at the root of the manifest');
    }
    const current = pass.chains.filter(({ settled }) => settled).map((chain) => chain.current);
    const until = new Map(reserved.map((one) => [one.nullifier, one.until]));
    return {
      state: current.reduce(
        (state, coin) => state.addUtxo(coin.nullifier, this.qualified(coin), until.get(coin.nullifier)),
        whole,
      ),
      notHeld: reserved
        .map(({ nullifier }) => nullifier)
        .filter((nullifier) => !current.some((coin) => coin.nullifier === nullifier)),
    };
  }

  qualified(coin: DustCoin): QualifiedDustOutput {
    return {
      initialValue: coin.initialValue,
      owner: this.key.publicKey,
      nonce: coin.nonce,
      seq: coin.seq,
      ctime: new Date(coin.createdAtMs),
      backingNight: coin.backingNight,
      mtIndex: BigInt(coin.position),
    };
  }

  #coin(coin: Omit<DustCoin, 'position' | 'nullifier'>): DustCoin {
    const placed = { ...coin, position: this.#size, nullifier: 0n };
    this.#size += 1;
    return { ...placed, nullifier: dustNullifier(this.qualified(placed), this.key) };
  }

  /** Both trees at their sizes, with every coin a chain ever had, and no coin to spend. */
  #whole(generationSize: number = this.#chains.length, commitmentSize: number = this.#size): DustLocalState {
    const chains = this.#chains.slice(0, generationSize);
    const generations = chains.reduce(
      (state, chain) =>
        state.insertGenerationInfo(
          BigInt(chain.generationIndex),
          this.#generation(chain),
          chain.generation.initialNonce,
        ),
      new DustLocalState(this.parameters),
    );
    return chains
      .flatMap(({ first, spends }) => [first, ...spends.map(({ created }) => created)])
      .filter(({ position }) => position < commitmentSize)
      .toSorted((a, b) => a.position - b.position)
      .reduce((state, coin) => state.insertCommitment(BigInt(coin.position), this.qualified(coin), true), generations);
  }

  #generation({ generation }: DustChain): DustGenerationInfo {
    return {
      value: generation.value,
      owner: this.key.publicKey,
      nonce: generation.initialNonce,
      dtime: generation.endedAtMs === null ? undefined : new Date(generation.endedAtMs),
    };
  }
}

export class FakeDustPort extends FakePort<DustPass> implements DustPort {
  /** Set to make every build throw. */
  buildError: Error | undefined;
  readonly #ledger: DustLedger;

  constructor(ledger: DustLedger) {
    super('dust');
    this.#ledger = ledger;
  }

  build(pass: DustPass, _key: DustSecretKey, reserved: readonly ReservedDust[]): BuiltDust {
    if (this.buildError !== undefined) throw this.buildError;
    return this.#ledger.build(pass, reserved);
  }

  protected override forget({ chains }: DustPass): void {
    this.#ledger.forget(chains);
  }
}
