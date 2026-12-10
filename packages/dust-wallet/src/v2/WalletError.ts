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
import { Data } from 'effect';
import { type SnapshotFormat } from '@midnightntwrk/wallet-sdk-abstractions';
import { type LedgerOps } from '@midnightntwrk/wallet-sdk-utilities';
import { type InsufficientDustForFeeError } from '../types/DustWalletTypes.js';

export { InsufficientDustForFeeError } from '../types/DustWalletTypes.js';
export type { FeeCoverageEstimate } from '../types/DustWalletTypes.js';

export class OtherWalletError extends Data.TaggedError('Wallet.Other')<{
  message: string;
  cause?: unknown;
}> {}

export class SyncWalletError extends Data.TaggedError('Wallet.Sync')<{
  message: string;
  cause?: unknown;
}> {}

export class TransactingError extends Data.TaggedError('Wallet.Transacting')<{
  message: string;
  cause?: unknown;
}> {}

export class InsufficientFundsError extends Data.TaggedError('Wallet.InsufficientFunds')<{
  message: string;
  tokenType: string;
}> {}

/**
 * A transaction lookup, or a read or write of the history storage, failed in a way that may clear by trying again: the
 * indexer has not ingested the transaction yet, or is down, unreachable or rate-limiting, or the storage failed. The
 * wallet tries again. A failure that trying again cannot clear is a {@link TransactionLookupRefusedError} instead.
 */
export class TransactionHistoryError extends Data.TaggedError('Wallet.TransactionHistory')<{
  message: string;
  cause?: unknown;
}> {}

/**
 * A transaction's details were refused in a way waiting cannot change: the indexer refused the query (a 4xx response
 * other than 429, or a GraphQL error), the indexer URL is invalid, or the only source holds no such transaction.
 *
 * @remarks
 *   Its own tag, so a caller retries every {@link TransactionHistoryError} and none of these. The change stays on the
 *   wallet's history backlog until the wallet next starts.
 * @example
 *   ```ts
 *   Effect.retry(lookup, { schedule, while: (error) => error._tag === 'Wallet.TransactionHistory' });
 *   ```;
 */
export class TransactionLookupRefusedError extends Data.TaggedError('Wallet.TransactionLookupRefused')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * A finalized history entry that records no block, met where a block is needed.
 *
 * @remarks
 *   Only an entry restored from a history written before the lifecycle field existed looks like this: it is known to have
 *   been finalized, but the block it landed in was never recorded, and none is invented. It is its own error rather
 *   than a message on {@link TransactionHistoryError} so that a caller which can fetch the block by hash matches on the
 *   tag.
 * @example
 *   ```ts
 *   if (error._tag === 'Wallet.BlocklessFinalizedEntry') fetchBlockFor(error.hash);
 *   ```;
 */
export class BlocklessFinalizedEntryError extends Data.TaggedError('Wallet.BlocklessFinalizedEntry')<{
  readonly message: string;
  /** The transaction whose history entry records no block. */
  readonly hash: string;
}> {}

/**
 * A batch of dust ledger events was not in ascending id order: an event arrived at or below the one before it.
 *
 * @remarks
 *   Events at or below the applied cursor are re-deliveries and are dropped before the order is checked, so only the
 *   events above the cursor are compared. Order is all the wallet can check: dust events share one id sequence with
 *   zswap and contract events in the indexer, so gaps in the stream are normal and a skipped event is only ever caught
 *   by the ledger's own insertion check. The whole batch is refused, nothing is applied and the cursor stays, so the
 *   running variant retries from the same place.
 * @example
 *   ```ts
 *   if (error._tag === 'Wallet.OutOfOrderSyncUpdate') console.warn(`expected above ${error.expected}, got ${error.received}`);
 *   ```
 */
export class OutOfOrderSyncUpdateError extends Data.TaggedError('Wallet.OutOfOrderSyncUpdate')<{
  readonly message: string;
  /** The id the delivered event had to exceed: the one before it among the events above the applied cursor. */
  readonly expected: bigint;
  /** The event id the source delivered instead. */
  readonly received: bigint;
}> {}

/**
 * A snapshot whose position the projections sync recorded, restored into a wallet whose synchronization replays dust
 * events.
 *
 * @remarks
 *   A projections pass saves its position as the height of the block it last synced to, not as a dust event id, so a
 *   wallet that replays events cannot resume from it: it would subscribe from an id that names an unrelated event, and
 *   either wait for events that never arrive or skip the ones in between. Refused at restore, before anything runs. The
 *   wallet that wrote the snapshot, or any other that synchronizes by projections, restores it; otherwise start the
 *   wallet afresh.
 * @example
 *   ```ts
 *   if (error._tag === 'Wallet.SnapshotSyncMismatch') await startFromSeedInstead();
 *   ```;
 */
export class SnapshotSyncMismatchError extends Data.TaggedError('Wallet.SnapshotSyncMismatch')<{
  readonly message: string;
  /** The synchronization that saved the snapshot's position. */
  readonly syncKind: 'projections';
  /** The kind of position this wallet's synchronization resumes from. */
  readonly resumesFrom: 'events';
}> {}

export type WalletError =
  | SnapshotFormat.SnapshotRestoreError
  | SnapshotSyncMismatchError
  | OtherWalletError
  | SyncWalletError
  | TransactingError
  | InsufficientFundsError
  | TransactionHistoryError
  | OutOfOrderSyncUpdateError
  | InsufficientDustForFeeError
  | LedgerOps.LedgerError;
