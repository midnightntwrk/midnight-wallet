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
import type { ChainHead, ChainTransaction } from '../../umbradb/chain.js';

/** Changes given to the SDK in one update: every one from a block of the same protocol version. */
export interface HistoryBatch<Change> {
  readonly changes: readonly Change[];
  readonly protocolVersion: number;
}

/**
 * One part's movements on their way to the wallet's history. A movement is owed from the pass that brought it until the
 * SDK has taken its change; what is owed is saved with the wallet.
 */
export interface PartHistory<Pass, Change> {
  /** The wallet holds the pass's state: what it brought is owed from now on. */
  passed(pass: Pass): void;
  /** Finds the transactions of what is owed. Rejects when a read failed: the next call tries again. */
  tie(signal: AbortSignal): Promise<void>;
  /** Changes that are ready, the same ones until they are given. */
  next(): HistoryBatch<Change> | undefined;
  /** The SDK took the changes `next` gave. */
  given(): void;
}

/** A transaction with the block that holds it. */
export interface PlacedTransaction {
  readonly transaction: ChainTransaction;
  readonly block: ChainHead;
}
