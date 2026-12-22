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
import { dustCommitment } from '@midnightntwrk/ledger-v9';
import { afterEach, describe, expect, it } from 'vitest';
import type { DustPass, ShieldedPass } from '../../../src/private/types.js';
import { BuiltSpends } from '../../../src/wiring/history/built-spends.js';
import { TransactionDirectory } from '../../../src/wiring/history/directory.js';
import { DustHistory } from '../../../src/wiring/history/dust-history.js';
import { ShieldedHistory } from '../../../src/wiring/history/shielded-history.js';
import { hash32, StandInChain } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { OTHER } from '../../unshielded/setup.js';
import { DustLedger } from '../support/dust.js';
import { PLENTY } from '../support/paying.js';
import { ShieldedLedger } from '../support/shielded.js';
import { SEED, startWorld, stopAll, tx } from '../support/world.js';

afterEach(stopAll);

const { signal } = new AbortController();

/** A chain whose blocks are all of one day, whatever the time of the test. */
const oneDay = () => new StandInChain({ timeMs: Date.UTC(2026, 10, 1, 1) });

describe('the shielded history while it reads', () => {
  const started = async () => {
    const world = await startWorld({ chain: oneDay() });
    const ledger = new ShieldedLedger(SEED, world.chain.at(0).timeMs);
    const history = new ShieldedHistory(world.connection, new TransactionDirectory());
    history.passed(ledger.pass(world.standIn.append()));
    return { world, ledger, history };
  };

  it('should keep a coin of a pass applied during the read of its day, and name its transaction next', async () => {
    const { world, ledger, history } = await started();
    ledger.receive(5n);
    history.passed(ledger.pass(world.standIn.append({ transactions: [tx('without the output')] })));
    const answered = Promise.withResolvers<void>();
    world.standIn.umbradb.fault('/chain/block', { kind: 'slow', until: answered.promise }, 1);
    const asked = world.asked('/chain/block').length;
    const reading = history.tie(signal);
    await until(() => world.asked('/chain/block').length > asked);

    const late = world.standIn.append({ transactions: [tx('late', { zswapOutputs: [ledger.receive(7n)] })] });
    history.passed(ledger.pass(late));
    answered.resolve();
    await reading;
    expect(world.lines.filter((line) => line.includes('movements'))).toEqual([
      'shielded: 1 movements get no history entry: no block read holds them',
    ]);

    await history.tie(signal);
    expect(history.next()?.changes.map(({ source }) => source)).toEqual([hash32('late')]);
  });

  it('should still owe a coin tied to a transaction whose change was given without it', async () => {
    const { world, ledger, history } = await started();
    const zswapOutputs = [ledger.receive(5n), ledger.receive(7n)];
    const block = world.standIn.append({ transactions: [tx('both', { zswapOutputs })] });
    const whole = ledger.pass(block);
    // The record of the second coin is read by the next pass.
    history.passed({ ...whole, coins: whole.coins.slice(0, 1), complete: false } satisfies ShieldedPass);
    await history.tie(signal);
    const values = () =>
      history.next()?.changes.flatMap(({ receivedCoins }) => receivedCoins.map(({ value }) => value));
    expect(values()).toEqual([5n]);

    history.passed(ledger.pass(world.standIn.append()));
    await history.tie(signal);
    history.given();
    await history.tie(signal);
    expect(values()).toEqual([7n]);
    history.given();
    expect(history.save().owed).toEqual([]);
  });
});

describe('the Dust history while it reads', () => {
  const started = async () => {
    const world = await startWorld();
    const ledger = new DustLedger(SEED);
    const directory = new TransactionDirectory();
    /** A history in which the wallet built a transaction that spends its first Dust. */
    const historyOf = (commitments: readonly bigint[]) => {
      const identifiers = [hash32('identifier of paid')];
      const built = new BuiltSpends([{ commitments, identifiers, untilMs: Number.MAX_SAFE_INTEGER }]);
      return new DustHistory(world.connection, directory, built, () => ledger.key.publicKey);
    };
    const night = (label: string) => ledger.night(label, PLENTY, world.chain.last.timeMs, OTHER);
    return { world, ledger, directory, historyOf, night };
  };

  it('should give an arrival once, when it was given during the lookup of another transaction', async () => {
    const { world, ledger, historyOf, night } = await started();
    night('older');
    const { created } = ledger.spend(0, 1n, new Date(world.chain.last.timeMs), 1);
    const history = historyOf([dustCommitment(ledger.qualified(created))]);
    const arrives = world.standIn.append({ transactions: [tx('arrives', { created: [night('arrives')] })] });
    const all = ledger.pass(arrives);
    history.passed({ ...all, chains: all.chains.slice(1) } satisfies DustPass);
    await history.tie(signal);
    expect(history.next()?.changes.map(({ source }) => source)).toEqual([hash32('arrives')]);

    world.standIn.append({ transactions: [tx('paid')] });
    history.passed(all);
    const answered = Promise.withResolvers<void>();
    world.standIn.umbradb.fault('/chain/transaction', { kind: 'slow', until: answered.promise });
    const looking = history.tie(signal);
    await until(() => world.asked('/chain/transaction').length > 0);
    history.given();
    answered.resolve();
    await looking;
    expect(history.next()?.changes.map(({ source }) => source)).toEqual([hash32('paid')]);
  });

  it('should still owe an arrival tied to a transaction whose change was given without it', async () => {
    const { world, ledger, directory, historyOf, night } = await started();
    const history = historyOf([]);
    const { height } = world.chain.last;
    const created = [night('one'), night('two')];
    const all = ledger.pass(world.standIn.append({ transactions: [tx('both', { created })] }));
    history.passed({ ...all, chains: all.chains.slice(0, 1) } satisfies DustPass);
    await history.tie(signal);
    const received = () =>
      history.next()?.changes.flatMap(({ receivedUtxos }) => receivedUtxos.map(({ mtIndex }) => mtIndex));
    expect(received()).toEqual([0n]);

    history.passed(all);
    await history.tie(signal);
    history.given();
    await history.tie(signal);
    expect(received()).toEqual([1n]);
    expect(directory.details(hash32('both'))?.block.height).toBe(height + 1);
  });

  it('should know the chains of the last pass, and no other', async () => {
    const { world, ledger, historyOf, night } = await started();
    const history = historyOf([]);
    night('one');
    night('two');
    const all = ledger.pass(world.standIn.append());
    history.passed(all);
    expect(history.save().chains).toEqual([0, 1]);
    history.passed({ ...all, chains: all.chains.slice(1) } satisfies DustPass);
    expect(history.save().chains).toEqual([1]);
  });
});
