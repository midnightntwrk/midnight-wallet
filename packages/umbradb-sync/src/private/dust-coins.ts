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
  degradeToTransient,
  dustCommitment,
  dustFirstNonce,
  type DustGenerationInfo,
  dustNullifier,
  DustParameters,
  type DustSecretKey,
  type QualifiedDustOutput,
  successorDustUtxo,
  transientHash,
} from '@midnightntwrk/ledger-v9';
import type { DustParameterValues } from '../umbradb/chain.js';
import { generationValue } from '../vendor/umbradb/ledger/merkle-hash.js';
import { firstCoinRecordParts, type SpendFileEntry } from '../vendor/umbradb/private-sync/tables/index.js';
import { fromHex, toHex, toLittleEndian } from './bytes.js';
import type { DustChain, DustCoin } from './types.js';

type Generation = DustChain['generation'];

/** A coin as the ledger takes it. */
export const qualified = (coin: DustCoin, owner: bigint): QualifiedDustOutput => ({
  initialValue: coin.initialValue,
  owner,
  nonce: coin.nonce,
  seq: coin.seq,
  ctime: new Date(coin.createdAtMs),
  backingNight: coin.backingNight,
  mtIndex: BigInt(coin.position),
});

const coinOf = (output: QualifiedDustOutput, key: DustSecretKey): DustCoin => ({
  initialValue: output.initialValue,
  nonce: output.nonce,
  seq: output.seq,
  createdAtMs: output.ctime.getTime(),
  backingNight: output.backingNight,
  position: Number(output.mtIndex),
  nullifier: dustNullifier(output, key),
});

/** The NIGHT output behind a chain, as the ledger takes it. */
export const generationOf = ({ value, initialNonce, endedAtMs }: Generation, owner: bigint): DustGenerationInfo => ({
  value,
  owner,
  nonce: initialNonce,
  dtime: endedAtMs === null ? undefined : new Date(endedAtMs),
});

/** What the coin's position in the Dust commitment tree holds. */
export const commitmentLeaf = (coin: DustCoin, owner: bigint): Uint8Array =>
  toLittleEndian(dustCommitment(qualified(coin, owner)));

/** What the NIGHT output's position in the generation tree holds. */
export const generationLeaf = ({ value, initialNonce, endedAtMs }: Generation, owner: bigint): Uint8Array =>
  generationValue(
    { transientHash, degradeToTransient },
    {
      value,
      owner,
      nonce: fromHex(initialNonce),
      dtime: endedAtMs === null ? undefined : BigInt(endedAtMs / 1000),
    },
  );

/** The first Dust coin of a NIGHT output registered to the key, from its record. Only the trees prove it. */
export const firstCoinOf = (
  record: Uint8Array,
  key: DustSecretKey,
): { readonly generation: Generation; readonly first: DustCoin } => {
  const { initialNonce, initialValue, creationTime, position, nightValue, spentTime } = firstCoinRecordParts(record);
  const backingNight = toHex(initialNonce);
  const owner = key.publicKey;
  const output = {
    initialValue,
    owner,
    nonce: dustFirstNonce(backingNight, owner),
    seq: 0,
    ctime: new Date(Number(creationTime) * 1000),
    backingNight,
    mtIndex: position,
  };
  const endedAtMs = spentTime === null ? null : Number(spentTime) * 1000;
  return { generation: { value: nightValue, initialNonce: backingNight, endedAtMs }, first: coinOf(output, key) };
};

/** The coins a spend of `coin` with this entry makes, one for each set of parameters that gives another. */
export const successors = (
  coin: DustCoin,
  generation: Generation,
  { declaredTime, fee, position }: SpendFileEntry,
  parameters: readonly DustParameterValues[],
  key: DustSecretKey,
): readonly DustCoin[] => {
  const owner = key.publicKey;
  const made = new Map<bigint, DustCoin>();
  for (const { nightDustRatio, generationDecayRate, dustGracePeriodSeconds } of parameters) {
    const output = successorDustUtxo(
      qualified(coin, owner),
      new Date(declaredTime * 1000),
      fee,
      BigInt(position),
      generationOf(generation, owner),
      key,
      new DustParameters(nightDustRatio, generationDecayRate, dustGracePeriodSeconds),
    );
    // The parameters change nothing of the coin but its value.
    if (!made.has(output.initialValue)) made.set(output.initialValue, coinOf(output, key));
  }
  return [...made.values()];
};
