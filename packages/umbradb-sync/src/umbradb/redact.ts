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
 * The one rule for what leaves the package as text: hooks, error messages and log lines. Code never writes a secret
 * into a message; this is the net under it, and under messages other packages wrote.
 */

const RULES: readonly (readonly [RegExp, string])[] = [
  // Keys, nonces, nullifiers, commitments and hashes, which no reader can tell apart: any 8 bytes of hex or more.
  [/(?:0x)?[0-9a-f]{16,}/gi, '<hex>'],
  // Addresses, viewing keys and secret keys in Bech32m: the prefix says which kind it was.
  [/\b(mn_[a-z0-9_-]+?1)[02-9ac-hj-np-z]{20,}/gi, '$1<…>'],
  // Bytes written out as numbers.
  [/\d{1,3}(?:\s*,\s*\d{1,3}){15,}/g, '<bytes>'],
  // A mnemonic: twelve words or more of a BIP-39 list's lengths, one space apart.
  [/\b[a-z]{3,8}(?: [a-z]{3,8}){11,}\b/g, '<words>'],
  [/\b(positions?|tree index|mt_index|nonce)(\W{1,3})\d+/gi, '$1$2<n>'],
];

/** `text` without anything that could be a mnemonic, a key, a coin nonce, a tree position or a nullifier. */
export const redact = (text: string): string =>
  RULES.reduce((safe, [pattern, replacement]) => safe.replace(pattern, replacement), text);

/** What went wrong, safe to show and to log: the message of an error, never its stack or its cause. */
export const messageOf = (error: unknown): string =>
  redact(error instanceof Error ? error.message : typeof error === 'string' ? error : 'an unknown failure');
