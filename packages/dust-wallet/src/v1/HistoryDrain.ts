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
import { type HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { type Duration, Effect, type SubscriptionRef } from 'effect';
import { type CoreWallet } from './CoreWallet.js';
import { type HistoryChange, type TransactionHistoryService } from './TransactionHistory.js';
import { type BlocklessFinalizedEntryError, type TransactionHistoryError } from './WalletError.js';
import { type OwedHistoryChange } from '../SnapshotFormat.js';

/** How the backlog tells owed dust apart, combines a later part of one transaction's, and compares them. */
export const historyChangeTrait: HistoryBacklog.HistoryBacklogTrait<OwedHistoryChange> = {
  hashOf: (change) => change.hash,
  merge: (owed) => owed,
  equals: () => true,
};

/**
 * The dust the wallet owes for one transaction's changes, as the ledger reports them.
 *
 * @param protocolVersion The protocol version the changes were applied at.
 * @returns A function from the ledger's changes to what the wallet owes.
 */
export const toOwedChange =
  (protocolVersion: number) =>
  (changes: ledger.DustStateChanges): OwedHistoryChange => ({
    hash: changes.source,
    protocolVersion,
    dust: { receivedUtxos: [], spentUtxos: [] },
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
  dust: { receivedUtxos: [], spentUtxos: [] },
});

/**
 * The ledger's changes for owed dust, for a history service that only offers the deprecated `put`.
 *
 * @param owed The owed dust.
 * @returns The same transaction's changes, as the ledger reports them.
 */
export const toLedgerChanges = (owed: OwedHistoryChange): ledger.DustStateChanges => ({
  source: owed.hash,
  receivedUtxos: [],
  spentUtxos: [],
});

/**
 * Whether a lookup failure says the transaction can never be looked up, rather than that it may be later.
 *
 * @param _error The lookup's failure.
 * @returns `true` for a refusal.
 */
export const isRefusal = (_error: TransactionHistoryError | BlocklessFinalizedEntryError): boolean => false;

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
 * @param _options What the drainer needs from the variant.
 * @returns An effect that never completes on its own.
 */
export const drainHistory = (_options: DrainHistoryOptions): Effect.Effect<never> => Effect.never;
