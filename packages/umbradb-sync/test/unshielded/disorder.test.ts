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
import { afterEach, expect, it, vi } from 'vitest';
import { hash32, onlyLoopback, refusal, type StandInUnshielded } from '../standin/index.js';
import { until } from '../umbradb/setup.js';
import { changesReads, coinsOn, hideFailures, OTHER, pays, type Started, startWallet, startWith } from './setup.js';

onlyLoopback();

let started: Started | undefined;

afterEach(async () => {
  for (const stop of started?.stops ?? []) await stop();
  await started?.standIn.close();
  vi.restoreAllMocks();
});

/** The same numbers in [0, 1) for the same seed. */
const numbersOf = (seed: number): (() => number) => {
  const state = { at: seed };
  return () => {
    state.at = (state.at * 48_271) % 2_147_483_647;
    return state.at / 2_147_483_647;
  };
};

it.each([1, 2, 3, 4])(
  'loses and repeats no transaction while frames, sockets and answers fail (seed %i)',
  async (seed) => {
    const printed = hideFailures();
    const next = numbersOf(seed * 7_919);
    const standIn = await startWith();
    started = { standIn, stops: [] };
    const { sockets } = standIn.umbradb;
    const running = await startWallet(started);
    await until(() => running.isSynced() && running.connection.topics.connected);
    const unspent: StandInUnshielded[] = [];
    const labels: string[] = [];

    /** A transaction that pays the wallet, spends one of its outputs, or both, or is another wallet's. */
    const transaction = (label: string) => {
      if (next() < 0.2) return pays(label, [1n], { owner: OTHER });
      const spent = next() < 0.5 ? unspent.splice(Math.floor(next() * unspent.length), 1) : [];
      const paid = pays(label, next() < 0.7 || spent.length === 0 ? [BigInt(labels.length + 1), 5n] : [], { spent });
      unspent.push(...(paid.created ?? []));
      labels.push(label);
      return paid;
    };
    const disorders = [
      () => sockets.cut(),
      () => void (sockets.skipFrames = 1 + Math.floor(next() * 2)),
      () => void standIn.umbradb.fault('/unshielded/changes', { kind: 'slow', until: 20 }, 1),
      () => void standIn.umbradb.fault(/changes|blocks/, { kind: 'answer', answer: refusal(503, 'not-ready') }, 1),
      () => void standIn.umbradb.fault(/changes|blocks/, { kind: 'cut' }, 1),
    ];

    for (let height = 1; height <= 80; height += 1) {
      if (next() < 0.25) disorders[Math.floor(next() * disorders.length)]?.();
      if (height === 40) sockets.skipFrames = 1;
      const count = Math.floor(next() * 4);
      standIn.append({ transactions: Array.from({ length: count }, (_, at) => transaction(`${height} ${at}`)) });
      if (next() < 0.5) await new Promise((resolve) => setTimeout(resolve, next() * 15));
    }

    await until(() => running.isSynced() && running.coins().join() === coinsOn(standIn).join());
    await vi.waitFor(async () => expect(await running.history()).toHaveLength(labels.length));
    expect((await running.history()).map(({ hash }) => hash).sort()).toEqual(labels.map(hash32).sort());
    // The SDK prints a refused update: one that goes back, or spends what the wallet does not hold.
    expect(printed()).toEqual([]);
    expect(changesReads(standIn)).toBeGreaterThan(0);
  },
);
