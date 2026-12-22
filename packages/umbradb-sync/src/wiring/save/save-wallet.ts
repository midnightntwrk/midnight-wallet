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
/** Takes every part of a wallet at one moment, for one value the application keeps. */
import { Either, Effect } from 'effect';
import type { DustPart } from '../dust/wallet.js';
import type { ShieldedPart } from '../shielded/wallet.js';
import type { UmbraConnection } from '../types.js';
import { sealEnvelope } from './envelope.js';
import type { UpdateGate } from './gate.js';
import { snapshotFacts } from './snapshots.js';

/** Where each part of one wallet is read. Every `snapshot` gives its wallet's newest state. */
export interface SaveSources {
  readonly connection: UmbraConnection;
  readonly unshielded: { readonly gate: UpdateGate; readonly snapshot: () => Promise<string> };
  readonly shielded: Pick<ShieldedPart, 'gate' | 'save'> & { readonly snapshot: () => Promise<string> };
  readonly dust: Pick<DustPart, 'gate' | 'save'> & { readonly snapshot: () => Promise<string> };
  readonly lifecycle: () => Promise<string>;
  readonly history: () => Promise<string>;
}

/**
 * The wallet as one value. No update reaches any of its parts while they are read, and a fee that is being built ends
 * first. The history and the lifecycle store are read after the snapshots: an entry that is written meanwhile is then
 * owed and written, which gives one entry, and never neither.
 *
 * @throws NothingToSaveError Before the first shielded and the first Dust pass were applied.
 */
export const saveWallet = async (sources: SaveSources): Promise<Uint8Array> => {
  const { connection, unshielded, shielded, dust, lifecycle, history } = sources;
  const held = Effect.all([unshielded.gate.hold, shielded.gate.hold, dust.gate.hold], { discard: true });
  const take = async (): Promise<Parameters<typeof sealEnvelope>[0]> => {
    const snapshots = {
      shielded: await shielded.snapshot(),
      unshielded: await unshielded.snapshot(),
      dust: await dust.snapshot(),
    };
    return {
      snapshots,
      shielded: await shielded.save(owedBy(snapshots.shielded)),
      dust: await dust.save(owedBy(snapshots.dust)),
      history: await history(),
      lifecycle: await lifecycle(),
    };
  };
  const taken = await Effect.runPromise(
    Effect.scoped(Effect.zipRight(held, Effect.either(Effect.tryPromise({ try: take, catch: (error) => error })))),
  );
  if (Either.isLeft(taken)) throw taken.left;
  return sealEnvelope(taken.right, connection);
};

const owedBy = (snapshot: string): readonly string[] =>
  Either.getOrThrowWith(snapshotFacts(snapshot), (error) => error).owed;
