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
import { Array as EArray, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import * as BacklogChanges from '../BacklogChanges.js';
import * as HistoryBacklog from '../HistoryBacklog.js';

type Entry = Readonly<{ txHash: string; coins: readonly string[] }>;

const trait: HistoryBacklog.HistoryBacklogTrait<Entry> = {
  hashOf: (entry) => entry.txHash,
  merge: (owed, later) => ({ txHash: owed.txHash, coins: EArray.union(owed.coins, later.coins) }),
  equals: (a, b) =>
    EArray.difference(a.coins, b.coins).length === 0 && EArray.difference(b.coins, a.coins).length === 0,
};

const entry = (txHash: string, ...coins: readonly string[]): Entry => ({ txHash, coins });

const owing = (...owed: readonly Entry[]): HistoryBacklog.HistoryBacklog<Entry> =>
  HistoryBacklog.fromEntries(trait, owed);

describe('BacklogChanges', () => {
  describe('changedSince', () => {
    it('should read the whole of a backlog started afresh, whatever the count of the backlog a mark was taken from, so one emptied and owed again before the next read loses nothing', () => {
      const afresh = owing(entry('d', 'd1'), entry('e', 'e1'));
      const markOfBacklogOwing = (...owed: readonly Entry[]) => Option.some(BacklogChanges.markOf(owing(...owed)));

      const whole = { entries: [entry('d', 'd1'), entry('e', 'e1')], whole: true };
      expect(BacklogChanges.changedSince(afresh, markOfBacklogOwing(entry('a', 'a1')))).toEqual(whole);
      expect(BacklogChanges.changedSince(afresh, markOfBacklogOwing(entry('a', 'a1'), entry('b', 'b1')))).toEqual(
        whole,
      );
      expect(
        BacklogChanges.changedSince(afresh, markOfBacklogOwing(entry('a', 'a1'), entry('b', 'b1'), entry('c', 'c1'))),
      ).toEqual(whole);
    });
  });
});
