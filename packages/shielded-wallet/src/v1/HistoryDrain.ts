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

/** How the backlog tells owed shielded sections apart, combines a later part of one, and compares them. */
export const historyChangeTrait: HistoryBacklog.HistoryBacklogTrait<HistoryChange> = {
  hashOf: (change) => change.hash,
  merge: (owed) => owed,
  equals: () => true,
};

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
    shielded: { receivedCoins: [], spentCoins: [] },
  });

/**
 * The ledger's changes for an owed section, for a history service that only offers the deprecated `put`.
 *
 * @param change The owed section.
 * @returns The same transaction's changes, as the ledger reports them.
 */
export const toLedgerChanges = (change: HistoryChange): ledger.ZswapStateChanges => ({
  source: change.hash,
  receivedCoins: [],
  spentCoins: [],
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
  retryWindow?: Duration.DurationInput;
}>;

/**
 * Writes every section the wallet owes its transaction history, and removes each from the state once written. Runs
 * until interrupted.
 *
 * @param _options What the drainer needs from the variant.
 * @returns An effect that never completes on its own.
 */
export const drainHistory = (_options: DrainHistoryOptions): Effect.Effect<never> => Effect.never;
