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
import type * as ledger from '@midnightntwrk/ledger-v8';
import { HistoryBacklog, HistoryDrainer } from '@midnightntwrk/wallet-sdk-capabilities';
import { Data, Duration, Effect, Predicate, Schema, type SubscriptionRef } from 'effect';
import { type CoreWallet } from './CoreWallet.js';
import { type TransactionDetails, type TransactionHistoryService } from './TransactionHistory.js';
import { type BlocklessFinalizedEntryError, type TransactionHistoryError } from './WalletError.js';
import {
  HistoryChangeSchema,
  type HistoryChange,
  mergeShieldedSections,
  type QualifiedShieldedCoinInfoSchema,
} from '../types/ShieldedWalletTypes.js';

type OwedCoin = Schema.Schema.Type<typeof QualifiedShieldedCoinInfoSchema>;

/**
 * How the backlog tells owed shielded sections apart, combines a later part of one, and compares them.
 *
 * @remarks
 *   A later part only adds coins, appended after the ones already owed, so comparing coin lists in order is enough to see
 *   whether a section gained one while it was being written.
 */
export const historyChangeTrait: HistoryBacklog.HistoryBacklogTrait<HistoryChange> = {
  hashOf: (change) => change.hash,
  merge: (owed, later) => ({ ...owed, shielded: mergeShieldedSections(owed.shielded, later.shielded) }),
  equals: Schema.equivalence(HistoryChangeSchema),
};

const toOwedCoin = ({ mt_index, ...coin }: ledger.QualifiedShieldedCoinInfo): OwedCoin => ({
  ...coin,
  mtIndex: mt_index,
});

const toLedgerCoin = ({ mtIndex, ...coin }: OwedCoin): ledger.QualifiedShieldedCoinInfo => ({
  ...coin,
  mt_index: mtIndex,
});

/**
 * The owed section for one transaction's changes, as the ledger reports them.
 *
 * @param protocolVersion The protocol version the changes were applied at.
 * @returns A function from the ledger's changes to the section the wallet owes.
 */
export const toHistoryChange =
  (protocolVersion: number) =>
  (changes: ledger.ZswapStateChanges): HistoryChange => ({
    hash: changes.source,
    protocolVersion,
    shielded: { receivedCoins: changes.receivedCoins.map(toOwedCoin), spentCoins: changes.spentCoins.map(toOwedCoin) },
  });

/**
 * The ledger's changes for an owed section, for a history service that only offers the deprecated `put`.
 *
 * @param change The owed section.
 * @returns The same transaction's changes, as the ledger reports them.
 */
export const toLedgerChanges = (change: HistoryChange): ledger.ZswapStateChanges => ({
  // ledger-v8 builds this class only inside the ledger, from a wallet's state: its constructor cannot be called from
  // JavaScript. A plain object with its three declared fields carries everything the class declares, but it is not an
  // instance of the class, so `instanceof` fails on it and it has none of the class's undeclared methods.
  source: change.hash,
  receivedCoins: change.shielded.receivedCoins.map(toLedgerCoin),
  spentCoins: change.shielded.spentCoins.map(toLedgerCoin),
});

/**
 * Whether a lookup failure says the transaction can never be looked up, rather than that it may be later.
 *
 * @remarks
 *   The indexer refusing the request, and a finalized entry that records no block, are refusals: asking again gets the
 *   same answer. A transaction the indexer has not indexed yet, and an indexer that is down, overloaded or unreachable,
 *   may answer later.
 * @param error The lookup's failure.
 * @returns `true` for a refusal.
 */
export const isRefusal = (error: TransactionHistoryError | BlocklessFinalizedEntryError): boolean =>
  error._tag === 'Wallet.BlocklessFinalizedEntry' || Predicate.isTagged(error.cause, 'ClientError');

/**
 * Sets what the wallet owes its history, leaving the field out when it owes nothing.
 *
 * @param wallet The wallet.
 * @param backlog What it owes, oldest first.
 * @returns The wallet owing exactly `backlog`.
 */
export const withHistoryBacklog = (
  wallet: CoreWallet,
  backlog: HistoryBacklog.HistoryBacklog<HistoryChange>,
): CoreWallet => {
  const { historyBacklog: _, ...rest } = wallet;
  return HistoryBacklog.size(backlog) === 0 ? rest : { ...rest, historyBacklog: backlog };
};

/**
 * What the wallet owes its history, oldest first.
 *
 * @param wallet The wallet.
 * @returns Every section it owes, oldest first; none when it owes nothing.
 */
export const historyOwedBy = (wallet: CoreWallet): readonly HistoryChange[] =>
  HistoryBacklog.entries(wallet.historyBacklog ?? HistoryBacklog.empty<HistoryChange>());

/**
 * Adds the sections of transactions the wallet has just applied to what it owes its history, merging a later part of a
 * transaction it already owes into that transaction's section.
 *
 * @param wallet The wallet that applied the transactions.
 * @param changes One section per transaction applied.
 * @returns The wallet owing those sections too.
 */
export const oweHistory = (wallet: CoreWallet, changes: readonly HistoryChange[]): CoreWallet =>
  changes.length === 0
    ? wallet
    : withHistoryBacklog(
        wallet,
        changes.reduce(
          (backlog, change) => HistoryBacklog.add(historyChangeTrait, backlog, change),
          wallet.historyBacklog ?? HistoryBacklog.empty<HistoryChange>(),
        ),
      );

const DEFAULT_RETRY_WINDOW = Duration.minutes(10);

/**
 * Where an attempt to write an owed section failed. Told apart because only the indexer can refuse a lookup: a write
 * the storage failed is always tried again, whatever its failure says.
 */
type AttemptFailure = Data.TaggedEnum<{
  LookUpFailed: { readonly error: TransactionHistoryError | BlocklessFinalizedEntryError };
  WriteFailed: { readonly error: TransactionHistoryError };
}>;

const AttemptFailure = Data.taggedEnum<AttemptFailure>();

/** What the drainer needs from the variant. */
export type DrainHistoryOptions = Readonly<{
  stateRef: SubscriptionRef.SubscriptionRef<CoreWallet>;
  transactionHistoryService: TransactionHistoryService;
  /** How long after an owed entry first fails it is retried quickly; 10 minutes when left out. */
  retryWindow?: Duration.DurationInput | undefined;
}>;

/**
 * Writes every section the wallet owes its transaction history, and removes each from the state once written. Runs
 * until interrupted.
 *
 * @remarks
 *   Writes through the service's `write`, or through the deprecated `put` when a service offers only that. Interrupting
 *   it cuts every lookup and waits for a write already handed to the storage; what is still owed stays in the state,
 *   for the next drainer to write.
 * @param options What the drainer needs from the variant.
 * @returns An effect that never completes on its own.
 */
export const drainHistory = (options: DrainHistoryOptions): Effect.Effect<never> => {
  const { stateRef, transactionHistoryService: service } = options;
  return HistoryDrainer.run<CoreWallet, HistoryChange, TransactionDetails, AttemptFailure>({
    trait: historyChangeTrait,
    state: stateRef,
    backlogOf: (wallet) => wallet.historyBacklog ?? HistoryBacklog.empty<HistoryChange>(),
    withBacklog: withHistoryBacklog,
    lookUp: (change) =>
      service
        .getTransactionDetails(change.hash)
        .pipe(Effect.mapError((error) => AttemptFailure.LookUpFailed({ error }))),
    write: (change, details) =>
      (service.write !== undefined
        ? service.write(change, details)
        : service.put(toLedgerChanges(change), details, change.protocolVersion)
      ).pipe(Effect.mapError((error) => AttemptFailure.WriteFailed({ error }))),
    isRefusal: AttemptFailure.$match({
      LookUpFailed: ({ error }) => isRefusal(error),
      WriteFailed: () => false,
    }),
    retryWindow: options.retryWindow ?? DEFAULT_RETRY_WINDOW,
  });
};
