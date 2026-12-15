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
import { InMemoryTransactionHistoryStorage } from '@midnightntwrk/wallet-sdk-abstractions';
import { Effect, type Schema } from 'effect';
import { TransactionHistory } from '../v2/index.js';

type ShieldedEntry = TransactionHistory.ShieldedTransactionHistoryEntry;

/** A shielded history storage, as {@link shieldedStorage} makes one. */
export type ShieldedStorage = InMemoryTransactionHistoryStorage<
  ShieldedEntry,
  Schema.Schema.Encoded<typeof TransactionHistory.ShieldedTransactionHistoryEntrySchema>
>;

/** Keeps each shielded coin of one transaction once, however often a part of it is written. */
export const mergeShieldedEntries = (existing: ShieldedEntry, incoming: ShieldedEntry): ShieldedEntry => ({
  ...existing,
  ...incoming,
  shielded:
    existing.shielded !== undefined && incoming.shielded !== undefined
      ? TransactionHistory.mergeShieldedSections(existing.shielded, incoming.shielded)
      : (incoming.shielded ?? existing.shielded),
});

/**
 * A shielded history storage: an empty one, or one restored from what an earlier one serialized. The SDK's in-memory
 * storage with the section-union merge every docs snippet passes it.
 *
 * @remarks
 *   Both variants' built-in history services take it: the stored entry shape is ledger-free and shared by the twins.
 */
export const shieldedStorage = (serialized?: string): ShieldedStorage =>
  serialized === undefined
    ? new InMemoryTransactionHistoryStorage(
        TransactionHistory.ShieldedTransactionHistoryEntrySchema,
        mergeShieldedEntries,
      )
    : InMemoryTransactionHistoryStorage.restore(
        serialized,
        TransactionHistory.ShieldedTransactionHistoryEntrySchema,
        mergeShieldedEntries,
      );

/** The values each recorded transaction received, smallest first, one list per transaction. */
export const receivedPerTransaction = (storage: ShieldedStorage): Effect.Effect<readonly (readonly bigint[])[]> =>
  Effect.promise(() => storage.getAll()).pipe(
    Effect.map((entries) =>
      entries
        .map((entry) => (entry.shielded?.receivedCoins ?? []).map((coin) => coin.value))
        .toSorted((a, b) => Number((a[0] ?? 0n) - (b[0] ?? 0n))),
    ),
  );
