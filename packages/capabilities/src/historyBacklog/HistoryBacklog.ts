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
import { Array as EArray, HashMap, Option, Order, RedBlackTree, pipe } from 'effect';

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

/** Where an owed entry sits: when its transaction was first owed, and when its entry last changed. */
type Slot<TEntry> = Readonly<{ entry: TEntry; owedAt: number; changedAt: number }>;

/**
 * The history entries a wallet still owes, at most one per transaction hash, oldest first. Build, change and read it
 * only through this module.
 *
 * @remarks
 *   Keyed by hash, so owing, merging and removing an entry never walk the others: each takes time logarithmic in how many
 *   are owed. Owing or merging an entry takes the next number of the backlog's own count, so what changed since a given
 *   number is a range of `byChange`, and `lineage` tells one backlog's changes from those of another started afresh.
 */
export type HistoryBacklog<TEntry> = Readonly<{
  /** Set once by {@link empty}, and kept by every change: two backlogs that share it count their changes alike. */
  lineage: symbol;
  /** The number the next entry owed or merged takes. */
  next: number;
  /** The owed entry of each transaction hash, and where it sits. */
  slots: HashMap.HashMap<string, Slot<TEntry>>;
  /** Transaction hashes by when they were first owed: the order entries are read and written in. */
  byOwed: RedBlackTree.RedBlackTree<number, string>;
  /** Transaction hashes by when their entry last changed. */
  byChange: RedBlackTree.RedBlackTree<number, string>;
}>;

/**
 * A backlog that owes nothing. Each call starts a backlog of its own, whose changes are counted apart from every
 * other's: build each backlog from its own call, never from one empty backlog kept and shared.
 *
 * @example
 *   const owed = HistoryBacklog.add(trait, HistoryBacklog.empty(), entry);
 *
 * @returns An empty backlog.
 */
export const empty = <TEntry>(): HistoryBacklog<TEntry> => ({
  lineage: Symbol('HistoryBacklog'),
  next: 0,
  slots: HashMap.empty(),
  byOwed: RedBlackTree.empty(Order.number),
  byChange: RedBlackTree.empty(Order.number),
});

/** The entries the given hashes are owed for, in the order of the hashes. */
const entriesFor = <TEntry>(backlog: HistoryBacklog<TEntry>, hashes: Iterable<string>): readonly TEntry[] =>
  EArray.filterMap(Array.from(hashes), (hash) => Option.map(HashMap.get(backlog.slots, hash), (slot) => slot.entry));

/**
 * The entries the backlog owes, oldest first: in the order their transactions were first owed.
 *
 * @example
 *   const snapshotField = HistoryBacklog.entries(wallet.historyBacklog);
 *
 * @param backlog The backlog.
 * @returns One entry per transaction owed, oldest first.
 */
export const entries = <TEntry>(backlog: HistoryBacklog<TEntry>): readonly TEntry[] =>
  entriesFor(backlog, RedBlackTree.values(backlog.byOwed));

/**
 * How many transactions the backlog owes.
 *
 * @example
 *   const owesNothing = HistoryBacklog.size(wallet.historyBacklog) === 0;
 *
 * @param backlog The backlog.
 * @returns The number of transactions owed.
 */
export const size = <TEntry>(backlog: HistoryBacklog<TEntry>): number => HashMap.size(backlog.slots);

/**
 * Adds an entry to the backlog: after the entries already owed if its transaction is not owed yet, merged into the owed
 * entry otherwise. Reads no entry owed for another transaction.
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
): HistoryBacklog<TEntry> => {
  const hash = trait.hashOf(entry);
  const at = backlog.next;
  return Option.match(HashMap.get(backlog.slots, hash), {
    onNone: () => ({
      ...backlog,
      next: at + 1,
      slots: HashMap.set(backlog.slots, hash, { entry, owedAt: at, changedAt: at }),
      byOwed: RedBlackTree.insert(backlog.byOwed, at, hash),
      byChange: RedBlackTree.insert(backlog.byChange, at, hash),
    }),
    onSome: (slot) => ({
      ...backlog,
      next: at + 1,
      slots: HashMap.set(backlog.slots, hash, {
        entry: trait.merge(slot.entry, entry),
        owedAt: slot.owedAt,
        changedAt: at,
      }),
      byChange: RedBlackTree.insert(RedBlackTree.removeFirst(backlog.byChange, slot.changedAt), at, hash),
    }),
  });
};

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
): HistoryBacklog<TEntry> => entries.reduce((backlog, entry) => add(trait, backlog, entry), empty<TEntry>());

/**
 * Drops a written entry from the backlog, unless a later part of its transaction was merged in while it was being
 * written: then the entry stays, to be written again with that part. Reads no entry owed for another transaction.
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
): HistoryBacklog<TEntry> => {
  const hash = trait.hashOf(written);
  return pipe(
    HashMap.get(backlog.slots, hash),
    Option.filter((slot) => trait.equals(slot.entry, written)),
    Option.match({
      onNone: () => backlog,
      onSome: (slot) => ({
        ...backlog,
        slots: HashMap.remove(backlog.slots, hash),
        byOwed: RedBlackTree.removeFirst(backlog.byOwed, slot.owedAt),
        byChange: RedBlackTree.removeFirst(backlog.byChange, slot.changedAt),
      }),
    }),
  );
};
