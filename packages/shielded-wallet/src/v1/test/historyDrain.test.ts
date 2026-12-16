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
import * as ledger from '@midnightntwrk/ledger-v8';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { describe, expect, it } from 'vitest';
import { historyChangeTrait, isRefusal, toHistoryChange, toLedgerChanges } from '../HistoryDrain.js';
import { type HistoryChange } from '../TransactionHistory.js';
import { BlocklessFinalizedEntryError, TransactionHistoryError } from '../WalletError.js';

const hash = 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204';

const coin = (nonce: string, value: bigint, mtIndex: bigint) => ({
  type: ledger.shieldedToken().raw,
  nonce,
  value,
  mtIndex,
});
const firstCoin = coin('aa'.repeat(32), 100n, 3n);
const secondCoin = coin('bb'.repeat(32), 200n, 7n);
const spentCoin = coin('cc'.repeat(32), 40n, 1n);

const owing = (receivedCoins: readonly ReturnType<typeof coin>[]): HistoryChange => ({
  hash,
  protocolVersion: 8,
  shielded: { receivedCoins, spentCoins: [spentCoin] },
});

describe('the backlog trait for owed shielded sections', () => {
  it('should merge a later part of a transaction into its owed section, keeping each coin once', () => {
    const merged = historyChangeTrait.merge(owing([firstCoin]), owing([firstCoin, secondCoin]));

    expect(merged).toEqual(owing([firstCoin, secondCoin]));
  });

  it('should count an owed section as unchanged while it holds the same coins, and as changed once a part adds one', () => {
    expect(historyChangeTrait.equals(owing([firstCoin]), owing([{ ...firstCoin }]))).toBe(true);
    expect(historyChangeTrait.equals(owing([firstCoin]), owing([firstCoin, secondCoin]))).toBe(false);
  });

  it('should key an owed section by its transaction', () => {
    expect(historyChangeTrait.hashOf(owing([firstCoin]))).toBe(hash);
  });
});

describe('converting between the ledger’s changes and an owed section', () => {
  const asLedgerCoin = ({ mtIndex, ...rest }: ReturnType<typeof coin>) => ({ ...rest, mt_index: mtIndex });
  // ledger-v8 makes no ZswapStateChanges outside the ledger; a plain object holds every field it declares.
  const ledgerChanges = (): ledger.ZswapStateChanges => ({
    source: hash,
    receivedCoins: [asLedgerCoin(firstCoin), asLedgerCoin(secondCoin)],
    spentCoins: [asLedgerCoin(spentCoin)],
  });

  it('should owe the transaction, the protocol version it was applied at, and every coin with its Merkle index', () => {
    expect(toHistoryChange(8)(ledgerChanges())).toEqual(owing([firstCoin, secondCoin]));
  });

  it('should give a service that only offers put the ledger’s changes, with the same transaction and coins', () => {
    const rebuilt = toLedgerChanges(owing([firstCoin, secondCoin]));

    expect(rebuilt.source).toBe(hash);
    expect(rebuilt.receivedCoins).toEqual([asLedgerCoin(firstCoin), asLedgerCoin(secondCoin)]);
    expect(rebuilt.spentCoins).toEqual([asLedgerCoin(spentCoin)]);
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
