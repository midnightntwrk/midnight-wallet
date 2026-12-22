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
import { until } from '../../umbradb/setup.js';
import { TOKEN } from '../support/shielded.js';
import { aWhile, startWorld, stopAll } from '../support/world.js';
import { type RunningShielded, startShielded } from '../support/wallets.js';

const HOUR_MS = 3_600_000;

afterEach(stopAll);

const balance = ({ state }: RunningShielded): bigint => state().balances[TOKEN] ?? 0n;

describe('a shielded pass', () => {
  it('should give the wallet the coins of the pass, at the manifest’s size and root', async () => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.ledger.receive(5n);
    part.ledger.receive(7n);
    const block = world.standIn.append();
    const pass = part.ledger.pass(block);

    part.port.give(pass);
    await until(() => part.isSynced());

    expect(balance(part)).toBe(12n);
    expect(part.core().state.firstFree).toBe(2n);
    expect(part.state().progress.appliedIndex).toBe(BigInt(block.height));
    expect(part.port.accepted).toEqual([pass]);
  });

  it('should leave spent and held-back coins out, and read as catching up while one is held back', async () => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.ledger.receive(5n);
    part.ledger.receive(7n);
    part.ledger.receive(11n);
    const block = world.standIn.append();
    part.ledger.spend(0, block.height);
    part.ledger.holdBack(1);
    const applied: bigint[] = [];
    const watching = part.wallet.state.subscribe(({ progress }) => void applied.push(progress.appliedIndex));

    part.port.give(part.ledger.pass(block));
    await until(() => part.port.accepted.length === 1 && part.state().progress.isConnected);
    await aWhile();
    watching.unsubscribe();
    expect(applied).not.toContain(BigInt(block.height));

    expect(balance(part)).toBe(11n);
    expect(part.isSynced()).toBe(false);
    expect(part.state().progress.appliedIndex).toBe(BigInt(block.height - 1));

    part.ledger.free(1);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => part.isSynced());
    expect(balance(part)).toBe(18n);
  });

  it('should keep the wallet as it was, not connected, when the state is not at the root', async () => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.ledger.receive(5n);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => part.isSynced());

    part.ledger.receive(7n);
    const pass = part.ledger.pass(world.standIn.append());
    const wrong = { ...pass, tree: { ...pass.tree, root: 'ab'.repeat(32) } };
    part.port.give(wrong);
    await until(() => part.port.rejected.length === 1);
    await until(() => !part.state().progress.isConnected);

    expect(part.port.accepted).toHaveLength(1);
    expect(part.port.rejected).toEqual([wrong]);
    expect(balance(part)).toBe(5n);
    await aWhile();
    expect(part.state().progress.isConnected).toBe(false);

    part.port.give(pass);
    await until(() => part.isSynced());
    expect(balance(part)).toBe(12n);
  });
});

describe('reservations over passes', () => {
  /** A wallet with a coin of 100 and one of 40, which reserved the first for a payment to itself of 60. */
  const paying = async (ttl: (chainMs: number) => Date) => {
    const world = await startWorld();
    const part = await startShielded(world);
    part.ledger.receive(100n);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => part.isSynced());
    const receiverAddress = part.state().address;
    const deadline = ttl(world.chain.last.timeMs);
    const transaction = await part.wallet.transferTransaction(
      [{ type: TOKEN, amount: 60n, receiverAddress }],
      deadline,
    );
    await until(() => part.core().state.pendingSpends.size === 1);
    return { world, part, transaction, deadline };
  };

  const pending = ({ core }: RunningShielded) => ({
    spends: core().state.pendingSpends.size,
    outputs: core().state.pendingOutputs.size,
    deadlines: Object.values(core().bookings ?? {}).map(({ ttl }) => ttl?.getTime()),
  });

  it('should put a reservation, its deadline and the expected outputs on the state of the next pass', async () => {
    const { world, part, deadline } = await paying((now) => new Date(now + HOUR_MS));
    const before = pending(part);

    part.ledger.receive(9n);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => balance(part) === 9n);

    expect(before.deadlines).toHaveLength(1);
    expect(pending(part)).toEqual(before);
    expect(before.outputs).toBeGreaterThan(0);
    expect(before.deadlines[0]).toBeGreaterThanOrEqual(deadline.getTime());
  });

  it('should keep a reservation while its coin is held back, and put it back with the coin', async () => {
    const { world, part } = await paying((now) => new Date(now + HOUR_MS));
    const before = pending(part);

    part.ledger.holdBack(0);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => part.core().state.pendingSpends.size === 0);
    expect(balance(part)).toBe(0n);

    part.ledger.free(0);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => part.isSynced());

    expect(pending(part)).toEqual(before);
    expect(balance(part)).toBe(0n);
  });

  it('should give a coin back free when its transaction was declined while it was held back', async () => {
    const { world, part, transaction } = await paying((now) => new Date(now + HOUR_MS));
    part.ledger.holdBack(0);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => part.core().state.pendingSpends.size === 0);

    await part.wallet.revertTransaction(transaction);
    part.ledger.free(0);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => part.isSynced());

    expect(balance(part)).toBe(100n);
    expect(pending(part).spends).toBe(0);
  });

  it('should keep a parked reservation when only an earlier transaction with the same coin was declined', async () => {
    const { world, part, transaction, deadline } = await paying((now) => new Date(now + HOUR_MS));
    await part.wallet.revertTransaction(transaction);
    await until(() => balance(part) === 100n);
    const receiverAddress = part.state().address;
    await part.wallet.transferTransaction([{ type: TOKEN, amount: 50n, receiverAddress }], deadline);
    await until(() => pending(part).spends === 1);
    part.ledger.holdBack(0);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => pending(part).spends === 0);

    await part.wallet.revertTransaction(transaction);
    part.ledger.free(0);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(part.isSynced);
    expect(pending(part).spends).toBe(1);
    expect(balance(part)).toBe(0n);
  });

  it('should end a reservation when its coin is spent', async () => {
    const { world, part } = await paying((now) => new Date(now + HOUR_MS));
    const block = world.standIn.append();
    part.ledger.spend(0, block.height);
    part.port.give(part.ledger.pass(block));
    await until(() => pending(part).spends === 0);

    expect(pending(part).deadlines).toEqual([]);
    expect(balance(part)).toBe(0n);
  });

  it('should expire a reservation and its outputs by the block time of a pass, never by the machine’s clock', async () => {
    // The chain is an hour behind the machine: a TTL of a minute past the chain's time is long over by the clock.
    const { world, part } = await paying((now) => new Date(now + 60_000));
    world.standIn.append();
    await aWhile(200);
    expect(pending(part).spends).toBe(1);

    part.port.give(part.ledger.pass(world.standIn.append({ timeMs: world.chain.last.timeMs + 20_000 })));
    await until(() => part.port.accepted.length === 2);
    expect(pending(part).spends).toBe(1);

    part.port.give(part.ledger.pass(world.standIn.append({ timeMs: world.chain.last.timeMs + 2 * HOUR_MS })));
    await until(() => pending(part).spends === 0 && pending(part).outputs === 0);
    expect(balance(part)).toBe(100n);
  });

  it('should expire a reservation by the time of the height the following reached, with no pass', async () => {
    const { world, part } = await paying((now) => new Date(now + 60_000));
    const block = world.standIn.append({ timeMs: world.chain.last.timeMs + 2 * HOUR_MS });
    // While a match waits for its pass, the spend may be in what the wallet has not read.
    part.port.follow({ reached: block.height, waiting: true });
    await aWhile(200);
    expect(pending(part)).toMatchObject({ spends: 1, outputs: 2 });

    part.port.follow({ reached: block.height, waiting: false });
    await until(() => pending(part).spends === 0 && pending(part).outputs === 0);
    expect(part.port.accepted).toHaveLength(1);
    expect(balance(part)).toBe(100n);
    expect(part.state().pendingCoins).toEqual([]);
    expect(part.state().totalCoins).toHaveLength(1);
    expect(Object.keys(part.core().coinHashes)).toEqual([part.ledger.coin(0).nonce]);
  });

  it('should expire nothing at an incomplete pass, because a coin held back may be the spent one', async () => {
    const { world, part } = await paying((now) => new Date(now + 60_000));
    part.ledger.receive(3n);
    part.ledger.holdBack(1);
    part.port.give(part.ledger.pass(world.standIn.append({ timeMs: world.chain.last.timeMs + 2 * HOUR_MS })));
    await until(() => part.port.accepted.length === 2);
    await aWhile();
    expect(pending(part).spends).toBe(1);

    part.ledger.free(1);
    part.port.give(part.ledger.pass(world.standIn.append()));
    await until(() => pending(part).spends === 0);
  });
});
