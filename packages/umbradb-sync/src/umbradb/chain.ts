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
 * UmbraDB's public answers as the package reads them. Every hash, commitment, nullifier and identifier is bare
 * lower-case hex (UmbraDB writes some of them with `0x`), every height and index a safe integer, every time in
 * milliseconds since 1970. The client checks the form of each before it gives it.
 */

/** The transactions a block may have: an answer that names one at this index or a higher one is refused. */
export const TRANSACTIONS_A_BLOCK = 2 ** 20;

export interface ChainHead {
  readonly height: number;
  readonly hash: string;
  readonly timeMs: number;
  readonly protocolVersion: number;
}

export interface ChainSegment {
  readonly segment: number;
  readonly success: boolean;
}

export interface ChainTransaction {
  readonly hash: string;
  readonly index: number;
  readonly kind: 'regular' | 'system';
  readonly outcome: 'success' | 'partial' | 'failure';
  /** Null where the server does not store them. */
  readonly segments: readonly ChainSegment[] | null;
  /** Null where the server does not store them. */
  readonly identifiers: readonly string[] | null;
}

/** A block's transactions; null where the server cannot tell an empty block from one it did not parse. */
export interface ChainBlock extends ChainHead {
  readonly parentHash: string;
  readonly transactions: readonly ChainTransaction[] | null;
}

/** A transaction found by an identifier, with the block that holds it. */
export interface LocatedTransaction extends ChainTransaction {
  readonly block: ChainHead;
}

export interface ZswapInputRow {
  readonly transactionIndex: number;
  readonly nullifier: string;
}

export interface ZswapOutputRow {
  readonly transactionIndex: number;
  readonly commitment: string;
  /** Its position in the Zswap commitment tree. */
  readonly position: number;
  /** The contract that owns it; null for a user's coin. */
  readonly contract: string | null;
}

/** One unshielded output, created or spent in a block, whoever owns it. */
export interface UnshieldedBlockRow {
  readonly transactionIndex: number;
  readonly intentHash: string;
  readonly outputNo: number;
  /** Bech32m address. */
  readonly owner: string;
  readonly tokenType: string;
  readonly value: bigint;
}

/** A block with every part the package follows: transactions, shielded inputs and outputs, unshielded rows. */
export interface FollowedBlock extends ChainBlock {
  readonly transactions: readonly ChainTransaction[];
  readonly zswapInputs: readonly ZswapInputRow[];
  readonly zswapOutputs: readonly ZswapOutputRow[];
  readonly unshieldedCreated: readonly UnshieldedBlockRow[];
  readonly unshieldedSpent: readonly UnshieldedBlockRow[];
}

/** Where an event of an unshielded output lies. */
export interface RowPlace {
  readonly height: number;
  readonly transactionIndex: number;
}

/** An output of one address, as the `unshielded` routes give it. */
export interface UnshieldedRow {
  readonly intentHash: string;
  readonly outputNo: number;
  readonly tokenType: string;
  readonly value: bigint;
  readonly created: RowPlace;
  readonly createdAtMs: number;
  readonly spent: RowPlace | null;
  /** Null where the server cannot tell. */
  readonly registeredForDustGeneration: boolean | null;
}

/** All pages of one read, every row as of one block. A row the server gave twice appears once. */
export interface UnshieldedRows {
  readonly height: number;
  readonly hash: string;
  readonly rows: readonly UnshieldedRow[];
}

/** One output in a frame of `unshielded.changes`: a spent one names no creation block. */
export interface UnshieldedFrameRow {
  readonly transactionIndex: number;
  readonly intentHash: string;
  readonly outputNo: number;
  readonly tokenType: string;
  readonly value: bigint;
  readonly registeredForDustGeneration: boolean | null;
}

/** An address's changes in one block; `incomplete` when the block held more than a message carries. */
export type UnshieldedFrame =
  | {
      readonly address: string;
      readonly incomplete: false;
      readonly created: readonly UnshieldedFrameRow[];
      readonly spent: readonly UnshieldedFrameRow[];
    }
  | { readonly address: string; readonly incomplete: true };

export interface DustParameterValues {
  readonly nightDustRatio: bigint;
  readonly generationDecayRate: bigint;
  readonly dustGracePeriodSeconds: bigint;
}

/** The ledger parameters stored at a height: they govern the block after it. */
export interface ChainParameters {
  readonly height: number;
  /** The ledger's own serialization, for `LedgerParameters.deserialize`. */
  readonly serialized: Uint8Array;
  readonly dust: DustParameterValues;
  readonly globalTtlSeconds: number;
  readonly shieldedRootTtlSeconds: number;
}
