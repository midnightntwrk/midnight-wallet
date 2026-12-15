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
import {
  type DustTransactionHistoryEntry,
  DustTransactionHistoryEntrySchema,
  mergeDustSections,
} from '../types/DustWalletTypes.js';

/** A dust history storage, as {@link dustStorage} makes one. */
export type DustStorage = InMemoryTransactionHistoryStorage<
  DustTransactionHistoryEntry,
  Schema.Schema.Encoded<typeof DustTransactionHistoryEntrySchema>
>;

/** Keeps each dust UTxO of one transaction once, however often a part of it is written. */
export const mergeDustEntries = (
  existing: DustTransactionHistoryEntry,
  incoming: DustTransactionHistoryEntry,
): DustTransactionHistoryEntry => ({
  ...existing,
  ...incoming,
  dust:
    existing.dust !== undefined && incoming.dust !== undefined
      ? mergeDustSections(existing.dust, incoming.dust)
      : (incoming.dust ?? existing.dust),
});

/**
 * A dust history storage: an empty one, or one restored from what an earlier one serialized. The SDK's in-memory
 * storage with the section-union merge every docs snippet passes it.
 *
 * @remarks
 *   Both variants' built-in history services take it: the stored entry shape is ledger-free and shared by the twins.
 */
export const dustStorage = (serialized?: string): DustStorage =>
  serialized === undefined
    ? new InMemoryTransactionHistoryStorage(DustTransactionHistoryEntrySchema, mergeDustEntries)
    : InMemoryTransactionHistoryStorage.restore(serialized, DustTransactionHistoryEntrySchema, mergeDustEntries);

/** Each recorded transaction's hash, with how many dust UTxOs it received, ordered by hash. */
export const receivedPerTransaction = (storage: DustStorage): Effect.Effect<readonly (readonly [string, number])[]> =>
  Effect.promise(() => storage.getAll()).pipe(
    Effect.map((entries) =>
      entries
        .map((entry) => [entry.hash, entry.dust?.receivedUtxos.length ?? 0] as const)
        .toSorted(([a], [b]) => a.localeCompare(b)),
    ),
  );
