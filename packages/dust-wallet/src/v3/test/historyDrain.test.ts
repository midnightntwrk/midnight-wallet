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
import * as ledger from '@midnightntwrk/ledger-v10';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { describe, expect, it } from 'vitest';
import { historyChangeTrait, isRefusal, toHistoryChange, toLedgerChanges, toOwedChange } from '../HistoryDrain.js';
import { BlocklessFinalizedEntryError, TransactionHistoryError } from '../WalletError.js';
import { type OwedHistoryChange } from '../../SnapshotFormat.js';

const hash = 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204';

const owner = ledger.DustSecretKey.fromSeed(Buffer.alloc(32, 1)).publicKey;

/** A dust UTxO in full, as the ledger reports one. */
const utxo = (nonce: bigint, initialValue: bigint, mtIndex: bigint): ledger.QualifiedDustOutput => ({
  initialValue,
  owner,
  nonce,
  seq: 2,
  ctime: new Date('2026-03-01T12:00:00.000Z'),
  backingNight: 'ab'.repeat(32),
  mtIndex,
});
const firstUtxo = utxo(11n, 100n, 3n);
const secondUtxo = utxo(12n, 200n, 7n);
const spentUtxo = utxo(13n, 40n, 1n);
const laterSpentUtxo = utxo(14n, 60n, 2n);

/** The same UTxO built again, its creation time a new `Date`, so that only its value says it is the same. */
const rebuilt = (original: ledger.QualifiedDustOutput): ledger.QualifiedDustOutput => ({
  ...original,
  ctime: new Date(original.ctime.getTime()),
});

/** The fields of a dust UTxO the stored history section keeps. */
const asStored = ({ initialValue, nonce, seq, backingNight, mtIndex }: ledger.QualifiedDustOutput) => ({
  initialValue,
  nonce,
  seq,
  backingNight,
  mtIndex,
});

const owing = (
  receivedUtxos: readonly ledger.QualifiedDustOutput[],
  spentUtxos: readonly ledger.QualifiedDustOutput[] = [spentUtxo],
): OwedHistoryChange => ({
  hash,
  protocolVersion: 9,
  dust: { receivedUtxos, spentUtxos },
});

describe('the backlog trait for owed dust', () => {
  it('should merge a later part of a transaction into what it owes, keeping each UTxO it received or spent once, whichever part recorded it', () => {
    const merged = historyChangeTrait.merge(
      owing([firstUtxo], [spentUtxo]),
      owing([rebuilt(firstUtxo), secondUtxo], [rebuilt(spentUtxo), laterSpentUtxo]),
    );

    expect(merged).toEqual(owing([firstUtxo, secondUtxo], [spentUtxo, laterSpentUtxo]));
  });

  it('should count owed dust as unchanged while it holds the same UTxOs, however they were built, and as changed once a part adds one it received or spent', () => {
    expect(historyChangeTrait.equals(owing([firstUtxo]), owing([rebuilt(firstUtxo)], [rebuilt(spentUtxo)]))).toBe(true);
    expect(historyChangeTrait.equals(owing([firstUtxo]), owing([firstUtxo, secondUtxo]))).toBe(false);
    expect(historyChangeTrait.equals(owing([firstUtxo]), owing([firstUtxo], [spentUtxo, laterSpentUtxo]))).toBe(false);
  });

  it('should key owed dust by its transaction', () => {
    expect(historyChangeTrait.hashOf(owing([firstUtxo]))).toBe(hash);
  });
});

describe('converting between the ledger’s changes, owed dust and the section a history service writes', () => {
  const ledgerChanges = () => new ledger.DustStateChanges(hash, [firstUtxo, secondUtxo], [spentUtxo]);

  it('should owe the transaction, the protocol version it was applied at, and every UTxO whole, owner and creation time included', () => {
    expect(toOwedChange(9)(ledgerChanges())).toEqual(owing([firstUtxo, secondUtxo]));
  });

  it('should hand write the section as the history storage keeps it, leaving out only the owner and creation time of each UTxO', () => {
    expect(toHistoryChange(owing([firstUtxo, secondUtxo]))).toEqual({
      hash,
      protocolVersion: 9,
      dust: { receivedUtxos: [asStored(firstUtxo), asStored(secondUtxo)], spentUtxos: [asStored(spentUtxo)] },
    });
  });

  it('should give a service that only offers put the ledger’s own changes, with the same transaction and every UTxO whole', () => {
    const rebuilt = toLedgerChanges(owing([firstUtxo, secondUtxo]));

    expect(rebuilt).toBeInstanceOf(ledger.DustStateChanges);
    expect(rebuilt.source).toBe(hash);
    expect(rebuilt.receivedUtxos).toEqual([firstUtxo, secondUtxo]);
    expect(rebuilt.spentUtxos).toEqual([spentUtxo]);
  });
});

describe('telling a refused lookup from a temporary one', () => {
  it.each([
    { name: 'a transaction the indexer has not indexed yet', error: new TransactionHistoryError({ message: 'x' }) },
    {
      name: 'a server error, a 429 included',
      error: new TransactionHistoryError({ message: 'x', cause: new ServerError({ message: 'HTTP 503' }) }),
    },
  ])('should count $name as temporary, because a later lookup may succeed', ({ error }) => {
    expect(isRefusal(error)).toBe(false);
  });

  it.each([
    {
      name: 'a client error',
      error: new TransactionHistoryError({ message: 'x', cause: new ClientError({ message: 'HTTP 400' }) }),
    },
    {
      name: 'a finalized entry that records no block',
      error: new BlocklessFinalizedEntryError({ message: 'x', hash }),
    },
  ])('should count $name as refused, because looking it up again cannot succeed', ({ error }) => {
    expect(isRefusal(error)).toBe(true);
  });
});
