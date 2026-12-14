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
import { Array as EArray } from 'effect';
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

describe('HistoryBacklog', () => {
  describe('add', () => {
    it('should owe an entry on an empty backlog', () => {
      expect(HistoryBacklog.add(trait, [], entry('a', 'a1'))).toEqual([entry('a', 'a1')]);
    });

    it('should append an entry for a transaction not owed yet after the entries already owed, so the oldest is written first', () => {
      const backlog = [entry('c', 'c1'), entry('a', 'a1')];

      expect(HistoryBacklog.add(trait, backlog, entry('b', 'b1'))).toEqual([
        entry('c', 'c1'),
        entry('a', 'a1'),
        entry('b', 'b1'),
      ]);
    });

    it('should merge a later part of an owed transaction into its entry, which keeps its place, so a transaction is owed once', () => {
      const backlog = [entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1')];

      expect(HistoryBacklog.add(trait, backlog, entry('a', 'a2'))).toEqual([
        entry('c', 'c1'),
        entry('a', 'a1', 'a2'),
        entry('b', 'b1'),
      ]);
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

      expect(HistoryBacklog.fromEntries(trait, readBack)).toEqual([
        entry('a', 'a1', 'a2', 'a3'),
        entry('b', 'b1', 'b2'),
        entry('c', 'c1'),
      ]);
    });

    it('should keep entries that are each for another transaction exactly as they are, in their order', () => {
      const readBack = [entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1')];

      expect(HistoryBacklog.fromEntries(trait, readBack)).toEqual(readBack);
    });
  });

  describe('removeIfUnchanged', () => {
    it('should drop a written entry that nothing was merged into during the write, keeping the others in order', () => {
      const backlog = [entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1')];

      expect(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'a1'))).toEqual([
        entry('c', 'c1'),
        entry('b', 'b1'),
      ]);
    });

    it('should keep an entry that a later part was merged into during the write, so that part is written too', () => {
      const backlog = [entry('a', 'a1', 'a2')];

      expect(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'a1'))).toEqual([entry('a', 'a1', 'a2')]);
    });

    it('should keep an entry a part was added to after it was handed to a writer, and leave the handed entry as it was, so the part is not dropped with it', () => {
      const backlog = [entry('c', 'c1'), entry('a', 'a1')];
      const handedToWriter = backlog[1];

      const owed = HistoryBacklog.add(trait, backlog, entry('a', 'a2'));

      expect(handedToWriter).toEqual(entry('a', 'a1'));
      expect(backlog).toEqual([entry('c', 'c1'), entry('a', 'a1')]);
      expect(HistoryBacklog.removeIfUnchanged(trait, owed, handedToWriter)).toEqual([
        entry('c', 'c1'),
        entry('a', 'a1', 'a2'),
      ]);
    });

    it('should drop an entry the trait counts as unchanged though its fields are not identical, because the wallet decides what a write recorded', () => {
      const backlog = [entry('a', 'a2', 'a1')];

      expect(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'a1', 'a2'))).toEqual([]);
    });

    it('should leave the entry of another transaction in place, even one recording the same coins, when the written one is no longer owed', () => {
      const backlog = [entry('b', 'x1')];

      expect(HistoryBacklog.removeIfUnchanged(trait, backlog, entry('a', 'x1'))).toEqual([entry('b', 'x1')]);
    });
  });
});
