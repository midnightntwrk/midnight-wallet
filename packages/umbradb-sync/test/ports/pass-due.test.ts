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
import { describe, expect, it } from 'vitest';
import { type DueOptions, PassDue, type TakenPass } from '../../src/ports/pass-due.js';

const clock = { ms: 0, wall: 1_000_000 };
const dueWith = (over: Partial<DueOptions> = {}): PassDue => {
  clock.ms = 0;
  return new PassDue({
    privacyBlocks: { blocks: 0, spread: 0 },
    retryMs: 1_000,
    monotonic: () => clock.ms,
    now: () => clock.wall,
    ...over,
  });
};
const taken: TakenPass = { height: 10, waitsFor: 'nothing', autoReadAt: undefined };
/** After a pass at height 10 that left nothing. */
const settledDue = (over?: Partial<DueOptions>): PassDue => {
  const due = dueWith(over);
  due.taken(taken);
  return due;
};

describe('when a pass is due', () => {
  it('is at once for the first, and for a state that has it not before something is found', () => {
    expect(dueWith().next()).toEqual({ reason: 'first' });
    const restored = settledDue();
    expect(restored.next()).toEqual({ askInMs: undefined });
    expect(restored.isWaiting).toBe(false);
  });

  it('is from blocks − spread to blocks + spread heights after a match, every number of them drawn', () => {
    const waits = new Set<number>();
    for (let i = 0; i < 200; i += 1) {
      const due = settledDue({ privacyBlocks: { blocks: 2, spread: 1 } });
      due.heard(100);
      due.matched('match', 100);
      let waited = 0;
      while (!('reason' in due.next())) due.heard(100 + (waited += 1));
      waits.add(waited);
    }
    expect([...waits].toSorted()).toEqual([1, 2, 3]);
  });

  it('is never before the match when the spread is wider than the wait', () => {
    for (let i = 0; i < 50; i += 1) {
      const due = settledDue({ privacyBlocks: { blocks: 1, spread: 5 } });
      due.heard(100);
      due.matched('match', 100);
      due.heard(106);
      expect(due.next()).toEqual({ reason: 'match' });
    }
  });

  it('is not moved by a second match', () => {
    const due = settledDue({ privacyBlocks: { blocks: 3, spread: 0 } });
    due.heard(100);
    due.matched('match', 100);
    due.heard(102);
    due.matched('match', 102);
    expect(due.matchedAt).toBe(100);
    expect(due.next()).toEqual({ askInMs: undefined });
    due.heard(103);
    expect(due.next()).toEqual({ reason: 'match' });
  });

  it('is after the retry time when a pass failed, whatever is found meanwhile, but at once for a spend', () => {
    const due = dueWith();
    due.failed();
    due.matched('match', 5);
    clock.ms = 400;
    expect(due.next()).toEqual({ askInMs: 600 });
    due.spend();
    expect(due.next()).toEqual({ reason: 'spend' });
    due.started();
    clock.ms = 1_000;
    expect(due.next()).toEqual({ reason: 'failed' });
  });

  it('is again at once while records wait for room, and after the retry time once such a pass failed', () => {
    const due = dueWith({ privacyBlocks: { blocks: 9, spread: 0 } });
    due.taken({ ...taken, waitsFor: 'room' });
    expect(due.next()).toEqual({ reason: 'more to read' });
    expect(due.isWaiting).toBe(true);
    due.started();
    due.failed();
    expect(due.next()).toEqual({ askInMs: 1_000 });
    due.taken(taken);
    expect(due.next()).toEqual({ askInMs: undefined });
  });

  it('is again after the retry time when a record waits for another height, or at a match before it', () => {
    const due = dueWith();
    due.taken({ ...taken, waitsFor: 'height' });
    expect(due.next()).toEqual({ askInMs: 1_000 });
    expect(due.isWaiting).toBe(true);
    due.matched('match', 11);
    expect(due.next()).toEqual({ reason: 'match' });
    due.taken({ ...taken, height: 11, waitsFor: 'height' });
    clock.ms = 1_000;
    expect(due.next()).toEqual({ reason: 'unsettled' });
    due.taken({ ...taken, height: 12 });
    expect(due.next()).toEqual({ askInMs: undefined });
  });

  it('is again after the retry time for an output passed over, which nothing of the wallet’s waits for', () => {
    const due = settledDue();
    due.taken({ ...taken, waitsFor: 'another try' });
    expect(due.isWaiting).toBe(false);
    expect(due.next()).toEqual({ askInMs: 1_000 });
    clock.ms = 1_000;
    expect(due.next()).toEqual({ reason: 'another try' });
    expect(due.isWaiting).toBe(false);
    due.matched('match', 11);
    expect(due.isWaiting).toBe(true);
  });

  it('is still for a match above the pass that was taken', () => {
    const due = settledDue();
    due.matched('match', 11);
    due.taken(taken);
    expect(due.next()).toEqual({ reason: 'match' });
    due.taken({ ...taken, height: 11 });
    expect(due.next()).toEqual({ askInMs: undefined });
  });

  it('is by the wall clock for the auto read, which is nothing that waits', () => {
    const due = dueWith();
    due.taken({ ...taken, autoReadAt: clock.wall + 700 });
    expect(due.next()).toEqual({ askInMs: 700 });
    expect(due.isWaiting).toBe(false);
    clock.wall += 700;
    expect(due.next()).toEqual({ reason: 'auto read' });
  });
});
