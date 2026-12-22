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
import { Transaction, ZswapLocalState, ZswapOffer } from '@midnightntwrk/ledger-v9';
import { CoreWallet } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Either } from 'effect';
import { describe, expect, it } from 'vitest';
import { ShieldedReservations } from '../../../src/wiring/shielded/reservations.js';
import { recordingTransacting } from '../../../src/wiring/shielded/transacting.js';
import { ShieldedLedger } from '../support/shielded.js';
import { NETWORK, SEED } from '../support/world.js';

describe('a reservation parked for a coin spent in the fallible part', () => {
  /** A transaction that spends a coin in its segment 1, and the reservations of the wallet that built it. */
  const parked = () => {
    const ledger = new ShieldedLedger(SEED, 0);
    ledger.receive(5n);
    const { nonce, type, value, nullifier } = ledger.coin(0);
    const state = new ZswapLocalState().insertCoin(ledger.keys, { nonce, type, value });
    const [, input] = state.spend(ledger.keys, { nonce, type, value, mt_index: 0n }, 1);
    const transaction = Transaction.fromParts(NETWORK, undefined, ZswapOffer.fromInput(input, type, value));
    const reservations = new ShieldedReservations({
      built: [],
      parked: [{ nullifier, identifiers: transaction.identifiers() }],
    });
    return { ledger, transaction, reservations };
  };

  it('should be given up when that segment failed', () => {
    const { transaction, reservations } = parked();
    reservations.segmentsFailed(transaction, [1]);
    expect(reservations.save().parked).toEqual([]);
  });

  it('should be given up when the wallet is told that the segment failed', () => {
    const { ledger, transaction, reservations } = parked();
    const transacting = recordingTransacting(reservations, () => 0)({ networkId: NETWORK }, () => {
      throw new Error('a revert needs nothing of the context');
    });
    const wallet = CoreWallet.init(new ZswapLocalState(), ledger.keys, NETWORK);
    expect(Either.isRight(transacting.revertFailedSegments(wallet, transaction, [1]))).toBe(true);
    expect(reservations.save().parked).toEqual([]);
  });

  it('should stay when another segment failed', () => {
    const { transaction, reservations } = parked();
    reservations.segmentsFailed(transaction, [2]);
    expect(reservations.save().parked).toHaveLength(1);
  });

  it('should be given up when the whole transaction is declined', () => {
    const { transaction, reservations } = parked();
    reservations.declined(transaction);
    expect(reservations.save().parked).toEqual([]);
  });
});
