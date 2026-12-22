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
import { Kernel } from '../../../src/vendor/universal-client/scan/web/kernel.js';
import { degrade, type TreeHash } from '../../../src/vendor/umbradb/private-sync/merkle/index.js';
import { nodePlatform } from '../../../src/platform/node.js';

/** The real scan kernel, for ciphertexts and tree hashes. */
export const kernel = new Kernel(await nodePlatform.scanKernel());

/** The hash of the ledger's Merkle trees. */
export const treeHash: TreeHash = { leaf: degrade, node: (left, right) => kernel.hash2(left, right) };

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

export const unhex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

/** An integer in `length` little-endian bytes. */
export const le = (value: bigint, length = 32): Uint8Array => {
  const out = new Uint8Array(length);
  for (let at = 0, rest = value; at < length; at += 1, rest >>= 8n) out[at] = Number(rest & 0xffn);
  return out;
};

/** The integer little-endian bytes hold. */
export const ofLe = (bytes: Uint8Array): bigint => bytes.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);

export const joined = (parts: readonly Uint8Array[]): Uint8Array => Uint8Array.from(Buffer.concat(parts));

/** Bytes nobody owns, below the ledger's field when read as one little-endian element. */
export const noise = (length = 32): Uint8Array => {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  if (length === 32) bytes[31] = 0;
  return bytes;
};
