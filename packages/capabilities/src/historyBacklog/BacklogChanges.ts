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
//
// What the drainer reads of a backlog beyond its public API: one owed entry by hash, and the entries that changed since
// it last looked. Not exported from the package.
import { Array as EArray, HashMap, Option, Order, RedBlackTree, pipe } from 'effect';
import { type HistoryBacklog, entries } from './HistoryBacklog.js';

/** How far a reader has read a backlog's changes: up to, not including, change number `next` of `lineage`. */
export type Mark = Readonly<{ lineage: symbol; next: number }>;

/** What changed in a backlog since a mark. */
export type Changes<TEntry> = Readonly<{
  /** The entries added or changed, or every owed entry when `whole`: oldest first, in the order first owed. */
  entries: readonly TEntry[];
  /** Whether the mark was of another backlog, or none, so that `entries` is the whole backlog. */
  whole: boolean;
}>;

/**
 * The entry owed for a transaction.
 *
 * @param backlog The backlog.
 * @param hash The transaction's hash.
 * @returns The entry owed for it, if any.
 */
export const get = <TEntry>(backlog: HistoryBacklog<TEntry>, hash: string): Option.Option<TEntry> =>
  Option.map(HashMap.get(backlog.slots, hash), (slot) => slot.entry);

/**
 * Where a reader that has just read the backlog has read up to.
 *
 * @param backlog The backlog read.
 * @returns The mark after its last change.
 */
export const markOf = <TEntry>(backlog: HistoryBacklog<TEntry>): Mark => ({
  lineage: backlog.lineage,
  next: backlog.next,
});

// Oldest first: by when each entry's transaction was first owed.
const byFirstOwed = Order.mapInput(Order.number, (slot: Readonly<{ owedAt: number }>) => slot.owedAt);

/**
 * The entries added or changed since a mark, oldest first. When the mark is of this backlog, only those, read from its
 * changes without walking the others, and none at once when nothing changed: the backlog must then be the one marked,
 * changed since only through the backlog's own functions. Every owed entry when the mark is of a backlog started
 * afresh, or there is none.
 *
 * @param backlog The backlog.
 * @param mark How far the reader had read, if it has read any backlog.
 * @returns What changed since the mark.
 */
export const changedSince = <TEntry>(backlog: HistoryBacklog<TEntry>, mark: Option.Option<Mark>): Changes<TEntry> =>
  Option.match(
    Option.filter(mark, (read) => read.lineage === backlog.lineage),
    {
      onNone: () => ({ entries: entries(backlog), whole: true }),
      onSome: (read) => ({
        entries:
          read.next === backlog.next
            ? []
            : pipe(
                Array.from(RedBlackTree.greaterThanEqual(backlog.byChange, read.next), ([, hash]) => hash),
                EArray.filterMap((hash) => HashMap.get(backlog.slots, hash)),
                EArray.sort(byFirstOwed),
                EArray.map((slot) => slot.entry),
              ),
        whole: false,
      }),
    },
  );
