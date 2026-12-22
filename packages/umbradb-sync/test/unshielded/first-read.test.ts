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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hash32, onlyLoopback, StandInChain } from '../standin/index.js';
import { until } from '../umbradb/setup.js';
import {
  blocksRead,
  coinsOn,
  hideFailures,
  OTHER,
  outputsOf,
  pays,
  type Started,
  startWallet,
  startWith,
} from './setup.js';
import { ledgerMs } from '../standin/chain.js';

onlyLoopback();

describe('the first read of a wallet', () => {
  let started: Started;
  let failures: () => readonly string[];

  /** Three blocks that touch the wallet, one with two of its transactions, and block 0's first transaction. */
  const chainWithHistory = (): StandInChain => {
    const chain = new StandInChain({ transactions: [pays('genesis', [7n])] });
    chain.append({ transactions: [pays('theirs', [1n], { owner: OTHER }), pays('a', [10n, 20n])] });
    chain.append({
      transactions: [
        pays('b', [5n], { spent: outputsOf('a', [10n]) }),
        pays('c', [3n], { spent: outputsOf('b', [5n]), outcome: 'partial', registeredForDustGeneration: true }),
      ],
    });
    chain.append();
    chain.append({ transactions: [pays('d', [100n], { tokenType: hash32('a token') })] });
    return chain;
  };

  beforeEach(async () => {
    failures = hideFailures();
    started = { standIn: await startWith(chainWithHistory()), stops: [] };
  });

  afterEach(async () => {
    for (const stop of started.stops) await stop();
    await started.standIn.close();
    vi.restoreAllMocks();
  });

  it('holds every unspent output, block 0’s first transaction included', async () => {
    const running = await startWallet(started);
    await until(running.isSynced);

    expect(running.coins()).toEqual(coinsOn(started.standIn));
    expect(running.coins()).toHaveLength(4);
    expect(running.state().balances).toEqual({ ['00'.repeat(32)]: 30n, [hash32('a token')]: 100n });
    const times = running.state().totalCoins.map(({ meta }) => meta.ctime.getTime());
    expect(times).toContain(ledgerMs(started.standIn.umbradb.chain.at(0).timeMs));
    expect(times.filter((time) => time % 1000 !== 0)).toEqual([]);
    expect(running.state().progress.appliedId).toBe(BigInt(4 * 2 ** 20 + 1));
  });

  it('is given at once, whatever the socket does', async () => {
    started.standIn.umbradb.sockets.silent = true;
    started.standIn.umbradb.limits.pageRows = 1;
    const running = await startWallet(started, {}, { timing: { unshieldedQuietMs: 60_000, silenceMs: 60_000 } });
    await until(running.isSynced);

    expect(running.connection.topics.connected).toBe(false);
    expect(running.coins()).toEqual(coinsOn(started.standIn));
  });

  it('reads no block and writes no entry of what was before the session', async () => {
    const running = await startWallet(started);
    await until(running.isSynced);

    expect(blocksRead(started.standIn)).toEqual(['0']);
    expect(await running.history()).toEqual([]);
    expect(await running.wallet.serializeState()).not.toContain('before-session');
  });

  it('with historyBeforeSession reads each block once and writes an entry a transaction', async () => {
    const { chain } = started.standIn.umbradb;
    const running = await startWallet(started, { historyBeforeSession: true });
    await until(running.isSynced);
    const labels = ['genesis', 'a', 'b', 'c', 'd'];
    await vi.waitFor(async () => expect(await running.history()).toHaveLength(labels.length));

    // `connect` read block 0 for the genesis hash, and the connection follows blocks from the newest, 4, on.
    expect([...blocksRead(started.standIn)].sort()).toEqual(['0', '0', '1', '2']);
    const entries = await running.history();
    expect(entries.map(({ hash }) => hash).sort()).toEqual(labels.map(hash32).sort());
    expect(entries.find(({ hash }) => hash === hash32('c'))).toMatchObject({
      status: 'PARTIAL_SUCCESS',
      identifiers: [hash32('identifier of c')],
      protocolVersion: 2_001_100,
      lifecycle: { finalizedBlock: { hash: chain.at(2).hash, height: 2, timestamp: new Date(chain.at(2).timeMs) } },
      unshielded: {
        id: 2 * 2 ** 20 + 2,
        createdUtxos: [{ value: 3n, outputIndex: 0 }],
        spentUtxos: [{ value: 5n, intentHash: hash32('intent of b') }],
      },
    });
    expect(running.coins()).toEqual(coinsOn(started.standIn));
  });

  describe('with a NIGHT output whose registration is unknown', () => {
    const unknown = { registeredForDustGeneration: null };

    it('does not read synced while the output is held, and does once it is known', async () => {
      started.standIn.append({ transactions: [pays('unknown', [9n], unknown)] });
      const running = await startWallet(started);
      await until(() => running.failedReads().length > 0);
      expect(running.coins()).toEqual([]);
      expect(running.isSynced()).toBe(false);

      started.standIn.umbradb.fault(/^\/unshielded\//, {
        kind: 'edit',
        edit: (text) => text.replaceAll('"registeredForDustGeneration":null', '"registeredForDustGeneration":true'),
      });
      await until(running.isSynced);
      expect(running.coins()).toContain(`${hash32('intent of unknown')}#0 9 ${'00'.repeat(32)} true`);
    });

    it('takes one that is spent, and one of another token', async () => {
      started.standIn.append({
        transactions: [
          pays('spent', [9n], unknown),
          pays('token', [4n], { ...unknown, tokenType: hash32('a token') }),
          pays('after', [2n], { spent: outputsOf('spent', [9n]) }),
        ],
      });
      const running = await startWallet(started);
      await until(running.isSynced);

      expect(running.coins()).toEqual(coinsOn(started.standIn));
    });
  });

  it('refuses a row with half a spend, and applies nothing of the read', async () => {
    started.standIn.umbradb.fault('/unshielded/outputs', {
      kind: 'edit',
      edit: (text) => text.replace(/"spentTxIndex":\d+/, '"spentTxIndex":null'),
    });
    const running = await startWallet(started);
    await until(() => running.failedReads().length > 0);

    expect(running.state().progress.appliedId).toBe(0n);
    expect(running.isSynced()).toBe(false);
    expect(failures()).toEqual([]);
  });

  it('refuses rows of another block than the one followed at their height', async () => {
    const { umbradb } = started.standIn;
    umbradb.fault(
      '/unshielded/outputs',
      { kind: 'edit', edit: (text) => text.replaceAll(umbradb.chain.last.hash, hash32('another block')) },
      1,
    );
    const running = await startWallet(started);
    await until(running.isSynced);

    expect(running.failedReads()).toHaveLength(1);
    expect(running.failedReads()[0]).toContain('another block 4 than the one followed');
    expect(running.coins()).toEqual(coinsOn(started.standIn));
  });
});
