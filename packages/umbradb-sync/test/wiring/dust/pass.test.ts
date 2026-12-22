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
import { StandInChain } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { HOUR_MS, later, MINUTE_MS, type Paying, payingWallet } from '../support/paying.js';
import { ledgerTransaction, unbalanced } from '../support/wallets.js';
import { ledgerMs } from '../support/port.js';
import { aWhile, stopAll } from '../support/world.js';

const GRACE_MS = 3 * HOUR_MS;

afterEach(stopAll);

/** A wallet that spent Dust in a transaction which is not on chain yet. */
const spending = async (given: Parameters<typeof payingWallet>[0] = {}) => {
  const paying = await payingWallet(given);
  const { part, block } = paying;
  const ttl = new Date(block.timeMs + HOUR_MS);
  const { transaction } = await part.wallet.balanceTransactions([unbalanced(ttl)], ttl);
  await until(() => part.core().pendingDust.length === 1);
  return { ...paying, transaction: ledgerTransaction(transaction) };
};

const nextPass = async ({ world, part }: Paying, afterMs: number): Promise<void> => {
  const { length } = part.port.accepted;
  part.port.give(part.ledger.pass(later(world, afterMs)));
  await until(() => part.port.accepted.length === length + 1);
};

describe('a Dust pass', () => {
  it('should give the wallet the Dust of the pass, valued at its block', async () => {
    const { part, block } = await payingWallet({ nights: 2 });
    expect(part.state().totalCoins).toHaveLength(2);
    expect(part.core().state.syncTime.getTime()).toBe(ledgerMs(block.timeMs));
    expect(part.state().progress.highestIndex).toBe(BigInt(block.height));
    expect(part.state().balance(new Date(block.timeMs))).toBeGreaterThan(0n);
  });

  it('should be the only thing that moves the time and the height Dust is dated by', async () => {
    const { world, part, block } = await payingWallet();
    const { height } = later(world, HOUR_MS);
    part.port.follow({ reached: height });
    await until(() => part.state().progress.appliedIndex === BigInt(height));

    expect(part.isSynced()).toBe(true);
    expect(part.core().state.syncTime.getTime()).toBe(ledgerMs(block.timeMs));
    expect(part.state().progress.highestIndex).toBe(BigInt(block.height));
  });

  it('should leave the wallet as it was, not connected, when its state is not at the root', async () => {
    const { world, part, block } = await payingWallet();
    const pass = part.ledger.pass(later(world, MINUTE_MS));
    part.port.give({ ...pass, commitmentTree: { ...pass.commitmentTree, root: 'ab'.repeat(32) } });
    await until(() => part.port.rejected.length === 1);
    await until(() => !part.state().progress.isConnected);
    expect(part.core().state.syncTime.getTime()).toBe(ledgerMs(block.timeMs));
    expect(part.state().totalCoins).toHaveLength(1);
  });
});

describe('Dust reserved for a transaction', () => {
  it('should stay reserved over a pass, until its declared time and the grace period are past by chain time', async () => {
    const spent = await spending();
    const { part } = spent;
    expect(part.state().availableCoins).toHaveLength(0);

    await nextPass(spent, GRACE_MS - MINUTE_MS);
    expect(part.core().pendingDust).toHaveLength(1);
    expect(part.state().availableCoins).toHaveLength(0);

    await nextPass(spent, 2 * MINUTE_MS);
    expect(part.core().pendingDust).toHaveLength(0);
    expect(part.state().availableCoins).toHaveLength(1);
  });

  it('should not come free by the machine’s clock', async () => {
    // The chain is a month behind the machine, so every deadline on it is past by the clock.
    const chain = new StandInChain({ timeMs: Math.floor(Date.now() / 1000) * 1000 - 30 * 24 * HOUR_MS });
    const spent = await spending({ chain });
    await aWhile();
    await nextPass(spent, MINUTE_MS);
    expect(spent.part.core().pendingDust).toHaveLength(1);
  });

  it('should stay reserved while the pass does not know what became of its coin', async () => {
    const spent = await spending();
    const { part } = spent;
    part.ledger.unsettle(0);
    await nextPass(spent, MINUTE_MS);
    expect(part.state().totalCoins).toHaveLength(0);
    expect(part.core().pendingDust).toHaveLength(1);

    part.ledger.unsettle(0, true);
    await nextPass(spent, MINUTE_MS);
    expect(part.core().pendingDust).toHaveLength(1);
    expect(part.state().availableCoins).toHaveLength(0);
  });

  it('should end with the pass that confirms the spend, whose follow-up coin is free', async () => {
    const spent = await spending();
    const { world, part, transaction } = spent;
    const block = later(world, MINUTE_MS);
    part.ledger.confirm(transaction, block.height);
    part.port.give(part.ledger.pass(block));
    await until(() => part.core().pendingDust.length === 0);
    expect(part.state().availableCoins).toHaveLength(1);
    expect(part.state().availableCoins[0]?.token.seq).toBe(1);
  });
});
