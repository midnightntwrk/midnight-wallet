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
import { Either } from 'effect';
import { firstValueFrom, take, toArray } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { refusePlainSnapshots } from '../../../src/wiring/save/plain-snapshots.js';
import { failureOf } from '../../umbradb/setup.js';
import { startWorld, stopAll } from '../support/world.js';
import { PUBLIC_KEY, unshieldedClass } from '../support/whole.js';
import { startDust, startShielded } from '../support/wallets.js';
import { SEED } from '../support/world.js';

afterEach(stopAll);

/** A guarded class of each part, and a wallet it started. */
const guarded = {
  shielded: async () => {
    const { part } = await startShielded(await startWorld(), { isIdle: true });
    const { walletClass, snapshots } = refusePlainSnapshots(part.walletClass);
    const wallet = await walletClass.startWithSeed(SEED);
    return { walletClass, wallet, own: () => snapshots.serialize(wallet), restore: snapshots.restore };
  },
  dust: async () => {
    const { part } = await startDust(await startWorld(), { isIdle: true });
    const { walletClass, snapshots } = refusePlainSnapshots(part.walletClass);
    const wallet = await walletClass.startWithSeed(SEED);
    return { walletClass, wallet, own: () => snapshots.serialize(wallet), restore: snapshots.restore };
  },
  unshielded: async () => {
    const { walletClass, snapshots } = refusePlainSnapshots(unshieldedClass(await startWorld()));
    const wallet = await walletClass.startWithPublicKey(PUBLIC_KEY);
    return { walletClass, wallet, own: () => snapshots.serialize(wallet), restore: snapshots.restore };
  },
};

describe.each(['shielded', 'dust', 'unshielded'] as const)('a plain snapshot of the %s wallet', (name) => {
  const refusal = { _tag: 'UmbraDb.PlainSnapshot' };

  it('should be refused wherever the SDK gives or takes one', async () => {
    const { walletClass, wallet, own } = await guarded[name]();
    const snapshot = await own();
    expect(await failureOf(wallet.serializeState())).toMatchObject(refusal);
    const state = await firstValueFrom<{ serialize(): string }>(wallet.state);
    expect(() => state.serialize()).toThrow(expect.objectContaining(refusal));
    expect(() => walletClass.restore(snapshot)).toThrow(expect.objectContaining(refusal));
    expect(Either.getOrThrow(Either.flip<unknown, unknown>(walletClass.tryRestore(snapshot)))).toMatchObject(refusal);
  });

  it('should say what to use instead', async () => {
    const { wallet } = await guarded[name]();
    expect((await failureOf(wallet.serializeState())).message).toContain('save the whole wallet');
  });

  it('should still be read and restored by the package, and refused by the restored wallet', async () => {
    const { own, restore } = await guarded[name]();
    const snapshot = await own();
    const restored = restore(snapshot);
    expect(await failureOf(restored.serializeState())).toMatchObject(refusal);
    expect(JSON.parse(snapshot)).toHaveProperty('state');
  });
});

describe('a guarded wallet', () => {
  it('should be the SDK’s in every other respect', async () => {
    const { wallet, walletClass } = await guarded.shielded();
    expect(wallet).toBeInstanceOf(walletClass);
    const states = wallet.state.pipe(take(1), toArray());
    expect((await firstValueFrom(states))[0]?.address).toEqual(await wallet.getAddress());
  });
});
