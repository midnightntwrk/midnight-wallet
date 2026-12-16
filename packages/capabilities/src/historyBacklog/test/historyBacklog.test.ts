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
import { Array as EArray, RedBlackTree } from 'effect';
import { describe, expect, it } from 'vitest';
import * as HistoryBacklog from '../HistoryBacklog.js';

// An owed entry reduced to what the backlog needs: the transaction it is for, and the coins it records. The hash sits
// where only the trait looks for it, and two entries record the same thing when they hold the same coins in any order,
// so a backlog that compared entries field by field instead of through the trait would fail these tests.
type Entry = Readonly<{ txHash: string; coins: readonly string[] }>;

const trait: HistoryBacklog.HistoryBacklogTrait<Entry> = {
  hashOf: (entry) => entry.txHash,
  merge: (owed, later) => ({ txHash: owed.txHash, coins: EArray.union(owed.coins, later.coins) }),
  equals: (a, b) =>
    EArray.difference(a.coins, b.coins).length === 0 && EArray.difference(b.coins, a.coins).length === 0,
};

const entry = (txHash: string, ...coins: readonly string[]): Entry => ({ txHash, coins });

/** A backlog owing these entries, as a wallet owing them one by one would hold it. */
const owing = (...owed: readonly Entry[]): HistoryBacklog.HistoryBacklog<Entry> =>
  HistoryBacklog.fromEntries(trait, owed);

const { entries } = HistoryBacklog;

/**
 * The trait, recording the transaction of every entry it is handed. The trait is the backlog's only way to read an
 * entry, so one that is handed only the entries of the transaction at hand does not walk the others.
 */
const reading = () => {
  // Test instrumentation: the trait's functions return plain values, so the hashes go into an array the test reads.
  const read: string[] = [];
  const readingTrait: HistoryBacklog.HistoryBacklogTrait<Entry> = {
    hashOf: (owed) => {
      read.push(owed.txHash);
      return trait.hashOf(owed);
    },
    merge: (owed, later) => {
      read.push(owed.txHash, later.txHash);
      return trait.merge(owed, later);
    },
    equals: (a, b) => {
      read.push(a.txHash, b.txHash);
      return trait.equals(a, b);
    },
  };
  return { read, trait: readingTrait };
};

describe('HistoryBacklog', () => {
  describe('add', () => {
    it('should owe an entry on an empty backlog', () => {
      expect(entries(HistoryBacklog.add(trait, HistoryBacklog.empty(), entry('a', 'a1')))).toEqual([entry('a', 'a1')]);
    });

    it('should append an entry for a transaction not owed yet after the entries already owed, so the oldest is written first', () => {
      const backlog = owing(entry('c', 'c1'), entry('a', 'a1'));

      expect(entries(HistoryBacklog.add(trait, backlog, entry('b', 'b1')))).toEqual([
        entry('c', 'c1'),
        entry('a', 'a1'),
        entry('b', 'b1'),
      ]);
    });

    it('should merge a later part of an owed transaction into its entry, which keeps its place, so a transaction is owed once', () => {
      const backlog = owing(entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1'));

      expect(entries(HistoryBacklog.add(trait, backlog, entry('a', 'a2')))).toEqual([
        entry('c', 'c1'),
        entry('a', 'a1', 'a2'),
        entry('b', 'b1'),
      ]);
    });

    it('should read no entry owed for another transaction when it owes a new one, so owing n transactions one by one takes time linear in n', () => {
      const backlog = owing(entry('c', 'c1'), entry('b', 'b1'), entry('d', 'd1'));
      const { read, trait: readingTrait } = reading();

      HistoryBacklog.add(readingTrait, backlog, entry('a', 'a1'));

      expect(read.filter((hash) => hash !== 'a')).toEqual([]);
    });

    it('should read no entry owed for another transaction when it merges a later part into an owed one, so a transaction arriving in parts costs the same however much else is owed', () => {
      const backlog = owing(entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1'));
      const { read, trait: readingTrait } = reading();

      HistoryBacklog.add(readingTrait, backlog, entry('a', 'a2'));

      expect(read.filter((hash) => hash !== 'a')).toEqual([]);
    });
  });

  describe('fromEntries', () => {
    it('should owe each transaction once, merging every later record of it into the place of its first, so entries read back are owed as adding them one by one would owe them', () => {
      const readBack = [
        entry('a', 'a1'),
        entry('b', 'b1'),
        entry('a', 'a2'),
        entry('c', 'c1'),
        entry('b', 'b2'),
        entry('a', 'a1', 'a3'),
      ];

      expect(entries(HistoryBacklog.fromEntries(trait, readBack))).toEqual([
        entry('a', 'a1', 'a2', 'a3'),
        entry('b', 'b1', 'b2'),
        entry('c', 'c1'),
      ]);
    });

    it('should keep entries that are each for another transaction exactly as they are, in their order', () => {
      const readBack = [entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1')];

      expect(entries(HistoryBacklog.fromEntries(trait, readBack))).toEqual(readBack);
    });
  });

  describe('size', () => {
    it('should count the transactions owed, each once however many parts of it were owed', () => {
      const backlog = HistoryBacklog.add(trait, owing(entry('c', 'c1'), entry('a', 'a1')), entry('a', 'a2'));

      expect(HistoryBacklog.size(backlog)).toBe(2);
      expect(HistoryBacklog.size(HistoryBacklog.empty())).toBe(0);
    });
  });

  describe('removeIfUnchanged', () => {
    it('should drop a written entry that nothing was merged into during the write, keeping the others in order', () => {
      const backlog = owing(entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1'));

      expect(entries(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'a1')))).toEqual([
        entry('c', 'c1'),
        entry('b', 'b1'),
      ]);
    });

    it('should keep an entry that a later part was merged into during the write, so that part is written too', () => {
      const backlog = owing(entry('a', 'a1', 'a2'));

      expect(entries(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'a1')))).toEqual([
        entry('a', 'a1', 'a2'),
      ]);
    });

    it('should keep an entry a part was added to after it was handed to a writer, and leave the handed entry as it was, so the part is not dropped with it', () => {
      const backlog = owing(entry('c', 'c1'), entry('a', 'a1'));
      const handedToWriter = entries(backlog)[1];

      const owed = HistoryBacklog.add(trait, backlog, entry('a', 'a2'));

      expect(handedToWriter).toEqual(entry('a', 'a1'));
      expect(entries(backlog)).toEqual([entry('c', 'c1'), entry('a', 'a1')]);
      expect(entries(HistoryBacklog.removeIfUnchanged(trait, owed, handedToWriter))).toEqual([
        entry('c', 'c1'),
        entry('a', 'a1', 'a2'),
      ]);
    });

    it('should drop an entry the trait counts as unchanged though its fields are not identical, because the wallet decides what a write recorded', () => {
      const backlog = owing(entry('a', 'a2', 'a1'));

      expect(entries(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'a1', 'a2')))).toEqual([]);
    });

    it('should leave the entry of another transaction in place, even one recording the same coins, when the written one is no longer owed', () => {
      const backlog = owing(entry('b', 'x1'));

      expect(entries(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'x1')))).toEqual([entry('b', 'x1')]);
    });

    it('should keep nothing of an entry it drops, nor of the earlier place of a part merged into it, so a backlog holds only what it still owes however many transactions it has written', () => {
      const backlog = HistoryBacklog.add(
        trait,
        owing(entry('a', 'a1'), entry('b', 'b1'), entry('c', 'c1')),
        entry('a', 'a2'),
      );

      const drained = [entry('a', 'a1', 'a2'), entry('c', 'c1')].reduce(
        (remaining, written) => HistoryBacklog.removeIfUnchanged(trait, remaining, written),
        backlog,
      );

      // The premise: only b is still owed.
      expect(entries(drained)).toEqual([entry('b', 'b1')]);
      expect(Array.from(RedBlackTree.values(drained.byOwed))).toEqual(['b']);
      expect(Array.from(RedBlackTree.values(drained.byChange))).toEqual(['b']);
    });

    it('should read no entry owed for another transaction when it removes a written one, so writing out n owed transactions takes time linear in n', () => {
      const backlog = owing(entry('c', 'c1'), entry('b', 'b1'), entry('a', 'a1'), entry('d', 'd1'));
      const { read, trait: readingTrait } = reading();

      HistoryBacklog.removeIfUnchanged(readingTrait, backlog, entry('a', 'a1'));

      expect(read.filter((hash) => hash !== 'a')).toEqual([]);
    });
  });
});
