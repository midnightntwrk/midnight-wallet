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
import { Data, Duration, Array as EArray, Effect, Predicate, Schema, type SubscriptionRef } from 'effect';
import { type CoreWallet } from './CoreWallet.js';
import { type HistoryChange, type TransactionDetails, type TransactionHistoryService } from './TransactionHistory.js';
import { type BlocklessFinalizedEntryError, type TransactionHistoryError } from './WalletError.js';
import { type OwedHistoryChange, OwedHistoryChangeSchema, PendingDustSchema } from '../SnapshotFormat.js';

type OwedUtxo = Schema.Schema.Type<typeof PendingDustSchema.fields.coin>;

const owedUtxoEquals = Schema.equivalence(PendingDustSchema.fields.coin);

/**
 * How the backlog tells owed dust apart, combines a later part of one transaction's, and compares them.
 *
 * @remarks
 *   UTxOs are compared by value, so a UTxO a later part reports again is kept once however it was built. A later part
 *   only adds UTxOs, appended after the ones already owed, so comparing the lists in order is enough to see whether
 *   what is owed gained one while it was being written.
 */
export const historyChangeTrait: HistoryBacklog.HistoryBacklogTrait<OwedHistoryChange> = {
  hashOf: (change) => change.hash,
  merge: (owed, later) => ({
    ...owed,
    dust: {
      receivedUtxos: EArray.unionWith(owed.dust.receivedUtxos, later.dust.receivedUtxos, owedUtxoEquals),
      spentUtxos: EArray.unionWith(owed.dust.spentUtxos, later.dust.spentUtxos, owedUtxoEquals),
    },
  }),
  equals: Schema.equivalence(OwedHistoryChangeSchema),
};

const toOwedUtxo = ({
  initialValue,
  owner,
  nonce,
  seq,
  ctime,
  backingNight,
  mtIndex,
}: ledger.QualifiedDustOutput): OwedUtxo => ({ initialValue, owner, nonce, seq, ctime, backingNight, mtIndex });

/**
 * The dust the wallet owes for one transaction's changes, as the ledger reports them.
 *
 * @remarks
 *   Each UTxO is kept whole, owner and creation time included, which the stored section leaves out: a history service
 *   that only offers the deprecated `put` is handed the ledger's changes, rebuilt from what is owed.
 * @param protocolVersion The protocol version the changes were applied at.
 * @returns A function from the ledger's changes to what the wallet owes.
 */
export const toOwedChange =
  (protocolVersion: number) =>
  (changes: ledger.DustStateChanges): OwedHistoryChange => ({
    hash: changes.source,
    protocolVersion,
    dust: { receivedUtxos: changes.receivedUtxos.map(toOwedUtxo), spentUtxos: changes.spentUtxos.map(toOwedUtxo) },
  });

const toStoredUtxo = ({ initialValue, nonce, seq, backingNight, mtIndex }: OwedUtxo) => ({
  initialValue,
  nonce,
  seq,
  backingNight,
  mtIndex,
});

/**
 * The section a history service's `write` records for owed dust.
 *
 * @param owed The owed dust.
 * @returns The section, as the history storage keeps it.
 */
export const toHistoryChange = (owed: OwedHistoryChange): HistoryChange => ({
  hash: owed.hash,
  protocolVersion: owed.protocolVersion,
  dust: {
    receivedUtxos: owed.dust.receivedUtxos.map(toStoredUtxo),
    spentUtxos: owed.dust.spentUtxos.map(toStoredUtxo),
  },
});

/**
 * The ledger's changes for owed dust, for a history service that only offers the deprecated `put`.
 *
 * @remarks
 *   A plain object with the class's declared fields, because ledger-v8 offers no way to build an instance outside the
 *   ledger.
 * @param owed The owed dust.
 * @returns The same transaction's changes, as the ledger reports them.
 */
export const toLedgerChanges = (owed: OwedHistoryChange): ledger.DustStateChanges => ({
  source: owed.hash,
  receivedUtxos: [...owed.dust.receivedUtxos],
  spentUtxos: [...owed.dust.spentUtxos],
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
  backlog: HistoryBacklog.HistoryBacklog<OwedHistoryChange>,
): CoreWallet => {
  const { historyBacklog: _, ...rest } = wallet;
  return HistoryBacklog.size(backlog) === 0 ? rest : { ...rest, historyBacklog: backlog };
};

/**
 * What the wallet owes its history, oldest first.
 *
 * @param wallet The wallet.
 * @returns Every change it owes, oldest first; none when it owes nothing.
 */
export const historyOwedBy = (wallet: CoreWallet): readonly OwedHistoryChange[] =>
  HistoryBacklog.entries(wallet.historyBacklog ?? HistoryBacklog.empty<OwedHistoryChange>());

/**
 * Adds the dust of transactions the wallet has just applied to what it owes its history, merging a later part of a
 * transaction it already owes into what it owes for that transaction.
 *
 * @param wallet The wallet that applied the transactions.
 * @param changes What it owes for each transaction applied.
 * @returns The wallet owing those too.
 */
export const oweHistory = (wallet: CoreWallet, changes: readonly OwedHistoryChange[]): CoreWallet =>
  changes.length === 0
    ? wallet
    : withHistoryBacklog(
        wallet,
        changes.reduce(
          (backlog, change) => HistoryBacklog.add(historyChangeTrait, backlog, change),
          wallet.historyBacklog ?? HistoryBacklog.empty<OwedHistoryChange>(),
        ),
      );

const DEFAULT_RETRY_WINDOW = Duration.minutes(10);

/**
 * Where an attempt to write owed dust failed. Told apart because only the indexer can refuse a lookup: a write the
 * storage failed is always tried again, whatever its failure says.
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
 * Writes all the dust the wallet owes its transaction history, and removes each entry from the state once written. Runs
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
  return HistoryDrainer.run<CoreWallet, OwedHistoryChange, TransactionDetails, AttemptFailure>({
    trait: historyChangeTrait,
    state: stateRef,
    backlogOf: (wallet) => wallet.historyBacklog ?? HistoryBacklog.empty<OwedHistoryChange>(),
    withBacklog: withHistoryBacklog,
    lookUp: (owed) =>
      service.getTransactionDetails(owed.hash).pipe(Effect.mapError((error) => AttemptFailure.LookUpFailed({ error }))),
    write: (owed, details) =>
      (service.write !== undefined
        ? service.write(toHistoryChange(owed), details)
        : service.put(toLedgerChanges(owed), details, owed.protocolVersion)
      ).pipe(Effect.mapError((error) => AttemptFailure.WriteFailed({ error }))),
    isRefusal: AttemptFailure.$match({
      LookUpFailed: ({ error }) => isRefusal(error),
      WriteFailed: () => false,
    }),
    retryWindow: options.retryWindow ?? DEFAULT_RETRY_WINDOW,
  });
};
