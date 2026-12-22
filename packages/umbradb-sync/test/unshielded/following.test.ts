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
import { IndexerLiveness } from '@midnightntwrk/wallet-sdk-abstractions';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectError } from '../../src/wiring/types.js';
import { hash32, onlyLoopback } from '../standin/index.js';
import { until } from '../umbradb/setup.js';
import {
  blocksRead,
  changesReads,
  coinsOn,
  hideFailures,
  OTHER,
  outputsOf,
  OWN,
  pays,
  type Running,
  type Started,
  startWallet,
  startWith,
} from './setup.js';

onlyLoopback();

describe('a wallet that follows the chain', () => {
  let started: Started;
  let failures: () => readonly string[];

  const synced = async (...given: Parameters<typeof startWallet> extends [Started, ...infer Rest] ? Rest : never) => {
    const running = await startWallet(started, ...given);
    await until(() => running.isSynced() && running.connection.topics.connected);
    return running;
  };
  /** Waits until the wallet holds what the chain says, and has every session transaction in its history, once. */
  const holdsChain = async (running: Running, labels: readonly string[]): Promise<void> => {
    await until(() => running.isSynced() && running.coins().join() === coinsOn(started.standIn).join());
    await vi.waitFor(async () =>
      expect((await running.history()).map(({ hash }) => hash).sort()).toEqual(labels.map(hash32).sort()),
    );
  };

  beforeEach(async () => {
    failures = hideFailures();
    started = { standIn: await startWith(), stops: [] };
    started.standIn.append({ transactions: [pays('before', [50n, 60n])] });
  });

  afterEach(async () => {
    for (const stop of started.stops) await stop();
    await started.standIn.close();
    vi.restoreAllMocks();
  });

  it('applies each frame, with the transactions of the followed blocks', async () => {
    const running = await synced();
    const { standIn } = started;

    standIn.append({
      transactions: [pays('theirs', [1n], { owner: OTHER }), pays('in', [5n], { registeredForDustGeneration: true })],
    });
    standIn.append();
    standIn.append({ transactions: [pays('out', [1n], { spent: outputsOf('before', [50n]), outcome: 'partial' })] });
    await holdsChain(running, ['in', 'out']);

    const [entry] = (await running.history()).filter(({ hash }) => hash === hash32('out'));
    expect(entry).toMatchObject({
      status: 'PARTIAL_SUCCESS',
      identifiers: [hash32('identifier of out')],
      lifecycle: { finalizedBlock: { hash: standIn.umbradb.chain.at(4).hash, height: 4 } },
      unshielded: { id: 4 * 2 ** 20 + 1, spentUtxos: [{ value: 50n, owner: OWN }] },
    });
    expect(blocksRead(standIn)).toEqual(['0']);
    expect(changesReads(standIn)).toBe(0);
  });

  it('applies a block that spends what it created', async () => {
    const running = await synced();
    started.standIn.append({
      transactions: [pays('in', [5n, 6n]), pays('on', [4n], { spent: outputsOf('in', [5n]) })],
    });
    await holdsChain(running, ['in', 'on']);
  });

  it.each([
    ['a skipped frame', () => void (started.standIn.umbradb.sockets.skipFrames = 2)],
    ['a cut socket', () => started.standIn.umbradb.sockets.cut()],
  ])('reads over HTTP after %s, each transaction once', async (_what, happen) => {
    const running = await synced();
    started.standIn.append({ transactions: [pays('in', [5n, 6n])] });
    await until(() => running.coins().length === 4);

    happen();
    started.standIn.append({ transactions: [pays('missed', [7n], { spent: outputsOf('in', [5n]) })] });
    started.standIn.append({ transactions: [pays('missed too', [8n]), pays('and this', [9n])] });
    started.standIn.append();
    await holdsChain(running, ['in', 'missed', 'missed too', 'and this']);

    expect(failures()).toEqual([]);
  });

  it('applies frames that came during a gap read once, whether the read held them or not', async () => {
    const running = await synced();
    const { standIn } = started;
    let answer = (): void => undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    standIn.umbradb.fault('/unshielded/changes', { kind: 'slow', until: held }, 1);

    standIn.umbradb.sockets.skipFrames = 1;
    standIn.append({ transactions: [pays('missed', [7n])] });
    standIn.append({ transactions: [pays('shows the gap', [8n])] });
    // Committed before the read arrives: the read holds them, and their frames wait behind it.
    standIn.append({ transactions: [pays('in the read', [3n])] });
    standIn.append({ transactions: [pays('in it too', [4n])] });
    await until(() => changesReads(standIn) > 0);
    standIn.append({ transactions: [pays('during', [9n], { spent: outputsOf('missed', [7n]) })] });
    standIn.append({ transactions: [pays('during too', [10n])] });
    answer();
    await holdsChain(running, ['missed', 'shows the gap', 'in the read', 'in it too', 'during', 'during too']);

    expect(changesReads(standIn)).toBe(1);
    expect(failures()).toEqual([]);
  });

  it('reads a block with more than 256 changes over HTTP, page by page', async () => {
    const running = await synced();
    started.standIn.umbradb.limits.pageRows = 100;
    const values = Array.from({ length: 257 }, (_, at) => BigInt(at + 1));
    started.standIn.append({ transactions: [pays('many', values)] });
    await holdsChain(running, ['many']);

    expect(running.coins()).toHaveLength(259);
  });

  it('reads over HTTP when a frame spends an output it does not hold', async () => {
    const running = await synced();
    const { standIn } = started;
    // The frame of block 2 says nothing of the output that block 3 spends.
    standIn.umbradb.sockets.skipFrames = 1;
    standIn.append({ transactions: [pays('untold', [7n])] });
    const { hash } = standIn.umbradb.chain.at(2);
    standIn.umbradb.sockets.sendText(JSON.stringify({ type: 'height', height: '2', hash: `0x${hash}`, messages: [] }));
    standIn.append({ transactions: [pays('spends it', [6n], { spent: outputsOf('untold', [7n]) })] });
    await holdsChain(running, ['untold', 'spends it']);
  });

  it('reads over HTTP when a frame does not know a registration', async () => {
    const running = await synced();
    started.standIn.umbradb.fault('/unshielded/changes', {
      kind: 'edit',
      edit: (text) => text.replace('"registeredForDustGeneration":null', '"registeredForDustGeneration":true'),
    });
    started.standIn.append({ transactions: [pays('in', [5n], { registeredForDustGeneration: null })] });
    await until(() => running.coins().length === 3);

    expect(running.coins().filter((coin) => coin.endsWith('true'))).toHaveLength(1);
  });

  it('reads over HTTP when nothing comes for a while', async () => {
    const running = await synced({}, { timing: { unshieldedQuietMs: 100 } });
    started.standIn.umbradb.sockets.silent = true;
    started.standIn.append({ transactions: [pays('in', [5n])] });
    await holdsChain(running, ['in']);
  });

  it('refuses a change whose transaction failed', async () => {
    const running = await synced();
    started.standIn.append({ transactions: [pays('contradiction', [5n], { outcome: 'failure' })] });
    await until(() => running.failedReads().length > 0);

    expect(running.coins()).toHaveLength(2);
    expect(running.isSynced()).toBe(false);
  });

  it('gives nothing while its gate is held, and all of it afterwards', async () => {
    const running = await synced();
    const before = running.coins();
    const saving = await Effect.runPromise(Scope.make());
    await Effect.runPromise(Scope.extend(running.gate.hold, saving));
    started.standIn.append({ transactions: [pays('in', [5n])] });
    started.standIn.append({ transactions: [pays('in too', [6n])] });
    await until(() => running.connection.blocks.height === 3);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(running.coins()).toEqual(before);

    await Effect.runPromise(Scope.close(saving, Exit.void));
    await holdsChain(running, ['in', 'in too']);
  });

  it('writes no history when it is off, and holds the same', async () => {
    const running = await synced({ history: false });
    started.standIn.append({ transactions: [pays('in', [5n], { spent: outputsOf('before', [50n]) })] });
    await until(() => running.coins().join() === coinsOn(started.standIn).join());

    expect(await running.history()).toEqual([]);
  });

  describe('reads synced', () => {
    const verdict = (running: Running) => running.state().progress.indexerLiveness;
    const isUnknown = (running: Running) => () => IndexerLiveness.isUnknown(verdict(running)) && !running.isSynced();

    it('not while UmbraDB is away, and again, with what it missed, once it is back', async () => {
      // Only the failed read says so: the last good one stays fresh for as long as the test runs.
      const running = await synced({}, { timing: { silenceMs: 60_000 } });
      void started.standIn.umbradb.down();
      await until(isUnknown(running));

      started.standIn.append({ transactions: [pays('in', [5n])] });
      await started.standIn.umbradb.up();
      await holdsChain(running, ['in']);
    }, 15_000);

    it('not while the node is away, and again once it is back', async () => {
      const running = await synced();
      void started.standIn.node.down();
      await until(isUnknown(running));

      await started.standIn.node.up();
      await until(running.isSynced);
    });

    it('not while the node does not answer', async () => {
      const running = await synced({}, { timing: { silenceMs: 1_000, requestMs: 60_000 } });
      started.standIn.node.fault(/./, { kind: 'slow', until: 3_000 });
      await until(isUnknown(running), 2_500);
    });

    it('not while a read does not answer', async () => {
      const running = await synced({}, { timing: { silenceMs: 1_000, unshieldedQuietMs: 100, requestMs: 60_000 } });
      started.standIn.umbradb.sockets.silent = true;
      started.standIn.umbradb.fault('/unshielded/changes', { kind: 'slow', until: 3_000 });
      await until(isUnknown(running), 2_500);
    });

    it('not while UmbraDB is further behind the node than maxBehindBlocks', async () => {
      const running = await synced({ maxBehindBlocks: 2 });
      started.standIn.node.finalizedHeight = 3;
      await until(() => IndexerLiveness.isInSync(verdict(running)));
      expect(running.isSynced()).toBe(true);

      started.standIn.node.finalizedHeight = 4;
      await until(() => IndexerLiveness.isBehind(verdict(running)));
      expect(running.isSynced()).toBe(false);
    });

    it('not once the connection closed', async () => {
      const running = await synced();
      await running.connection.close();
      await until(isUnknown(running));
      expect(failures()).toEqual([]);
    });

    it('not once the connection ended', async () => {
      const running = await synced();
      running.connection.end(new ConnectError('wrong-chain', 'the chain changed'));
      await until(isUnknown(running));
      expect(running.state().progress.isConnected).toBe(false);
    });
  });
});
