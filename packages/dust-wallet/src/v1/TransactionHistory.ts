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
import { Duration, Array as EArray, Effect, Match, Schedule, type Schema } from 'effect';
import { TransactionHistoryDetail } from '@midnightntwrk/wallet-sdk-indexer-client';
import { HttpQueryClient } from '@midnightntwrk/wallet-sdk-indexer-client/effect';
import { BlocklessFinalizedEntryError, TransactionHistoryError, TransactionLookupRefusedError } from './WalletError.js';
import { type HistoryBacklogItem } from './CoreWallet.js';

import {
  type DustSectionSchema,
  type DustHistoryStorage,
  type DustTransactionHistoryEntry,
} from '../types/DustWalletTypes.js';

export {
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
   * How long one lookup keeps re-querying the indexer for a transaction's details before giving up, when the WS event
   * arrives ahead of HTTP ingestion or the indexer is briefly down. A lookup that gives up is logged and tried again
   * later; its change stays on the wallet's history backlog meanwhile, so it is looked up after a restart too. A lookup
   * that waiting cannot fix (an invalid indexer URL, a 4xx response other than 429, or a GraphQL error) is not retried
   * within the window or later in the same run; its change stays on the backlog until the wallet next starts. Default:
   * 2 minutes.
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
   * Writes the history entry of an applied change, once its details are known. Writing the same entry twice leaves the
   * history as one write does, so a change whose entry was written but not yet dropped from the backlog is safe to
   * write again.
   */
  put(item: HistoryBacklogItem, metadata: TransactionDetails): Effect.Effect<void, TransactionHistoryError>;
  getTransactionDetails(
    hash: TransactionHistoryStorage.TransactionHash,
  ): Effect.Effect<
    TransactionDetails,
    TransactionHistoryError | TransactionLookupRefusedError | BlocklessFinalizedEntryError
  >;
};

const convertQualifiedDustOutput = (utxo: ledger.QualifiedDustOutput) => ({
  initialValue: utxo.initialValue,
  nonce: utxo.nonce,
  seq: utxo.seq,
  backingNight: utxo.backingNight,
  mtIndex: utxo.mtIndex,
});

const sectionOf = (changes: ledger.DustStateChanges): DustSection => ({
  receivedUtxos: changes.receivedUtxos.map(convertQualifiedDustOutput),
  spentUtxos: changes.spentUtxos.map(convertQualifiedDustOutput),
});

/**
 * What the history entry of an applied change needs beyond the details the indexer gives.
 *
 * @example
 *   ```ts
 *   const [applied, { changes, protocolVersion }] = syncCapability.applyUpdate(wallet, update, activationRange);
 *   const items = changes.map((change) => backlogItemOf(change, protocolVersion));
 *   ```;
 *
 * @param changes The change the wallet applied; its `source` is the transaction hash.
 * @param protocolVersion The protocol version the change was applied under.
 * @returns The change's history backlog item.
 */
export const backlogItemOf = (changes: ledger.DustStateChanges, protocolVersion: number): HistoryBacklogItem => ({
  hash: changes.source,
  protocolVersion,
  section: sectionOf(changes),
});

const blockOf = (metadata: TransactionDetails): TransactionHistoryStorage.FinalizedBlock => ({
  hash: metadata.block.hash,
  height: metadata.block.height,
  timestamp: new Date(metadata.block.timestamp),
});

const convertUpdateToFinalizedInput = (item: HistoryBacklogItem, metadata: TransactionDetails): DustFinalizedInput => ({
  hash: item.hash,
  protocolVersion: item.protocolVersion,
  status: metadata.status,
  identifiers: metadata.identifiers,
  fees: metadata.fees,
  finalizedBlock: blockOf(metadata),
  dust: item.section,
});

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
  const retryWindow = config.transactionDetailsRetryWindow ?? Duration.minutes(2);

  return {
    put: (item: HistoryBacklogItem, metadata: TransactionDetails): Effect.Effect<void, TransactionHistoryError> =>
      gotFinalizedDust(txHistoryStorage, convertUpdateToFinalizedInput(item, metadata)),

    getTransactionDetails: (
      hash: TransactionHistoryStorage.TransactionHash,
    ): Effect.Effect<TransactionDetails, TransactionHistoryError | TransactionLookupRefusedError> =>
      Effect.gen(function* () {
        const statusQuery = yield* TransactionHistoryDetail;
        const result = yield* statusQuery({ transactionHash: hash });
        // The WS ledger-events stream can deliver a relevant event before the indexer's HTTP `transactions(...)`
        // endpoint has ingested the same hash — a normal race on any deployed network. In that window the array
        // is empty; fail with a *typed* error so the retry schedule below engages and re-queries once the indexer
        // catches up (rather than dereferencing `undefined` and dying with an unretriable defect).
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
        // Retry for a bounded window (default 2 min) while the indexer catches up. The exponential delay is capped
        // at 10s (`either` takes the earlier of the two schedules) so probes keep landing every ≤10s late in the
        // window — uncapped doubling would leave minute-long gaps and overshoot the window. Jitter the delays so a
        // batch of concurrent lookups that all hit the indexer-lag race don't retry in lockstep against an
        // already-behind indexer. Two failures are transient: the typed "not yet indexed" one, and a `ServerError`
        // (indexer down, unreachable, 5xx or rate-limiting with 429), which clears once the indexer is back. Beyond the
        // window they surface as a `TransactionHistoryError`, which the caller tries again later. The others cannot
        // succeed by waiting: an invalid indexer URL, and a `ClientError` (any other 4xx, or a GraphQL error). They
        // fail fast, as a `TransactionLookupRefusedError` that no caller retries, instead of holding a lookup permit for
        // the whole window. Errors are told apart by tag, so a second copy of the networking module cannot turn a
        // transient one into a permanent one.
        Effect.retry({
          schedule: Schedule.exponential(Duration.seconds(1)).pipe(
            Schedule.either(Schedule.spaced(Duration.seconds(10))),
            Schedule.jittered,
            Schedule.upTo(retryWindow),
          ),
          while: (error) => error._tag === 'Wallet.TransactionHistory' || error._tag === 'ServerError',
        }),
        Effect.mapError(
          Match.valueTags({
            'Wallet.TransactionHistory': (error) => error,
            ServerError: (error) =>
              new TransactionHistoryError({
                message: `Failed to fetch transaction metadata for ${hash}`,
                cause: error,
              }),
            ClientError: (error) =>
              new TransactionLookupRefusedError({
                message: `The transaction metadata query for ${hash} failed and will not be retried`,
                cause: error,
              }),
            InvalidProtocolSchemeError: (error) =>
              new TransactionLookupRefusedError({
                message: `The indexer URL is invalid, so the transaction metadata query for ${hash} failed and will not be retried`,
                cause: error,
              }),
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

  return {
    put: (item: HistoryBacklogItem, metadata: TransactionDetails): Effect.Effect<void, TransactionHistoryError> => {
      const input = convertUpdateToFinalizedInput(item, metadata);
      return gotFinalizedDust(txHistoryStorage, { ...input, timestamp: input.finalizedBlock.timestamp });
    },

    getTransactionDetails: (
      hash: TransactionHistoryStorage.TransactionHash,
    ): Effect.Effect<
      TransactionDetails,
      TransactionHistoryError | TransactionLookupRefusedError | BlocklessFinalizedEntryError
    > =>
      Effect.tryPromise({
        try: () => txHistoryStorage.get(hash),
        catch: (e) =>
          new TransactionHistoryError({ message: `Failed to get transaction details for ${hash}`, cause: e }),
      }).pipe(
        // Two distinct failures, reported distinctly. Storage may never have heard of the transaction; or it holds a
        // finalized entry restored from a history written before the lifecycle field existed, which records no block.
        // This service backs the simulator, where storage is the only source, so neither case can be repaired here.
        Effect.flatMap(
          (entry): Effect.Effect<TransactionDetails, TransactionLookupRefusedError | BlocklessFinalizedEntryError> =>
            !isFinalized(entry)
              ? Effect.fail(
                  new TransactionLookupRefusedError({ message: `No transaction found in storage for hash: ${hash}` }),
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
