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
import { openEnvelope } from '../../../src/wiring/save/envelope.js';
import { saveWallet } from '../../../src/wiring/save/save-wallet.js';
import { snapshotFacts } from '../../../src/wiring/save/snapshots.js';
import { Either } from 'effect';
import { failureOf, until } from '../../umbradb/setup.js';
import { HOUR_MS, later, MINUTE_MS } from '../support/paying.js';
import { ledgerMs } from '../support/port.js';
import { TOKEN } from '../support/shielded.js';
import { type Whole, wholeWallet } from '../support/whole.js';
import { startDust, startShielded, unbalanced } from '../support/wallets.js';
import { aWhile, followed, openConnection, startWorld, stopAll } from '../support/world.js';

afterEach(stopAll);

/** Gives both parts a pass at a new block, where the wallet has 7 more. */
const giveNextPass = ({ world, shielded, dust }: Whole): number => {
  shielded.ledger.receive(7n);
  const block = later(world, MINUTE_MS);
  shielded.port.give(shielded.ledger.pass(block));
  dust.port.give(dust.ledger.pass(block));
  return block.height;
};

describe('a save', () => {
  it('should hold every part of one moment while a pass comes, and let the pass go on after', async () => {
    const whole = await wholeWallet(await startWorld());
    const { sources, shielded, dust, world } = whole;
    const written = Promise.withResolvers<string>();
    const isReading = Promise.withResolvers<void>();
    const history = (): Promise<string> => {
      isReading.resolve();
      return written.promise;
    };
    const saving = saveWallet({ ...sources, history });
    await isReading.promise;
    const height = giveNextPass(whole);
    await aWhile();
    expect([shielded.port.accepted.length, dust.port.accepted.length]).toEqual([1, 1]);
    written.resolve('[]');

    const saved = await openEnvelope(await saving, world.connection);
    expect([saved.shielded.area.height, saved.dust.area.height]).toEqual([height - 1, height - 1]);
    expect(Either.getOrThrow(snapshotFacts(saved.snapshots.dust)).offset).toBe(height - 1);
    await until(() => shielded.port.accepted.length === 2 && dust.port.accepted.length === 2);
    expect(shielded.state().balances[TOKEN]).toBe(107n);
  });

  it('should be whole at any moment of passes and advances', async () => {
    const whole = await wholeWallet(await startWorld({ timing: { advanceMs: 5 } }));
    const { sources, world } = whole;
    for (const _ of Array.from({ length: 12 })) {
      const height = giveNextPass(whole);
      const saved = await openEnvelope(await saveWallet(sources), world.connection);
      expect(saved.shielded.state.block.height).toBeGreaterThanOrEqual(height - 1);
      await until(() => [whole.shielded, whole.dust].every(({ port }) => port.accepted.at(-1)?.height === height));
    }
  });

  it('should wait for a fee that is being built, and hold its reservation', async () => {
    const whole = await wholeWallet(await startWorld());
    const { dust, world, sources } = whole;
    const answered = Promise.withResolvers<void>();
    const { umbradb } = world.standIn;
    umbradb.fault('/chain/parameters', { kind: 'slow', until: answered.promise });
    const asked = world.asked('/chain/parameters').length;
    const ttl = new Date(world.chain.last.timeMs + HOUR_MS);
    const paying = dust.wallet.balanceTransactions([unbalanced(ttl)], ttl);
    await until(() => world.asked('/chain/parameters').length > asked);
    const saving = saveWallet(sources);
    await aWhile(50);
    answered.resolve();
    await paying;

    const saved = await openEnvelope(await saving, world.connection);
    expect(saved.dust.state.built).toHaveLength(1);
    expect(JSON.parse(saved.snapshots.dust)).toMatchObject({ pendingDust: [expect.anything()] });
  });

  it('should let the updates go on when a part of it fails', async () => {
    const whole = await wholeWallet(await startWorld());
    const history = () => Promise.reject(new Error('the history is locked'));
    expect((await failureOf(saveWallet({ ...whole.sources, history }))).message).toBe('the history is locked');
    giveNextPass(whole);
    await until(() => whole.shielded.port.accepted.length === 2 && whole.dust.port.accepted.length === 2);
  });

  it('should be refused before the first passes were applied', async () => {
    const world = await startWorld();
    const { sources } = await wholeWallet(world);
    const { connection } = await openConnection(world.standIn);
    const fresh = await startShielded(world, { connection });
    const shielded = { ...fresh.part, snapshot: () => fresh.wallet.serializeState() };
    expect(await failureOf(saveWallet({ ...sources, shielded }))).toMatchObject({ name: 'NothingToSaveError' });
  });
});

/** Saves the wallet, closes its connection, and restores both private parts on a new one. */
const resumed = async ({ world, sources, shielded, dust }: Whole) => {
  const bytes = await saveWallet(sources);
  await world.connection.close();
  const { connection } = await openConnection(world.standIn);
  const parts = await openEnvelope(bytes, connection);
  const { snapshots } = parts;
  return {
    parts,
    shielded: await startShielded(world, {
      connection,
      ledger: shielded.ledger,
      snapshot: snapshots.shielded,
      saved: parts.shielded,
    }),
    dust: await startDust(world, { connection, ledger: dust.ledger, snapshot: snapshots.dust, saved: parts.dust }),
  };
};

describe('a restored wallet', () => {
  /** A wallet with a payment and a Dust fee on their way, whose shielded coin was held back when it was saved. */
  const restored = async () => {
    const whole = await wholeWallet(await startWorld());
    const { world, shielded, dust } = whole;
    const ttl = new Date(world.chain.last.timeMs + HOUR_MS);
    const payment = await shielded.wallet.transferTransaction(
      [{ type: TOKEN, amount: 60n, receiverAddress: shielded.state().address }],
      ttl,
    );
    await dust.wallet.balanceTransactions([unbalanced(ttl)], ttl);
    await until(() => shielded.core().state.pendingSpends.size === 1 && dust.core().pendingDust.length === 1);
    shielded.ledger.holdBack(0);
    shielded.port.give(shielded.ledger.pass(later(world, MINUTE_MS)));
    await until(() => shielded.core().state.pendingSpends.size === 0);
    await followed(world);
    return { whole, again: await resumed(whole), payment };
  };

  it('should have what the saved one had, and open its ports from the saved private state', async () => {
    const { whole, again } = await restored();
    const { parts } = again;
    expect(again.shielded.openedWith).toEqual([parts.shielded.area]);
    expect(again.dust.openedWith).toEqual([parts.dust.area]);
    expect(again.dust.core().pendingDust).toEqual(whole.dust.core().pendingDust);
    expect(again.shielded.core().state.pendingOutputs.size).toBeGreaterThan(0);
  });

  it('should read synced from the following alone, with no pass', async () => {
    const { whole, again } = await restored();
    const { height } = whole.world.chain.last;
    again.dust.port.follow({ reached: height, waiting: false });
    await until(again.dust.isSynced);
    expect(again.dust.port.accepted).toHaveLength(0);
  });

  it('should put a reservation back with a coin that was held back at the save', async () => {
    const { whole, again } = await restored();
    const { shielded } = again;
    shielded.ledger.free(0);
    shielded.port.give(shielded.ledger.pass(later(whole.world, MINUTE_MS)));
    await until(shielded.isSynced);
    expect(shielded.core().state.pendingSpends.size).toBe(1);
    expect(shielded.state().balances[TOKEN] ?? 0n).toBe(0n);
  });

  it('should free that coin when the payment is declined after the restore', async () => {
    const { whole, again, payment } = await restored();
    const { shielded } = again;
    await shielded.wallet.revertTransaction(payment);
    shielded.ledger.free(0);
    shielded.port.give(shielded.ledger.pass(later(whole.world, MINUTE_MS)));
    await until(shielded.isSynced);
    expect(shielded.state().balances[TOKEN]).toBe(100n);
  });

  it('should date a fee by the saved pass, with no new one', async () => {
    const whole = await wholeWallet(await startWorld());
    const savedMs = whole.world.chain.last.timeMs;
    const { dust } = await resumed(whole);
    later(whole.world, HOUR_MS);
    const ttl = new Date(savedMs + 2 * HOUR_MS);
    await dust.wallet.balanceTransactions([unbalanced(ttl)], ttl);
    expect(dust.core().pendingDust.map(({ declaredTime }) => declaredTime.getTime())).toEqual([ledgerMs(savedMs)]);
    expect(dust.port.demands).toBe(0);
  });

  it('should be saved again before any pass, as it was', async () => {
    const { shielded, dust, parts } = (await restored()).again;
    expect(await shielded.part.save([])).toEqual(parts.shielded);
    expect(await dust.part.save([])).toEqual(parts.dust);
  });
});
