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
import {
  createKeystore,
  PublicKey,
  UnshieldedWallet,
  type UnshieldedWalletAPI,
  type UnshieldedWalletClass,
} from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import { makeUpdateGate, type UpdateGate } from '../../../src/wiring/save/gate.js';
import type { SaveSources } from '../../../src/wiring/save/save-wallet.js';
import { until } from '../../umbradb/setup.js';
import { HOUR_MS, later, MINUTE_MS, PLENTY } from './paying.js';
import { OTHER } from '../../unshielded/setup.js';
import { DustLedger } from './dust.js';
import { ShieldedLedger } from './shielded.js';
import {
  configurationOf,
  type Entries,
  newStorage,
  type RunningDust,
  type RunningShielded,
  startDust,
  startShielded,
} from './wallets.js';
import { NETWORK, SEED, type World } from './world.js';

/** The SDK's own unshielded wallet class: a save needs its snapshot, and nothing of how it synchronizes. */
export const unshieldedClass = ({ connection }: World): UnshieldedWalletClass =>
  UnshieldedWallet({
    ...configurationOf(newStorage()),
    chainVersionProbe: () => Promise.resolve(connection.protocolVersion),
  });

export const PUBLIC_KEY = PublicKey.fromKeyStore(createKeystore({ kind: 'schnorr', secret: SEED }, NETWORK));

/** The three parts of one wallet with one history, and what a save reads of them. */
export interface Whole {
  readonly world: World;
  readonly shielded: RunningShielded;
  readonly dust: RunningDust;
  readonly unshielded: UnshieldedWalletAPI;
  readonly unshieldedGate: UpdateGate;
  readonly storage: Entries;
  readonly sources: SaveSources;
}

/** A wallet with a shielded coin of 100 and the Dust of one NIGHT output, in step. */
export const wholeWallet = async (world: World): Promise<Whole> => {
  const storage = newStorage();
  const shielded = await startShielded(world, {
    storage,
    ledger: new ShieldedLedger(SEED, world.chain.at(0).timeMs),
  });
  const dust = await startDust(world, { storage, ledger: new DustLedger(SEED) });
  const unshielded = await unshieldedClass(world).startWithPublicKey(PUBLIC_KEY);
  const unshieldedGate = makeUpdateGate();
  shielded.ledger.receive(100n);
  const block = later(world, MINUTE_MS);
  dust.ledger.night('a night', PLENTY, block.timeMs - HOUR_MS, OTHER);
  shielded.port.give(shielded.ledger.pass(block));
  dust.port.give(dust.ledger.pass(block));
  await until(() => shielded.isSynced() && dust.isSynced());
  return {
    world,
    shielded,
    dust,
    unshielded,
    unshieldedGate,
    storage,
    sources: {
      connection: world.connection,
      unshielded: { gate: unshieldedGate, snapshot: () => unshielded.serializeState() },
      shielded: { ...shielded.part, snapshot: () => shielded.wallet.serializeState() },
      dust: { ...dust.part, snapshot: () => dust.wallet.serializeState() },
      lifecycle: () => Promise.resolve('{"records":[]}'),
      history: () => storage.serialize(),
    },
  };
};
