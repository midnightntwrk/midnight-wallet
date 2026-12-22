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
import type { UnprovenTransaction } from '@midnightntwrk/ledger-v9';
import type { CoreWallet } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { describe, expect, it } from 'vitest';
import { BuiltSpends } from '../../../src/wiring/history/built-spends.js';
import { dayOfEntry } from '../../../src/wiring/history/days.js';
import { type DirectoryEntry, TransactionDirectory } from '../../../src/wiring/history/directory.js';
import { ShieldedReservations } from '../../../src/wiring/shielded/reservations.js';

const entry = (hash: string): DirectoryEntry => ({
  hash,
  height: 1,
  blockHash: 'b',
  timeMs: 0,
  outcome: 'success',
  identifiers: [],
  fee: null,
});

describe('the transaction directory', () => {
  it('should drop the oldest written entry for a new one, and never one that waits to be written', () => {
    const directory = new TransactionDirectory([], 3);
    ['a', 'b', 'c'].forEach((hash) => directory.add(entry(hash)));
    expect(directory.room).toBe(0);

    ['c', 'b'].forEach((hash) => directory.written(hash));
    expect(directory.room).toBe(2);
    directory.add(entry('d'));
    expect(['a', 'b', 'c', 'd'].filter((hash) => directory.details(hash) !== undefined)).toEqual(['a', 'b', 'd']);
    directory.add(entry('e'));
    expect(['a', 'b', 'd', 'e'].filter((hash) => directory.details(hash) !== undefined)).toEqual(['a', 'd', 'e']);
    expect(directory.room).toBe(0);
  });

  it('should count an entry that is given again as one to be written', () => {
    const directory = new TransactionDirectory([], 1);
    directory.add(entry('a'));
    directory.written('a');
    directory.add({ ...entry('a'), fee: 5n });
    expect(directory.room).toBe(0);
    expect(directory.details('a')?.fees).toBe(5n);
  });

  it('should keep the fee of an entry that is given again without one', () => {
    const directory = new TransactionDirectory([{ ...entry('a'), fee: 5n }]);
    directory.add({ ...entry('a'), outcome: 'partial' });
    expect(directory.details('a')).toMatchObject({ fees: 5n, status: 'PARTIAL_SUCCESS' });
  });

  it('should save the entries it is asked for, and no other', () => {
    const directory = new TransactionDirectory([entry('a'), entry('b')]);
    expect(directory.entriesOf(['b', 'unknown'])).toEqual([entry('b')]);
  });
});

describe('the Dust spends remembered', () => {
  /** What `add` reads of a transaction with one spend, whose follow-up coin has this commitment. */
  const spending = (commitment: bigint): UnprovenTransaction =>
    // Type cast required because: the ledger builds a transaction only from a real coin, and 600 are needed here.
    ({
      intents: new Map([[1, { dustActions: { spends: [{ newCommitment: commitment }] } }]]),
      identifiers: () => [`identifier ${commitment}`],
    }) as unknown as UnprovenTransaction;

  it('should be the newest 512', () => {
    const built = new BuiltSpends();
    Array.from({ length: 600 }, (_, index) => built.add(spending(BigInt(index)), 0));
    expect(built.save()).toHaveLength(512);
    expect(built.of(87n)).toBeUndefined();
    expect(built.of(88n)).toBeDefined();
    expect(built.of(599n)).toBeDefined();
  });

  it('should be forgotten when no block can hold them any more, except those a movement waits for', () => {
    const built = new BuiltSpends();
    built.add(spending(1n), 1_000);
    built.add(spending(2n), 1_000);
    built.add(spending(3n), 3_000);
    built.expired(1_000, new Set());
    expect(built.save()).toHaveLength(3);
    const waiting = built.of(2n);
    built.expired(2_000, new Set(waiting === undefined ? [] : [waiting]));
    expect([1n, 2n, 3n].map((one) => built.of(one) !== undefined)).toEqual([false, true, true]);
  });
});

describe('the shielded transactions remembered', () => {
  it('should be the newest 512', () => {
    const reservations = new ShieldedReservations();
    const waiting = { state: { pendingSpends: new Map(), pendingOutputs: new Map() } };
    // Type cast required because: `built` reads two maps of the wallet, and 600 real transactions are not needed.
    const wallet = waiting as unknown as CoreWallet;
    Array.from({ length: 600 }, (_, index) => {
      // Type cast required because: `built` reads the identifiers alone, as above.
      const transaction = { identifiers: () => [`identifier ${index}`] } as unknown as UnprovenTransaction;
      reservations.built(transaction, wallet, wallet, 0);
    });
    const { built } = reservations.save();
    expect(built).toHaveLength(512);
    expect(built[0]?.identifiers).toEqual(['identifier 88']);
  });
});

describe('the day of a file entry', () => {
  it('should be the last day whose first block came at or before the entry', () => {
    // Day 1 added nothing: its count and day 2's are the same.
    const before = [0, 4, 4, 9];
    expect([0, 3, 4, 8, 9, 50].map((entryNumber) => dayOfEntry(before, entryNumber))).toEqual([0, 0, 2, 2, 3, 3]);
  });
});
