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
import { coinCommitment, type ShieldedCoinInfo } from '@midnightntwrk/ledger-v9';
import type { Kernel } from '../vendor/universal-client/scan/web/kernel.js';
import {
  COMMITMENT_POINT_BYTES,
  readRecordParts,
  rebuildElements,
  SCALAR_FIELD_PRIME,
} from '../vendor/umbradb/private-sync/tables/index.js';
import { fromLittleEndian, toHex, toLittleEndian } from './bytes.js';

const ELEMENT_BYTES = 32;

/** 32 bytes as the ledger puts them in two field elements: the last byte, then the other 31. */
const bytes32 = (last: bigint, others: bigint): string | undefined => {
  if (last > 0xffn || others >= 1n << 248n) return undefined;
  const bytes = toLittleEndian(others);
  bytes[31] = Number(last);
  return toHex(bytes);
};

/** Whether a commitment is the one a read record begins with: its first 16 bytes. */
export const isRecordOf = (record: Uint8Array, commitment: string): boolean =>
  commitment.startsWith(toHex(readRecordParts(record).commitment));

/**
 * The coin of an output, from its entry in the commitments file and its read record. Undefined when they do not give a
 * coin of this wallet whose commitment the record begins with.
 */
export const openRecord = (
  kernel: Pick<Kernel, 'pads'>,
  viewingScalar: Uint8Array,
  coinPublicKey: string,
  entry: Uint8Array,
  record: Uint8Array,
): { readonly coin: ShieldedCoinInfo; readonly commitment: string } | undefined => {
  const { elements } = readRecordParts(record);
  const pads = kernel.pads(entry.subarray(0, COMMITMENT_POINT_BYTES), viewingScalar);
  if (elements === undefined || pads === null) return undefined;
  const whole = rebuildElements(elements, pads);
  // The file and the record leave out element 0, so the first message is number 1.
  const message = (i: number): bigint => {
    const element = fromLittleEndian(whole.subarray((i - 1) * ELEMENT_BYTES, i * ELEMENT_BYTES));
    const pad = fromLittleEndian(pads.subarray(i * ELEMENT_BYTES, (i + 1) * ELEMENT_BYTES));
    return (((element - pad) % SCALAR_FIELD_PRIME) + SCALAR_FIELD_PRIME) % SCALAR_FIELD_PRIME;
  };
  const nonce = bytes32(message(1), message(2));
  const type = bytes32(message(3), message(4));
  const value = message(5);
  if (nonce === undefined || type === undefined || value >= 1n << 128n) return undefined;
  const coin = { nonce, type, value };
  const commitment = coinCommitment(coin, coinPublicKey);
  return isRecordOf(record, commitment) ? { coin, commitment } : undefined;
};
