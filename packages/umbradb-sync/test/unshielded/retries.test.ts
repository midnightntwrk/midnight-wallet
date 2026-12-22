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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { endOf } from '../connect/process.js';
import { onlyLoopback, refusal } from '../standin/index.js';
import { until } from '../umbradb/setup.js';
import { coinsOn, hideFailures, pays, type Running, type Started, startWallet, startWith } from './setup.js';

onlyLoopback();

let started: Started;
let failures: () => readonly string[];

/** Until the fault is ended: no read of the changes holds. */
const notReady = { kind: 'answer', answer: refusal(503, 'not-ready') } as const;
const waitsOf = (running: Running): readonly number[] =>
  running.failedReads().map((line) => Number(/again in (\d+) ms/.exec(line)?.[1]));

beforeEach(async () => {
  failures = hideFailures();
  started = { standIn: await startWith(), stops: [] };
  started.standIn.append({ transactions: [pays('before', [50n])] });
});

afterEach(async () => {
  for (const stop of started.stops) await stop();
  await started.standIn.close();
  vi.restoreAllMocks();
});

it('reads again after waits that double up to a limit, and does not leave it to the SDK', async () => {
  const mend = started.standIn.umbradb.fault('/unshielded/outputs', notReady);
  const running = await startWallet(started, {}, { timing: { requestRetryMaxMs: 10, reconnectMaxMs: 60 } });
  await until(() => waitsOf(running).length === 6);
  expect(waitsOf(running)).toEqual([10, 20, 40, 60, 60, 60]);
  expect(running.isSynced()).toBe(false);

  mend();
  await until(running.isSynced);
  expect(running.coins()).toEqual(coinsOn(started.standIn));
  expect(failures()).toEqual([]);
});

it('reads again at once when the topics connect again', async () => {
  // The first wait is a minute; a request is sent again after 10 ms, and the socket opened again after 20.
  const timing = { requestRetryMs: 60_000, requestRetryMaxMs: 10, reconnectMaxMs: 60_000 };
  const running = await startWallet(started, {}, { timing });
  await until(() => running.isSynced() && running.connection.topics.connected);
  const mend = started.standIn.umbradb.fault('/unshielded/changes', notReady);
  started.standIn.umbradb.sockets.skipFrames = 1;
  started.standIn.append({ transactions: [pays('missed', [7n])] });
  started.standIn.append({ transactions: [pays('shows the gap', [8n])] });
  await until(() => waitsOf(running).length === 1);

  mend();
  started.standIn.umbradb.sockets.cut();
  await until(() => running.isSynced() && running.coins().join() === coinsOn(started.standIn).join());
  expect(waitsOf(running)).toEqual([60_000]);
});

it('leaves no timer, request or socket when the connection closes during the wait', async () => {
  started.standIn.umbradb.fault('/unshielded/outputs', notReady);
  const { code, said, lingeredMs } = await endOf(new URL('./close-while-waiting.ts', import.meta.url), started.standIn);

  expect(code, said).toBe(0);
  expect(lingeredMs).toBeLessThan(2_000);
});
