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
import { UnshieldedAddress } from '@midnightntwrk/wallet-sdk-address-format';
import { createKeystore } from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hash32, NIGHT, onlyLoopback } from '../standin/index.js';
import { until } from '../umbradb/setup.js';
import { blocksRead, changesReads, coinsOn, outputsOf, pays, type Started, startWallet, startWith } from './setup.js';

onlyLoopback();

let started: Started;

beforeEach(async () => {
  started = { standIn: await startWith(), stops: [] };
});

afterEach(async () => {
  for (const stop of started.stops) await stop();
  await started.standIn.close();
});

describe('a restored wallet', () => {
  it('goes on from its position, and settles what was pending with the real transaction', async () => {
    const { standIn } = started;
    standIn.append({ transactions: [pays('before', [50n, 60n])] });
    const first = await startWallet(started);
    await until(first.isSynced);
    const receiverAddress = createKeystore({ kind: 'schnorr', secret: new Uint8Array(32).fill(3) }, 'undeployed')
      .getBech32Address()
      .decode(UnshieldedAddress, 'undeployed');
    await first.wallet.transferTransaction([{ amount: 45n, type: NIGHT, receiverAddress }], hourAhead());
    await until(() => first.state().pendingCoins.length === 1);
    const pending = first.state().pendingCoins.map(({ utxo }) => utxo.value);
    const snapshot = await first.wallet.serializeState();
    await first.stop();

    standIn.append({ transactions: [pays('sent', [5n], { spent: outputsOf('before', [50n]) })] });
    standIn.append();
    standIn.append({ transactions: [pays('came', [8n])] });
    const reads = blocksRead(standIn).length;
    const restored = await startWallet(started, {}, { snapshot });
    expect(restored.state().pendingCoins.map(({ utxo }) => utxo.value)).toEqual(pending);
    await until(restored.isSynced);

    expect(restored.state().pendingCoins).toEqual([]);
    expect(restored.coins()).toEqual(coinsOn(standIn));
    await vi.waitFor(async () => expect(await restored.history()).toHaveLength(2));
    expect(await restored.history()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hash: hash32('sent'), identifiers: [hash32('identifier of sent')] }),
        expect.objectContaining({ hash: hash32('came') }),
      ]),
    );
    // Block 0 for `connect`, block 2 for `sent`; the connection's own block, 4, was followed.
    expect(blocksRead(standIn).slice(reads)).toEqual(['0', '2']);
    expect(changesReads(standIn)).toBe(1);
  });

  it('does not read synced on an UmbraDB that is behind it, and does once that caught up', async () => {
    const early = { transactions: [pays('early', [50n])] };
    const late = { transactions: [pays('late', [8n], { spent: outputsOf('early', [50n]) })] };
    started.standIn.append(early);
    started.standIn.append(late);
    const first = await startWallet(started);
    await until(first.isSynced);
    const snapshot = await first.wallet.serializeState();
    await first.stop();
    await started.standIn.close();

    started = { standIn: await startWith(), stops: [] };
    started.standIn.append(early);
    const restored = await startWallet(started, {}, { snapshot });
    await until(() => restored.failedReads().length > 0);
    expect(restored.isSynced()).toBe(false);

    started.standIn.append(late);
    await until(restored.isSynced);
    expect(restored.coins()).toEqual(coinsOn(started.standIn));
    expect(restored.coins()).toHaveLength(1);
  });

  it('names what came to an empty wallet while it was closed', async () => {
    const { standIn } = started;
    const first = await startWallet(started);
    await until(first.isSynced);
    expect(first.state().progress.appliedId).toBe(0n);
    const snapshot = await first.wallet.serializeState();
    await first.stop();

    standIn.append({ transactions: [pays('came', [8n])] });
    const restored = await startWallet(started, {}, { snapshot });
    await until(() => restored.isSynced() && restored.coins().length === 1);

    await vi.waitFor(async () => expect(await restored.history()).toMatchObject([{ hash: hash32('came') }]));
  });
});

const hourAhead = (): Date => new Date(Date.now() + 3_600_000);
