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
import { historyUpdateTrait } from '../HistoryDrain.js';
import { fixtureOwner, fixtureTransaction, fixtureUtxo } from './syncFixtures.js';

const owner = fixtureOwner();
const [first, second, third, fourth, fifth, sixth] = [
  fixtureUtxo(owner, 100n, 0),
  fixtureUtxo(owner, 2n ** 70n + 1n, 1),
  fixtureUtxo(owner, 7n, 2),
  fixtureUtxo(owner, 9n, 3),
  fixtureUtxo(owner, 11n, 4),
  fixtureUtxo(owner, 13n, 5),
];

type Owed = ReturnType<typeof fixtureTransaction>;
type Utxo = Owed['createdUtxos'][number];

const atValue = (held: Utxo, value: bigint): Utxo => ({ ...held, utxo: { ...held.utxo, value } });

/** A copy of `value` that shares no object with it, so equality cannot rest on identity. */
const rebuilt = <A>(value: A): A => structuredClone(value);

describe('the backlog trait for owed unshielded transactions', () => {
  it('should key an owed transaction by its hash', () => {
    expect(historyUpdateTrait.hashOf(fixtureTransaction({ id: 4, protocolVersion: 9 }))).toBe('hash-4');
  });

  it('should merge a second record of a transaction into what it owes, keeping each UTxO it created or spent once, whichever record held it, and the rest of what it owes', () => {
    const owed = fixtureTransaction({
      id: 1,
      protocolVersion: 9,
      createdUtxos: [first, fifth],
      spentUtxos: [third, sixth],
    });
    const later = {
      ...fixtureTransaction({
        id: 1,
        protocolVersion: 9,
        createdUtxos: [rebuilt(first), second],
        spentUtxos: [rebuilt(third), fourth],
      }),
      status: 'FAILURE' as const,
    };

    expect(historyUpdateTrait.merge(owed, later)).toEqual({
      ...owed,
      createdUtxos: [first, fifth, second],
      spentUtxos: [third, sixth, fourth],
    });
  });

  it('should count an owed transaction as unchanged while it holds the same record, however it was built', () => {
    const owed = fixtureTransaction({ id: 1, protocolVersion: 9, createdUtxos: [first], spentUtxos: [third] });

    expect(historyUpdateTrait.equals(owed, rebuilt(owed))).toBe(true);
  });

  it.each([
    ['another UTxO', (u: Owed): Owed => ({ ...u, createdUtxos: [...u.createdUtxos, second] })],
    ['a UTxO of another value', (u: Owed): Owed => ({ ...u, createdUtxos: [atValue(u.createdUtxos[0], 101n)] })],
    ['a spent UTxO of another value', (u: Owed): Owed => ({ ...u, spentUtxos: [atValue(u.spentUtxos[0], 8n)] })],
    ['another status', (u: Owed): Owed => ({ ...u, status: 'FAILURE' })],
    [
      'another block time',
      (u: Owed): Owed => ({
        ...u,
        transaction: { ...u.transaction, block: { ...u.transaction.block, timestamp: new Date(0) } },
      }),
    ],
  ])('should count an owed transaction as changed once its record holds %s', (_, change) => {
    const owed = fixtureTransaction({ id: 1, protocolVersion: 9, createdUtxos: [first], spentUtxos: [third] });

    expect(historyUpdateTrait.equals(owed, change(rebuilt(owed)))).toBe(false);
  });
});
