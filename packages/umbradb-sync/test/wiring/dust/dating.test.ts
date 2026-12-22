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
import { failureOf, until } from '../../umbradb/setup.js';
import { OTHER } from '../../unshielded/setup.js';
import { HOUR_MS, later, MINUTE_MS, type Paying, payingWallet } from '../support/paying.js';
import { ledgerMs } from '../support/port.js';
import { DUST_KEYS, ledgerTransaction, startDust, unbalanced } from '../support/wallets.js';
import { aWhile, eventually, startWorld, stopAll } from '../support/world.js';

afterEach(stopAll);

/** Adds the fee to a payment valid until `ttl`. @returns The time each Dust spend declares. */
const pay = async ({ part }: Pick<Paying, 'part'>, ttlMs: number, currentTime?: Date): Promise<readonly number[]> => {
  const ttl = new Date(ttlMs);
  const { transaction } = await part.wallet.balanceTransactions([unbalanced(ttl)], ttl, currentTime);
  return [...(ledgerTransaction(transaction).intents?.values() ?? [])].flatMap(({ dustActions }) =>
    dustActions === undefined ? [] : [dustActions.ctime.getTime()],
  );
};

const chainNow = ({ world }: Paying): number => world.chain.last.timeMs;

/** The next `demand` is answered with a pass at the newest block. */
const answerDemand = ({ world, part }: Paying): void => {
  part.port.onDemand = () => part.port.give(part.ledger.pass(world.chain.last));
};

describe('the time a Dust fee declares', () => {
  it('should be the block time of the pass held 2 hours ago, with no pass, when it covers the TTL', async () => {
    const paying = await payingWallet();
    later(paying.world, 2 * HOUR_MS);
    expect(await pay(paying, chainNow(paying) + 30 * MINUTE_MS)).toEqual([ledgerMs(paying.block.timeMs)]);
    expect(paying.part.port.demands).toBe(0);
  });

  it('should be that of a new pass, made first, when the one held does not cover the TTL', async () => {
    const paying = await payingWallet();
    answerDemand(paying);
    const newest = later(paying.world, 2 * HOUR_MS);
    expect(await pay(paying, chainNow(paying) + 2 * HOUR_MS)).toEqual([ledgerMs(newest.timeMs)]);
    expect(paying.part.port.demands).toBe(1);
    expect(paying.part.port.accepted).toHaveLength(2);
  });

  it('should be that of a new pass when the held one is older than the roots the chain keeps', async () => {
    const paying = await payingWallet();
    answerDemand(paying);
    const newest = later(paying.world, paying.world.connection.globalTtlSeconds * 1000 + MINUTE_MS);
    expect(await pay(paying, paying.block.timeMs + HOUR_MS)).toEqual([ledgerMs(newest.timeMs)]);
    expect(paying.part.port.demands).toBe(1);
  });

  it('should be that of a new pass when the chain no longer has the held block', async () => {
    const paying = await payingWallet();
    answerDemand(paying);
    const newest = later(paying.world, MINUTE_MS);
    const { hash } = paying.block;
    paying.world.standIn.umbradb.fault('/chain/block', {
      kind: 'edit',
      edit: (text) => text.replace(hash, 'ab'.repeat(32)),
    });
    expect(await pay(paying, chainNow(paying) + HOUR_MS)).toEqual([ledgerMs(newest.timeMs)]);
    expect(paying.part.port.demands).toBe(1);
  });

  it('should stay that of the state held while a newer pass waits to be applied', async () => {
    const paying = await payingWallet();
    const { world, part, block } = paying;
    const answered = Promise.withResolvers<void>();
    world.standIn.umbradb.fault('/chain/parameters', { kind: 'slow', until: answered.promise });
    const newest = later(world, MINUTE_MS);
    const paid = pay(paying, chainNow(paying) + HOUR_MS);
    await until(() =>
      world.standIn.umbradb
        .requestsOf('/chain/parameters')
        .some(({ query }) => query.get('height') === `${newest.height}`),
    );

    part.ledger.night('another night', 1_000n, newest.timeMs, OTHER);
    part.port.give(part.ledger.pass(newest));
    await aWhile();
    expect(part.port.accepted).toHaveLength(1);
    expect(part.core().state.syncTime.getTime()).toBe(ledgerMs(block.timeMs));

    answered.resolve();
    expect(await paid).toEqual([ledgerMs(block.timeMs)]);
    await until(() => part.port.accepted.length === 2);
    expect(part.core().state.syncTime.getTime()).toBe(ledgerMs(newest.timeMs));
    // The new state has the reservation the fee made meanwhile.
    expect(part.core().pendingDust).toHaveLength(1);
  });

  it('should not move with a pass the wallet refused', async () => {
    const paying = await payingWallet();
    const { world, part, block } = paying;
    const pass = part.ledger.pass(later(world, MINUTE_MS));
    part.port.give({ ...pass, commitmentTree: { ...pass.commitmentTree, root: 'ab'.repeat(32) } });
    await until(() => part.port.rejected.length === 1);
    expect(await pay(paying, chainNow(paying) + HOUR_MS)).toEqual([ledgerMs(block.timeMs)]);
  });

  it('should be the caller’s own when they give one, unchecked', async () => {
    const paying = await payingWallet();
    const own = new Date(paying.block.timeMs - MINUTE_MS);
    later(paying.world, 5 * HOUR_MS);
    expect(await pay(paying, chainNow(paying) + 9 * HOUR_MS, own)).toEqual([ledgerMs(own.getTime())]);
    expect(paying.part.port.demands).toBe(0);
  });

  it('should hold for an estimate as for a fee', async () => {
    const paying = await payingWallet();
    answerDemand(paying);
    later(paying.world, 2 * HOUR_MS);
    const ttl = new Date(chainNow(paying) + 2 * HOUR_MS);
    expect(await paying.part.wallet.estimateFee([unbalanced(ttl)], ttl)).toBeGreaterThan(0n);
    expect(paying.part.port.demands).toBe(1);
  });
});

describe('a Dust fee that cannot be paid', () => {
  it('should be refused with no pass when nothing made now covers the TTL', async () => {
    const paying = await payingWallet();
    const error = await failureOf(pay(paying, chainNow(paying) + 3 * HOUR_MS + 1_000));
    expect(error).toMatchObject({ _tag: 'UmbraDb.TtlNotCovered' });
    expect(paying.part.port.demands).toBe(0);
    expect(paying.part.core().pendingDust).toHaveLength(0);
  });

  it('should make one pass when the amount falls short at the held time and a newer block exists', async () => {
    const paying = await payingWallet({ ageMs: 0 });
    answerDemand(paying);
    const newest = later(paying.world, HOUR_MS);
    expect(await pay(paying, chainNow(paying) + HOUR_MS)).toEqual([ledgerMs(newest.timeMs)]);
    expect(paying.part.port.demands).toBe(1);
  });

  it('should make no pass for an amount when no newer block exists', async () => {
    const paying = await payingWallet({ ageMs: 0 });
    const error = await failureOf(pay(paying, chainNow(paying) + HOUR_MS));
    expect(error.name).toContain('Wallet.InsufficientFunds');
    expect(paying.part.port.demands).toBe(0);
  });

  it('should make no second pass for an amount within the retry time', async () => {
    const world = await startWorld({ options: { retrySeconds: 30 } });
    const part = await startDust(world);
    const paying: Paying = { world, part, block: world.chain.last };
    part.port.give(part.ledger.pass(later(world, MINUTE_MS)));
    await until(part.isSynced);
    answerDemand(paying);

    later(world, MINUTE_MS);
    const first = await failureOf(pay(paying, chainNow(paying) + HOUR_MS));
    later(world, MINUTE_MS);
    const second = await failureOf(pay(paying, chainNow(paying) + HOUR_MS));
    expect([first.name, second.name].every((name) => name.includes('Wallet.InsufficientFunds'))).toBe(true);
    expect(part.port.demands).toBe(1);
  });

  it('should say why when the pass it needs fails, and leave the wallet free to pay later', async () => {
    const paying = await payingWallet();
    const { world, part } = paying;
    part.port.onDemand = () => part.port.fail(new Error('the private call was refused'));
    later(world, 2 * HOUR_MS);
    const error = await failureOf(pay(paying, chainNow(paying) + 2 * HOUR_MS));
    expect(error.message).toBe('the private call was refused');

    answerDemand(paying);
    expect(await pay(paying, chainNow(paying) + 2 * HOUR_MS)).toEqual([ledgerMs(chainNow(paying))]);
  });
});

describe('Dust fees at the same time', () => {
  it('should be built one after another, each with a coin of its own', async () => {
    const paying = await payingWallet({ nights: 2 });
    const ttl = chainNow(paying) + HOUR_MS;
    await Promise.all([pay(paying, ttl), pay(paying, ttl)]);
    const pending = await eventually(
      () => paying.part.core().pendingDust,
      ({ length }) => length === 2,
    );
    expect(new Set(pending.map(({ nullifier }) => nullifier)).size).toBe(2);
  });
});

describe('two Dust fees whose amount falls short at the held time', () => {
  it('should both be built at the one new pass', async () => {
    const paying = await payingWallet({ nights: 2, ageMs: 0, options: { retrySeconds: 30 } });
    answerDemand(paying);
    const newest = later(paying.world, HOUR_MS);
    const ttl = chainNow(paying) + HOUR_MS;
    expect(await Promise.all([pay(paying, ttl), pay(paying, ttl)])).toEqual([
      [ledgerMs(newest.timeMs)],
      [ledgerMs(newest.timeMs)],
    ]);
    expect(paying.part.port.demands).toBe(1);
  });
});

describe('a Dust wallet synchronized by hand', () => {
  it('should make the pass a fee needs by itself', async () => {
    const paying = await payingWallet({
      start: async (world) => {
        const part = await startDust(world, { isIdle: true });
        const block = world.chain.last;
        part.port.give(part.ledger.pass(block));
        await part.wallet.stepSync(DUST_KEYS);
        const step = setInterval(() => void part.wallet.stepSync(DUST_KEYS).catch(() => undefined), 50);
        await until(part.isSynced);
        setTimeout(() => clearInterval(step), 400);
        return part;
      },
    });
    await aWhile(500);
    answerDemand(paying);
    const newest = later(paying.world, 2 * HOUR_MS);
    expect(await pay(paying, chainNow(paying) + 2 * HOUR_MS)).toEqual([ledgerMs(newest.timeMs)]);
  });

  it('should refuse a fee that needs a pass when it was never synchronized', async () => {
    const world = await startWorld();
    const part = await startDust(world, { isIdle: true });
    const error = await failureOf(pay({ part }, world.chain.last.timeMs + HOUR_MS));
    expect(error).toMatchObject({ name: 'PassFailedError' });
  });
});
