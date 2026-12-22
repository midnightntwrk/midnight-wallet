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
import { coinCommitment, coinNullifier, type ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import {
  encryptionSecretKeyScalar,
  JUBJUB_SCALAR_ORDER,
} from '../../../src/vendor/universal-client/scan/web/secret-key.js';
import { GroupedTree } from '../../../src/vendor/umbradb/private-sync/merkle/index.js';
import {
  commitmentEntry,
  nullifierEntry,
  nullifierRecord,
  OUTPUT_CIPHERTEXT_BYTES,
  readRecord,
  SCALAR_FIELD_PRIME,
} from '../../../src/vendor/umbradb/private-sync/tables/index.js';
import { DateMapWriter } from '../../../src/vendor/umbradb/private-sync/tables/files/date-map.js';
import type { StandInBlock, StandInChain } from '../index.js';
import { type AreaContents, type StandInAreaOptions, StandInPrivateArea } from './area.js';
import { hex, joined, kernel, le, noise, ofLe, treeHash, unhex } from './bytes.js';

/** An output of a wallet's on the stand-in chain, as the wallet will see it. */
export interface StandInCoin {
  readonly position: number;
  readonly commitment: string;
  readonly nullifier: string;
  readonly nonce: string;
  readonly type: string;
  readonly value: bigint;
}

/** The output's ciphertext: a point, and six elements hidden by the pads the receiver's key gives with it. */
const encrypted = (keys: ZswapSecretKeys, coin: Pick<StandInCoin, 'nonce' | 'type' | 'value'>): Uint8Array => {
  const ephemeral = le((ofLe(noise()) % (JUBJUB_SCALAR_ORDER - 1n)) + 1n);
  const secret = encryptionSecretKeyScalar(keys.encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize());
  const point = kernel.publicKey(ephemeral);
  const pads = kernel.pads(point, secret);
  if (pads === null) throw new Error('the point made for a ciphertext is not one');
  const nonce = unhex(coin.nonce);
  const type = unhex(coin.type);
  const parts = [
    0n,
    BigInt(nonce[31]),
    ofLe(nonce.subarray(0, 31)),
    BigInt(type[31]),
    ofLe(type.subarray(0, 31)),
    coin.value,
  ];
  const elements = parts.map((part, i) => le((ofLe(pads.subarray(i * 32, (i + 1) * 32)) + part) % SCALAR_FIELD_PRIME));
  return joined([point, ...elements]);
};

/**
 * `mod-shielded` over a stand-in chain.
 *
 * ```ts
 * const shielded = new StandInShielded(chain);
 * const coin = shielded.receive(keys, { value: 5n });
 * standIn.append({
 *   transactions: [{ hash, zswapOutputs: [{ commitment: coin.commitment, position: coin.position }] }],
 * });
 * shielded.spend(coin, { transactionIndex: 0 });
 * standIn.append({ transactions: [{ hash, zswapInputs: [{ nullifier: coin.nullifier }] }] });
 * ```
 */
export class StandInShielded extends StandInPrivateArea {
  readonly #entries: Uint8Array[] = [];
  readonly #records: Uint8Array[] = [];
  readonly #tree = new GroupedTree(treeHash);
  readonly #nullifiers: Uint8Array[] = [];
  readonly #nullifierRecords: Uint8Array[] = [];
  readonly #days = new DateMapWriter();
  #dateMap = new Uint8Array();
  #before: readonly [number, number] = [0, 0];

  constructor(chain: StandInChain, options: StandInAreaOptions = {}) {
    super('shielded', chain, options);
  }

  /**
   * An output to the owner of `keys`; with `ciphertext: false` one that only its commitment tells of, and with other
   * keys there one whose ciphertext tells their owner of a coin that is not theirs, as the network accepts it.
   */
  receive(
    keys: ZswapSecretKeys,
    coin: { readonly value: bigint; readonly type?: string; readonly nonce?: string },
    { ciphertext = keys }: { readonly ciphertext?: ZswapSecretKeys | false } = {},
  ): StandInCoin {
    const info = { value: coin.value, type: coin.type ?? '00'.repeat(32), nonce: coin.nonce ?? hex(noise()) };
    const commitment = coinCommitment(info, keys.coinPublicKey);
    const position = this.#append(unhex(commitment), ciphertext === false ? null : encrypted(ciphertext, info));
    return { ...info, position, commitment, nullifier: coinNullifier(info, keys.coinSecretKey) };
  }

  /** Outputs that are nobody's of the test. */
  strangers(count: number): void {
    for (let i = 0; i < count; i += 1) this.#append(noise(), noise(OUTPUT_CIPHERTEXT_BYTES));
  }

  spend(
    coin: Pick<StandInCoin, 'nullifier'>,
    { transactionIndex = 0 }: { readonly transactionIndex?: number } = {},
  ): void {
    this.nullifier(coin.nullifier, transactionIndex);
  }

  /** Any nullifier: a stranger's, or one that begins as a coin's does. */
  nullifier(nullifier: string, transactionIndex = 0): void {
    const { height } = this.next();
    this.#nullifiers.push(nullifierEntry(unhex(nullifier)));
    this.#nullifierRecords.push(nullifierRecord(unhex(nullifier), height, transactionIndex));
  }

  #append(commitment: Uint8Array, ciphertext: Uint8Array | null): number {
    this.next();
    this.#entries.push(commitmentEntry(ciphertext));
    this.#records.push(readRecord(commitment, ciphertext));
    return this.#tree.append(commitment);
  }

  protected contents(block: StandInBlock): AreaContents {
    const [commitments, nullifiers] = this.#before;
    const day = this.#days.block(Math.floor(block.timeMs / 1000), this.#before);
    day.commit();
    this.#dateMap = Uint8Array.from(joined([this.#dateMap, day.bytes]));
    this.#before = [this.#entries.length, this.#nullifiers.length];
    this.#tree.commit();
    return {
      files: {
        commitments: joined(this.#entries),
        nullifiers: joined(this.#nullifiers),
        paths: this.#tree.closedRoots(),
        'date-map': this.#dateMap,
      },
      tables: {
        commitments: { recordBytes: 98, records: [...this.#records] },
        nullifiers: { recordBytes: 33, records: [...this.#nullifierRecords] },
        paths: {
          recordBytes: 8192,
          records: Array.from({ length: this.#tree.groups }, (_, g) => this.#tree.record(g)),
        },
      },
      fields: {
        commitments: { fileBytes: 36, entries: this.#entries.length },
        nullifiers: { fileBytes: 7, entries: this.#nullifiers.length },
        paths: { fileBytes: 32, root: hex(this.#tree.root()), openRoot: hex(this.#tree.openRoot()) },
        'date-map': { entries: this.#days.days },
      },
      added: {
        commitments: joined(this.#entries.slice(commitments)),
        nullifiers: joined(this.#nullifiers.slice(nullifiers)),
      },
    };
  }
}
