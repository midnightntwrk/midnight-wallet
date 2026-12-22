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
import { DustSecretKey, ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import { afterEach } from 'vitest';
import type { Platform } from '../../src/platform/platform.js';
import { createPrivateClient } from '../../src/private/client.js';
import type {
  DustSync,
  PrivateCallReport,
  PrivateClientContext,
  SavedArea,
  ShieldedSync,
} from '../../src/private/types.js';
import type { Timing } from '../../src/umbradb/timing.js';
import type { UmbraClient } from '../../src/umbradb/types.js';
import { type StandIn, StandInChain, startStandIn } from '../standin/index.js';
import { type StandInAreaOptions, StandInDust, standInPlatform, StandInShielded } from '../standin/private/index.js';
import { openClient, quick } from '../umbradb/setup.js';

export const seedOf = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
export const zswapKeys = (byte = 1): ZswapSecretKeys => ZswapSecretKeys.fromSeed(seedOf(byte));
export const dustKey = (byte = 1): DustSecretKey => DustSecretKey.fromSeed(seedOf(byte));

/** Waits of the private client short enough for a test. */
export const quickReads: Timing = { ...quick, heightPollMs: 5, requestRetryMaxMs: 20 };

export interface World {
  readonly chain: StandInChain;
  readonly shielded: StandInShielded;
  readonly dust: StandInDust;
  readonly standIn: StandIn;
  readonly client: UmbraClient;
  readonly context: PrivateClientContext;
  /** Every private call made through `context`. */
  readonly calls: readonly PrivateCallReport[];
  /** Commits so many blocks, the first with what the test added. */
  append(blocks?: number): void;
  /** The names of the calls the server got since the last ask. */
  callsMade(): readonly string[];
  openShielded(keys: ZswapSecretKeys, saved?: SavedArea): Promise<ShieldedSync>;
  openDust(key: DustSecretKey, saved?: SavedArea): Promise<DustSync>;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
/** Runs after the test, the last one first. */
export const later = (cleanup: () => Promise<unknown>): void => void cleanups.push(cleanup);

export const openWorld = async ({
  areas = {},
  platform = {},
  timing = {},
  ...over
}: {
  readonly areas?: StandInAreaOptions;
  readonly platform?: Partial<Platform>;
  readonly timing?: Partial<Timing>;
} & Partial<Pick<PrivateClientContext, 'requestsPerTable' | 'threads' | 'onLog'>> = {}): Promise<World> => {
  const chain = new StandInChain();
  const shielded = new StandInShielded(chain, areas);
  const dust = new StandInDust(chain, areas);
  const standIn = await startStandIn({ chain, areas: [shielded, dust] });
  standIn.umbradb.fault('/chain/parameters', { kind: 'edit', edit: dust.editParameters });
  const waits = { ...quickReads, ...timing };
  const { client, close } = openClient(standIn.umbradb.url, waits);
  const calls: PrivateCallReport[] = [];
  const context: PrivateClientContext = {
    platform: standInPlatform(platform).platform,
    client,
    timing: waits,
    genesis: chain.at(0).hash,
    threads: 1,
    onPrivateCall: (call) => void calls.push(call),
    ...over,
  };
  later(async () => {
    close();
    await standIn.close();
  });
  let seen = 0;
  const privateClient = createPrivateClient();
  const closing = <Sync extends { close(): Promise<void> }>(sync: Sync): Sync => {
    later(() => sync.close());
    return sync;
  };
  return {
    chain,
    shielded,
    dust,
    standIn,
    client,
    context,
    calls,
    append: (blocks = 1) => {
      for (let i = 0; i < blocks; i += 1) standIn.append();
    },
    callsMade: () => {
      const made = standIn.umbradb.requestsOf(/\/query\//).slice(seen);
      seen += made.length;
      return made.map(({ path }) => path.split('/').at(-1) ?? '');
    },
    openShielded: async (keys, saved) => closing(await privateClient.shielded(context, keys, saved)),
    openDust: async (key, saved) => closing(await privateClient.dust(context, key, saved)),
  };
};

/** One pass, accepted. */
export const passed = async <Pass>(sync: { pass(): Promise<Pass>; accept(pass: Pass): void }): Promise<Pass> => {
  const pass = await sync.pass();
  sync.accept(pass);
  return pass;
};
