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
/** The service by itself, its updates folded into a wallet by the SDK's own capability. */
import { IndexerLiveness, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { CoreWallet, Sync } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { Effect, Either, HashMap, Stream } from 'effect';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { indexerPlaceholder } from '../../src/wiring/placeholder.js';
import type { SyncUpdate } from '../../src/wiring/unshielded/movements.js';
import { makeUnshieldedSync } from '../../src/wiring/unshielded/sync.js';
import { hash32, onlyLoopback } from '../standin/index.js';
import { until } from '../umbradb/setup.js';
import { connectTo, outputsOf, pays, publicKey, type Started, startWith } from './setup.js';

onlyLoopback();

let started: Started;

beforeEach(async () => {
  started = { standIn: await startWith(), stops: [] };
});

afterEach(async () => {
  for (const stop of started.stops) await stop();
  await started.standIn.close();
});

it('goes on in a block it holds a part of', async () => {
  const { standIn } = started;
  standIn.append({ transactions: [pays('a', [1n]), pays('b', [2n])] });
  const connection = await connectTo(started);
  const half = apply(empty, await untilTransaction('a', makeUnshieldedSync(connection, true).updates(empty)));
  expect(coins(half)).toEqual([1n]);
  const given = await untilTransaction('b', makeUnshieldedSync(connection, true).updates(half));

  expect(
    given.map((update) => (update.type === 'UnshieldedTransaction' ? update.transaction.hash : update.type)),
  ).toEqual(['UnshieldedTransactionsProgress', hash32('b')]);
  expect(coins(apply(half, given))).toEqual([1n, 2n]);
});

it('a failure between two transactions of a block loses and repeats neither', async () => {
  const { standIn } = started;
  standIn.append({ transactions: [pays('before', [50n])] });
  const connection = await connectTo(started);
  const sync = makeUnshieldedSync(connection, true);
  const synced = apply(empty, await untilTransaction('before', sync.updates(empty)));

  // The stream is let go after the first transaction of the frame's two.
  const following = untilTransaction('a', sync.updates(synced));
  await until(() => connection.topics.connected);
  standIn.append({
    transactions: [
      pays('a', [1n], { spent: outputsOf('before', [50n]) }),
      pays('b', [2n], { spent: outputsOf('a', [1n]) }),
    ],
  });
  const half = apply(synced, await following);
  expect(coins(half)).toEqual([1n]);

  const whole = apply(half, await untilTransaction('b', sync.updates(half)));
  expect(coins(whole)).toEqual([2n]);
  expect(whole.progress.appliedId).toBe(BigInt(2 * 2 ** 20 + 2));
});

it.each(['a read over HTTP', 'a frame'])(
  'never lets the wallet read synced between the transactions of %s',
  async (what) => {
    const { standIn } = started;
    const connection = await connectTo(started);
    const inSync: SyncUpdate = {
      type: 'IndexerLiveness',
      verdict: IndexerLiveness.InSync({ indexerHeight: 1n, finalizedHeight: 1n }),
    };
    const block = { transactions: [pays('a', [1n]), pays('b', [2n]), pays('c', [3n])] };
    if (what !== 'a frame') standIn.append(block);
    let isRead = false;
    const reading = makeUnshieldedSync(connection, true)
      .updates(empty)
      .pipe(Stream.tap(() => Effect.sync(() => (isRead = true))));
    const given = untilTransaction('c', reading);
    if (what === 'a frame') {
      await until(() => isRead && connection.topics.connected);
      standIn.append(block);
    }

    const updates = [inSync, ...(await given)];
    const states = updates.map((_, at) => apply(empty, updates.slice(0, at + 1)));
    const synced = states.filter(({ progress }) => progress.isStrictlyComplete());
    expect(states.map(coins)).toContainEqual([1n, 2n]);
    expect(synced.map(coins).filter((held) => held.length > 0)).toEqual([[1n, 2n, 3n]]);
  },
);

it('counts changes as read once the wallet took the last of them', async () => {
  const { standIn } = started;
  standIn.append({ transactions: [pays('a', [1n]), pays('b', [2n])] });
  const sync = makeUnshieldedSync(await connectTo(started), false);
  const verdicts: string[] = [];
  const watch = Stream.runForEach(sync.livenessUpdates(empty), (update) =>
    Effect.sync(() => void verdicts.push(update.type === 'IndexerLiveness' ? update.verdict._tag : update.type)),
  );

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(watch);
        const pull = yield* Stream.toPull(sync.updates(empty));
        const given = yield* pull;
        expect(Array.from(given, ({ type }) => type)).toEqual([
          'UnshieldedTransactionsProgress',
          'UnshieldedTransaction',
          'UnshieldedTransaction',
        ]);
        // The wallet takes its time, and the node's head is known meanwhile.
        yield* Effect.sleep(200);
        expect(verdicts).toEqual(['Unknown']);

        yield* Effect.forkScoped(pull);
        yield* Effect.promise(() => until(() => verdicts.at(-1) === 'InSync'));
      }),
    ),
  );
});

const empty = CoreWallet.withProtocolVersion(
  CoreWallet.init(publicKey, 'undeployed'),
  ProtocolVersion.V9NativeForkVersion,
);
const capability = Sync.makeDefaultSyncCapability({ indexerClientConnection: indexerPlaceholder }, () => {
  throw new Error('the default capability asks for no context');
});

/** The updates up to a transaction's, then the stream is let go. */
const untilTransaction = async (
  label: string,
  updates: ReturnType<ReturnType<typeof makeUnshieldedSync>['updates']>,
): Promise<readonly SyncUpdate[]> =>
  Array.from(
    await updates.pipe(
      Stream.takeUntil(
        (update) => update.type === 'UnshieldedTransaction' && update.transaction.hash === hash32(label),
      ),
      Stream.runCollect,
      Effect.scoped,
      Effect.runPromise,
    ),
  );

const apply = (wallet: CoreWallet, updates: readonly SyncUpdate[]): CoreWallet =>
  updates.reduce(
    (state, update) =>
      Either.getOrThrow(
        capability.applyUpdate(
          state,
          update,
          ProtocolVersion.makeRange(ProtocolVersion.V9NativeForkVersion, ProtocolVersion.MaxSupportedVersion),
        ),
      ),
    wallet,
  );

const coins = ({ state }: CoreWallet): readonly bigint[] =>
  HashMap.toValues(state.availableUtxos)
    .map(({ utxo }) => utxo.value)
    .sort((a, b) => Number(a - b));
