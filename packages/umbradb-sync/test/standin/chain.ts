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
import { createHash } from 'node:crypto';
import type { StandInBlock, StandInUnshielded } from './types.js';

/** A block's time as the ledger keeps it: whole seconds, here in milliseconds. */
export const ledgerMs = (timeMs: number): number => Math.floor(timeMs / 1000) * 1000;

/** 32 bytes of bare hex, the same for the same label. */
export const hash32 = (label: string): string => createHash('sha256').update(label).digest('hex');

/** The token type of NIGHT. */
export const NIGHT = '00'.repeat(32);

/** An unshielded output with where it was created and, once it was, spent. */
export interface PlacedOutput extends StandInUnshielded {
  readonly height: number;
  readonly txIndex: number;
  readonly timeMs: number;
  readonly spent: { readonly height: number; readonly txIndex: number } | null;
}

/** A block as a test writes it: whatever is left out follows from the block before it. */
export type NewBlock = Partial<StandInBlock>;

/** The constructed chain the stand-in servers serve: blocks from height 0 on, six seconds apart, on ledger 9. */
export class StandInChain {
  readonly #blocks: StandInBlock[] = [];
  readonly #outputs = new Map<string, PlacedOutput>();

  /** @param genesis Block 0; by default empty, one hour old, on the protocol version of a ledger-9 chain. */
  constructor(genesis: NewBlock = {}) {
    this.append({
      timeMs: Math.floor(Date.now() / 1000) * 1000 - 3_600_000,
      protocolVersion: 2_001_100,
      parentHash: '00'.repeat(32),
      ...genesis,
    });
  }

  get blocks(): readonly StandInBlock[] {
    return this.#blocks;
  }

  get last(): StandInBlock {
    return this.at(this.#blocks.length - 1);
  }

  at(height: number): StandInBlock {
    const block = this.#blocks[height];
    if (block === undefined) throw new Error(`the stand-in chain has no block ${height}`);
    return block;
  }

  append(block: NewBlock = {}): StandInBlock {
    const height = this.#blocks.length;
    const parent = this.#blocks[height - 1];
    const whole: StandInBlock = {
      height,
      hash: hash32(`block ${height}`),
      parentHash: parent?.hash ?? '',
      // Not a whole second, as on a real chain.
      timeMs: (parent?.timeMs ?? 0) + 6_001,
      protocolVersion: parent?.protocolVersion ?? 0,
      transactions: [],
      ...block,
    };
    if (whole.height !== height) throw new Error(`the next block of the stand-in chain is ${height}`);
    this.#blocks.push(whole);
    whole.transactions.forEach((transaction, txIndex) => {
      for (const output of transaction.created ?? []) {
        this.#outputs.set(keyOf(output), { ...output, height, txIndex, timeMs: whole.timeMs, spent: null });
      }
      for (const { intentHash, outputNo } of transaction.spent ?? []) {
        const held = this.output({ intentHash, outputNo });
        this.#outputs.set(keyOf(held), { ...held, spent: { height, txIndex } });
      }
    });
    return whole;
  }

  output(id: { readonly intentHash: string; readonly outputNo: number }): PlacedOutput {
    const held = this.#outputs.get(keyOf(id));
    if (held === undefined) throw new Error('the stand-in chain never created the output it is asked about');
    return held;
  }

  /** Every output of the address, in creation order. */
  outputsOf(address: string): readonly PlacedOutput[] {
    return [...this.#outputs.values()].filter((output) => output.owner === address);
  }
}

const keyOf = (id: { readonly intentHash: string; readonly outputNo: number }): string =>
  `${id.intentHash}#${id.outputNo}`;
