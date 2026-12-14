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
import { type TransactionHistoryStorage } from '@midnightntwrk/wallet-sdk-abstractions';
import type * as ledger from '@midnightntwrk/ledger-v8';
import { type Duration, Array as EArray, Effect, type Schema } from 'effect';
import { TransactionHistoryDetail } from '@midnightntwrk/wallet-sdk-indexer-client';
import { HttpQueryClient } from '@midnightntwrk/wallet-sdk-indexer-client/effect';
import { toHistoryChange, toOwedChange } from './HistoryDrain.js';
import { BlocklessFinalizedEntryError, TransactionHistoryError } from './WalletError.js';

import {
  type DustSectionSchema,
  type DustHistoryStorage,
  type DustTransactionHistoryEntry,
  type HistoryChange,
} from '../types/DustWalletTypes.js';

export {
  HistoryChangeSchema,
  type HistoryChange,
  DustSectionSchema,
  DustTransactionHistoryEntrySchema,
  DustUtxoInfoSchema,
  mergeDustSections,
  type DustHistoryStorage,
  type DustTransactionHistoryEntry,
} from '../types/DustWalletTypes.js';

type DustSection = Schema.Schema.Type<typeof DustSectionSchema>;

/**
 * Writer input for dust's `gotFinalized`. The stored shape leaves most fields optional, but at write time we know
 * everything: `protocolVersion`, `status`, `fees`, and the `dust` section are required. (Dust is the canonical source
 * for `fees` since fees are paid in dust.)
 */
type DustFinalizedInput = TransactionHistoryStorage.FinalizedEntryInput<DustTransactionHistoryEntry> & {
  readonly protocolVersion: number;
  readonly status: TransactionHistoryStorage.TransactionHistoryStatus;
  readonly fees: bigint | null;
  readonly dust: DustSection;
};

export type DefaultTransactionHistoryConfiguration = {
  txHistoryStorage: DustHistoryStorage;
  indexerClientConnection: { indexerHttpUrl: string };
  /**
   * How long after a transaction's details first fail to arrive the wallet keeps asking the indexer for them often
   * (about a second after the first failure, doubling to at most 30 s apart), before asking about once a minute. A
   * lookup the indexer refuses, with a 4xx response other than 429 or a GraphQL error, is not asked again until more of
   * the transaction arrives, the wallet starts again, or it hands over to the V2 variant. The wallet never gives up:
   * dust it has not written stays owed, in the state and in every snapshot, until it is written. Default: 10 minutes.
   */
  transactionDetailsRetryWindow?: Duration.DurationInput;
};

const isFinalized = (
  entry: TransactionHistoryStorage.TransactionHistoryEntryCommon | undefined,
): entry is TransactionHistoryStorage.FinalizedTransactionHistoryCommon =>
  entry !== undefined && entry.lifecycle.status === 'finalized';

export type TransactionDetails = {
  hash: string;
  block: {
    hash: string;
    height: number;
    timestamp: number;
  };
  status: 'SUCCESS' | 'FAILURE' | 'PARTIAL_SUCCESS';
  identifiers: readonly string[];
  fees: bigint | null;
};

export type TransactionHistoryService = {
  /**
   * Records one transaction's dust section in the history storage.
   *
   * @param change The section, with the transaction it belongs to and the protocol version it was applied at.
   * @param metadata What the indexer knows of the transaction.
   * @returns An effect that succeeds once the storage has recorded the section.
   */
  write?(change: HistoryChange, metadata: TransactionDetails): Effect.Effect<void, TransactionHistoryError>;
  /**
   * Records one transaction's dust section, given as the ledger's changes.
   *
   * @remarks
   *   `changes` may be a plain object with the class's declared fields rather than an instance of it, because ledger-v8
   *   offers no way to build one outside the ledger: read only `source`, `receivedUtxos` and `spentUtxos`.
   * @deprecated Implement {@link TransactionHistoryService.write}; the wallet calls `put` only on a service that does
   *   not. `put` will be removed in the next major version.
   * @param changes The transaction's changes, as the ledger reports them.
   * @param metadata What the indexer knows of the transaction.
   * @param protocolVersion The protocol version the changes were applied at.
   * @returns An effect that succeeds once the storage has recorded the section.
   */
  put(
    changes: ledger.DustStateChanges,
    metadata: TransactionDetails,
    protocolVersion: number,
  ): Effect.Effect<void, TransactionHistoryError>;
  /**
   * Looks up what the indexer knows of a transaction, once: the wallet retries a failed lookup itself.
   *
   * @param hash The transaction's hash.
   * @returns The transaction's details, or why they could not be had.
   */
  getTransactionDetails(
    hash: TransactionHistoryStorage.TransactionHash,
  ): Effect.Effect<TransactionDetails, TransactionHistoryError | BlocklessFinalizedEntryError>;
};

const finalizedInputOf = (change: HistoryChange, metadata: TransactionDetails): DustFinalizedInput => ({
  hash: change.hash,
  protocolVersion: change.protocolVersion,
  status: metadata.status,
  identifiers: metadata.identifiers,
  fees: metadata.fees,
  finalizedBlock: {
    hash: metadata.block.hash,
    height: metadata.block.height,
    timestamp: new Date(metadata.block.timestamp),
  },
  dust: change.dust,
});

/** The section `write` records for the ledger's changes, applied at `protocolVersion`. */
const sectionOf = (changes: ledger.DustStateChanges, protocolVersion: number): HistoryChange =>
  toHistoryChange(toOwedChange(protocolVersion)(changes));

const gotFinalizedDust = (
  txHistoryStorage: DustHistoryStorage,
  input: DustFinalizedInput,
): Effect.Effect<void, TransactionHistoryError> =>
  Effect.tryPromise({
    try: () => txHistoryStorage.gotFinalized(input),
    catch: (e) =>
      new TransactionHistoryError({ message: `Failed to record finalized history entry for ${input.hash}`, cause: e }),
  });

export const makeDefaultTransactionHistoryService = (
  config: DefaultTransactionHistoryConfiguration,
  _getContext: () => unknown,
): TransactionHistoryService => {
  const txHistoryStorage = config.txHistoryStorage;
  const queryClientLayer = HttpQueryClient.layer({ url: config.indexerClientConnection.indexerHttpUrl });
  const write = (change: HistoryChange, metadata: TransactionDetails): Effect.Effect<void, TransactionHistoryError> =>
    gotFinalizedDust(txHistoryStorage, finalizedInputOf(change, metadata));

  return {
    write,
    put: (
      changes: ledger.DustStateChanges,
      metadata: TransactionDetails,
      protocolVersion: number,
    ): Effect.Effect<void, TransactionHistoryError> => write(sectionOf(changes, protocolVersion), metadata),

    getTransactionDetails: (
      hash: TransactionHistoryStorage.TransactionHash,
    ): Effect.Effect<TransactionDetails, TransactionHistoryError> =>
      Effect.gen(function* () {
        const statusQuery = yield* TransactionHistoryDetail;
        const result = yield* statusQuery({ transactionHash: hash });
        // The WS ledger-events stream can deliver a relevant event before the indexer's HTTP `transactions(...)`
        // endpoint has ingested the same hash — a normal race on any deployed network. In that window the array
        // is empty; fail with a *typed* error, which the wallet counts as temporary and retries, rather than
        // dereferencing `undefined` and dying.
        const tx = yield* EArray.head(result.transactions).pipe(
          Effect.orElseFail(
            () => new TransactionHistoryError({ message: `Indexer has not yet indexed transaction ${hash}` }),
          ),
        );
        const rawStatus = tx.__typename === 'RegularTransaction' ? tx.transactionResult.status : undefined;
        const status: TransactionDetails['status'] =
          rawStatus === 'FAILURE' || rawStatus === 'PARTIAL_SUCCESS' ? rawStatus : 'SUCCESS';
        const identifiers = tx.__typename === 'RegularTransaction' ? tx.identifiers : [];
        const fees: bigint | null = tx.__typename === 'RegularTransaction' ? BigInt(tx.fees.paidFees) : null;

        return {
          hash: tx.hash,
          block: {
            hash: tx.block.hash,
            height: tx.block.height,
            timestamp: tx.block.timestamp,
          },
          status,
          identifiers,
          fees,
        };
      }).pipe(
        Effect.provide(queryClientLayer),
        Effect.scoped,
        // Let our own "not yet indexed" error through untouched; only wrap the indexer query's ClientError/ServerError.
        Effect.mapError((error) =>
          error instanceof TransactionHistoryError
            ? error
            : new TransactionHistoryError({
                message: `Failed to fetch transaction metadata for ${hash}`,
                cause: error,
              }),
        ),
      ),
  };
};

export const makeSimulatorTransactionHistoryService = (
  config: DefaultTransactionHistoryConfiguration,
  _getContext: () => unknown,
): TransactionHistoryService => {
  const txHistoryStorage = config.txHistoryStorage;
  const write = (change: HistoryChange, metadata: TransactionDetails): Effect.Effect<void, TransactionHistoryError> => {
    const input = finalizedInputOf(change, metadata);
    return gotFinalizedDust(txHistoryStorage, { ...input, timestamp: input.finalizedBlock.timestamp });
  };

  return {
    write,
    put: (
      changes: ledger.DustStateChanges,
      metadata: TransactionDetails,
      protocolVersion: number,
    ): Effect.Effect<void, TransactionHistoryError> => write(sectionOf(changes, protocolVersion), metadata),

    getTransactionDetails: (
      hash: TransactionHistoryStorage.TransactionHash,
    ): Effect.Effect<TransactionDetails, TransactionHistoryError | BlocklessFinalizedEntryError> =>
      Effect.tryPromise({
        try: () => txHistoryStorage.get(hash),
        catch: (e) =>
          new TransactionHistoryError({ message: `Failed to get transaction details for ${hash}`, cause: e }),
      }).pipe(
        // Two distinct failures, reported distinctly. Storage may never have heard of the transaction; or it holds a
        // finalized entry restored from a history written before the lifecycle field existed, which records no block.
        // This service backs the simulator, where storage is the only source, so neither case can be repaired here.
        Effect.flatMap(
          (entry): Effect.Effect<TransactionDetails, TransactionHistoryError | BlocklessFinalizedEntryError> =>
            !isFinalized(entry)
              ? Effect.fail(
                  new TransactionHistoryError({ message: `No transaction found in storage for hash: ${hash}` }),
                )
              : entry.lifecycle.finalizedBlock === undefined
                ? Effect.fail(
                    new BlocklessFinalizedEntryError({
                      message: `Transaction ${hash} is finalized but its history entry records no block (restored from a pre-lifecycle history)`,
                      hash,
                    }),
                  )
                : Effect.succeed({
                    hash: entry.hash,
                    block: {
                      hash: entry.lifecycle.finalizedBlock.hash,
                      height: entry.lifecycle.finalizedBlock.height,
                      timestamp: entry.lifecycle.finalizedBlock.timestamp.getTime(),
                    },
                    status: entry.status ?? 'SUCCESS',
                    identifiers: entry.identifiers,
                    fees: entry.fees ?? null,
                  }),
        ),
      ),
  };
};
