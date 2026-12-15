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
import { Array as EArray, Option, pipe } from 'effect';

/**
 * How a wallet's owed history entries are told apart, combined and compared. Each wallet supplies its own, since only
 * the wallet knows what its entries hold.
 *
 * @remarks
 *   The backlog compares an entry handed to a writer with the one owed when the write ends, to tell whether a part was
 *   added meanwhile. That only works if neither function changes the entries it is given: both must be pure.
 */
export type HistoryBacklogTrait<TEntry> = {
  /** The hash of the transaction an entry is owed for: the backlog holds at most one entry per hash. */
  hashOf: (entry: TEntry) => string;
  /**
   * Combines an owed entry with a later part of the same transaction into a new entry with the same hash, keeping
   * everything both record.
   */
  merge: (owed: TEntry, later: TEntry) => TEntry;
  /** Whether two entries of the same transaction record the same thing, so that one written settles the one owed. */
  equals: (a: TEntry, b: TEntry) => boolean;
};

/** The history entries a wallet still owes, oldest first, at most one per transaction hash. */
export type HistoryBacklog<TEntry> = readonly TEntry[];

/**
 * A backlog that owes nothing.
 *
 * @example
 *   const owed = HistoryBacklog.add(trait, HistoryBacklog.empty(), entry);
 *
 * @returns The empty backlog.
 */
export const empty = <TEntry>(): HistoryBacklog<TEntry> => [];

/**
 * The entries the backlog owes, oldest first: in the order their transactions were first owed.
 *
 * @example
 *   const snapshotField = HistoryBacklog.entries(wallet.historyBacklog);
 *
 * @param backlog The backlog.
 * @returns One entry per transaction owed, oldest first.
 */
export const entries = <TEntry>(backlog: HistoryBacklog<TEntry>): readonly TEntry[] => backlog;

/**
 * How many transactions the backlog owes.
 *
 * @example
 *   const owesNothing = HistoryBacklog.size(wallet.historyBacklog) === 0;
 *
 * @param backlog The backlog.
 * @returns The number of transactions owed.
 */
export const size = <TEntry>(backlog: HistoryBacklog<TEntry>): number => backlog.length;

/**
 * Adds an entry to the backlog: after the entries already owed if its transaction is not owed yet, merged into the owed
 * entry otherwise.
 *
 * @example
 *   const owed = HistoryBacklog.add(trait, wallet.historyBacklog, entry);
 *
 * @param trait How the wallet's entries are told apart and combined.
 * @param backlog The entries owed so far.
 * @param entry The entry, or later part of one, to owe.
 * @returns The backlog owing the entry.
 */
export const add = <TEntry>(
  trait: HistoryBacklogTrait<TEntry>,
  backlog: HistoryBacklog<TEntry>,
  entry: TEntry,
): HistoryBacklog<TEntry> =>
  pipe(
    EArray.findFirstIndex(backlog, (owed) => trait.hashOf(owed) === trait.hashOf(entry)),
    Option.match({
      onNone: () => EArray.append(backlog, entry),
      onSome: (index) => EArray.modify(backlog, index, (owed) => trait.merge(owed, entry)),
    }),
  );

/**
 * Builds a backlog from entries read back from storage, such as a snapshot: each transaction owed once, every later
 * record of it merged into the place of its first, exactly as {@link add} would have owed them one by one.
 *
 * @remarks
 *   A backlog built with {@link add} owes each transaction once, and a wallet stores the backlog it holds, but what it
 *   reads back is a trust boundary: a snapshot may have been edited or corrupted. Two entries of one transaction would
 *   each be handed to the storage, and the first written would settle only one of them.
 * @example
 *   const owed = HistoryBacklog.fromEntries(trait, snapshot.historyBacklog ?? []);
 *
 * @param trait How the wallet's entries are told apart and combined.
 * @param entries The entries read back, oldest first.
 * @returns The backlog owing them, at most one entry per transaction hash.
 */
export const fromEntries = <TEntry>(
  trait: HistoryBacklogTrait<TEntry>,
  entries: readonly TEntry[],
): HistoryBacklog<TEntry> => entries.reduce<HistoryBacklog<TEntry>>((backlog, entry) => add(trait, backlog, entry), []);

/**
 * Drops a written entry from the backlog, unless a later part of its transaction was merged in while it was being
 * written: then the entry stays, to be written again with that part.
 *
 * @example
 *   const owed = HistoryBacklog.removeIfUnchanged(trait, wallet.historyBacklog, written);
 *
 * @param trait How the wallet's entries are told apart and compared.
 * @param backlog The entries owed now.
 * @param written The entry as it was handed to the storage.
 * @returns The backlog without the entry if it still equals what was written, the same backlog otherwise.
 */
export const removeIfUnchanged = <TEntry>(
  trait: HistoryBacklogTrait<TEntry>,
  backlog: HistoryBacklog<TEntry>,
  written: TEntry,
): HistoryBacklog<TEntry> =>
  pipe(
    EArray.findFirstIndex(
      backlog,
      (owed) => trait.hashOf(owed) === trait.hashOf(written) && trait.equals(owed, written),
    ),
    Option.match({
      onNone: () => backlog,
      onSome: (index) => EArray.remove(backlog, index),
    }),
  );
