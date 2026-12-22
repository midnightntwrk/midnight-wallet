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
import { afterEach, describe, expect, it } from 'vitest';
import { ShieldedRootTooOldError } from '../../../src/wiring/shielded/spend-root.js';
import { failureOf, until } from '../../umbradb/setup.js';
import { HOUR_MS } from '../support/paying.js';
import { TOKEN } from '../support/shielded.js';
import { startWorld, stopAll } from '../support/world.js';
import { ledgerMs } from '../support/port.js';
import { startShielded } from '../support/wallets.js';

afterEach(stopAll);

describe('a shielded spend', () => {
  /** A wallet with one coin, and the last time its state's root is accepted. */
  const holding = async () => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.ledger.receive(100n);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    part.port.onDemand = () => part.port.give(part.ledger.pass(world.standIn.append()));
    const lastMs = ledgerMs(world.chain.last.timeMs) + world.connection.shieldedRootTtlSeconds * 1000;
    const transfer = (ttl: Date) =>
      part.wallet.transferTransaction([{ type: TOKEN, amount: 1n, receiverAddress: part.state().address }], ttl);
    return { world, part, transfer, lastMs };
  };

  it('should read nothing while the chain accepts the held root until the TTL', async () => {
    const { part, transfer, lastMs } = await holding();
    await transfer(new Date(lastMs));
    expect(part.port.demands).toBe(0);
  });

  it('should make one pass first when the held root is too old by the TTL', async () => {
    const { part, transfer, lastMs } = await holding();
    await transfer(new Date(lastMs + 1_000));
    expect(part.port.demands).toBe(1);
    expect(part.port.accepted).toHaveLength(2);
  });

  it('should be refused, with nothing reserved, when the root of that pass is too old as well', async () => {
    const { world, part, transfer, lastMs } = await holding();
    const ttl = new Date(lastMs + HOUR_MS);
    const error = await failureOf(transfer(ttl));
    expect(error).toBeInstanceOf(ShieldedRootTooOldError);
    const newestMs = ledgerMs(world.chain.last.timeMs);
    const acceptedUntil = new Date(newestMs + world.connection.shieldedRootTtlSeconds * 1000);
    expect(error.message).toBe(
      `the wallet's shielded coins are of ${new Date(newestMs).toISOString()}, whose root the chain accepts until ` +
        `${acceptedUntil.toISOString()}, and the transaction is valid until ${ttl.toISOString()}: ` +
        'give it an earlier TTL',
    );
    expect(part.port.demands).toBe(1);
    expect(part.port.accepted).toHaveLength(2);
    expect(part.core().state.pendingSpends.size).toBe(0);
    expect(part.core().state.pendingOutputs.size).toBe(0);
    expect(part.state().balances[TOKEN]).toBe(100n);
    await transfer(acceptedUntil);
    expect(part.port.demands).toBe(1);
  });

  it('should fail with the reason when that pass fails', async () => {
    const { part, transfer, lastMs } = await holding();
    part.port.onDemand = () => part.port.fail(new Error('the private call was refused'));
    await expect(transfer(new Date(lastMs + 1_000))).rejects.toThrow('the private call was refused');
  });
});
