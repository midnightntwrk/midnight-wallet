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
import { HistoryBacklog, HistoryDrainer } from '@midnightntwrk/wallet-sdk-capabilities';
import { type Equal, type Expect } from '@midnightntwrk/wallet-sdk-utilities/types';
import { Array as EArray, Duration, Effect, Schema, type SubscriptionRef } from 'effect';
import { type CoreWallet } from './CoreWallet.js';
import { type UnshieldedUpdate } from './SyncSchema.js';
import { type TransactionHistoryService } from './TransactionHistory.js';
import { OwedHistoryUpdateSchema, type OwedHistoryUpdate } from '../SnapshotFormat.js';

/** Fails compilation if what the wallet owes stops being the very update sync delivers, which `put` is handed. */
type _OwedIsTheSyncUpdate = Expect<Equal<OwedHistoryUpdate, UnshieldedUpdate>>;

const sameUtxo = Schema.equivalence(OwedHistoryUpdateSchema.fields.createdUtxos.value);

/**
 * How the backlog tells owed transactions apart, combines two records of one, and compares them.
 *
 * @remarks
 *   An unshielded transaction reaches the wallet in one update, so a second record of one owed is not expected. Should
 *   one come, nothing either record holds is dropped: each UTxO created or spent is kept once, and the rest is what was
 *   owed first.
 */
export const historyUpdateTrait: HistoryBacklog.HistoryBacklogTrait<OwedHistoryUpdate> = {
  hashOf: (update) => update.transaction.hash,
  merge: (owed, later) => ({
    ...owed,
    createdUtxos: EArray.unionWith(owed.createdUtxos, later.createdUtxos, sameUtxo),
    spentUtxos: EArray.unionWith(owed.spentUtxos, later.spentUtxos, sameUtxo),
  }),
  equals: Schema.equivalence(OwedHistoryUpdateSchema),
};

/**
 * Sets what the wallet owes its history, leaving the field out when it owes nothing.
 *
 * @param wallet The wallet.
 * @param backlog What it owes, oldest first.
 * @returns The wallet owing exactly `backlog`.
 */
export const withHistoryBacklog = (
  wallet: CoreWallet,
  backlog: HistoryBacklog.HistoryBacklog<OwedHistoryUpdate>,
): CoreWallet => {
  const { historyBacklog: _, ...rest } = wallet;
  return HistoryBacklog.size(backlog) === 0 ? rest : { ...rest, historyBacklog: backlog };
};

/**
 * What the wallet owes its history, oldest first.
 *
 * @param wallet The wallet.
 * @returns Every update it owes, oldest first; none when it owes nothing.
 */
export const historyOwedBy = (wallet: CoreWallet): readonly OwedHistoryUpdate[] =>
  HistoryBacklog.entries(wallet.historyBacklog ?? HistoryBacklog.empty<OwedHistoryUpdate>());

/**
 * Adds a transaction the wallet has just applied to what it owes its history.
 *
 * @param wallet The wallet that applied the transaction.
 * @param update The transaction, as sync delivered it.
 * @returns The wallet owing the transaction too.
 */
export const oweHistory = (wallet: CoreWallet, update: UnshieldedUpdate): CoreWallet =>
  withHistoryBacklog(
    wallet,
    HistoryBacklog.add(historyUpdateTrait, wallet.historyBacklog ?? HistoryBacklog.empty<OwedHistoryUpdate>(), update),
  );

/**
 * How long after an owed transaction's put first fails it is retried quickly, waiting from 1 s doubling to 30 s, before
 * it is retried once a minute. Jitter shortens each wait by up to a fifth, never lengthens it. Fixed: the unshielded
 * wallet looks nothing up, so no lookup window applies to it.
 */
const RETRY_WINDOW = Duration.minutes(10);

/** What the drainer needs from the variant. */
export type DrainHistoryOptions = Readonly<{
  stateRef: SubscriptionRef.SubscriptionRef<CoreWallet>;
  transactionHistoryService: TransactionHistoryService;
}>;

/**
 * Puts every transaction the wallet owes its history, and removes each from the state once its put lands. Runs until
 * interrupted.
 *
 * @remarks
 *   Nothing is looked up: the update carries its block. A failed put is always tried again, whatever its failure says,
 *   because only a lookup can be refused. Interrupting the drainer cuts every wait for a retry and waits for a put
 *   already handed to the storage; what is still owed stays in the state, for the next drainer to put.
 * @param options What the drainer needs from the variant.
 * @returns An effect that never completes on its own.
 */
export const drainHistory = (options: DrainHistoryOptions): Effect.Effect<never> =>
  HistoryDrainer.run({
    trait: historyUpdateTrait,
    state: options.stateRef,
    backlogOf: (wallet: CoreWallet) => wallet.historyBacklog ?? HistoryBacklog.empty<OwedHistoryUpdate>(),
    withBacklog: withHistoryBacklog,
    lookUp: () => Effect.void,
    write: (update) => options.transactionHistoryService.put(update),
    isRefusal: () => false,
    retryWindow: RETRY_WINDOW,
  });
