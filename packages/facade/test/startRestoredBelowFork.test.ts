/*
 * This file is part of MIDNIGHT-WALLET-SDK.
 * Copyright (C) Midnight Foundation
 * SPDX-License-Identifier: Apache-2.0
 * Licensed under the Apache License, Version 2.0 (the "License");
 * You may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 * http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Starting the facade over wallets restored from snapshots written below `forks.v9`.
 *
 * @remarks
 *   A snapshot carries no key material, so a restored wallet holds none until it is started. Restored below the boundary
 *   it resumes on its V1 variant, which runs ledger-v8 and so needs ledger-v8 keys. Seeds derive those as readily as
 *   ledger-v9's, and `FacadeKeysByEpoch` carries them outright — so a facade started from either must resume these
 *   wallets where their snapshots left them, rather than fail for want of keys the caller handed over.
 *
 *   Manual synchronization is the exception: it steps the dust wallet's projections sync, which only ledger-v9 has. A
 *   facade asked for it while the dust wallet is below `forks.v9` refuses — in `start()` before starting anything, so
 *   that starting again without it is a first start, and in `doSync()` — rather than leave a wallet nothing will move.
 *
 *   The shielded and dust wallets are the shipped forking compositions, each variant syncing from a simulated chain of
 *   its own ledger version; the chain they read is a ledger-v8 one that never reaches the boundary.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { ManualSyncUnsupportedError } from '@midnightntwrk/wallet-sdk-dust-wallet';
import { WalletSeeds } from '@midnightntwrk/wallet-sdk-hd';
import { Effect } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { type WalletFacade } from '../src/index.js';
import {
  DrivenLifecycle,
  facadeOverRestoredWallets,
  rejectionOf,
  restoredWalletsSchedule,
  startAndSync,
} from './utils/index.js';

vi.setConfig({ testTimeout: 30_000 });

const MASTER_SEED = Buffer.from('0000000000000000000000000000000000000000000000000000000000000007', 'hex');

/** The boundary, deliberately above every version the ledger-v8 chain here reaches. */
const forkVersion = restoredWalletsSchedule.v9;

/** The version the ledger-v8 chain here stays at. */
const chainVersion = ProtocolVersion.MinSupportedVersion;

/** A lifecycle service that records each time it is started, so a test can tell a first start from a second. */
class StartRecordingLifecycle extends DrivenLifecycle {
  readonly starts: null[] = [];

  override start(): Promise<void> {
    this.starts.push(null);
    return Promise.resolve();
  }
}

/** The protocol version the facade reads off its dust wallet before anything has been started. */
const dustVersionOf = (facade: WalletFacade) =>
  Effect.promise(() => rx.firstValueFrom(facade.state())).pipe(Effect.map((state) => state.protocolVersion.dust));

describe('A facade started over wallets restored below forks.v9', () => {
  const seeds = WalletSeeds.fromMasterSeed(MASTER_SEED);

  it('resumes them from seeds, which derive the ledger-v8 keys their V1 variants run on', () =>
    Effect.gen(function* () {
      const facade = yield* facadeOverRestoredWallets({ seeds, chainVersion });

      const synced = yield* startAndSync(facade, seeds);

      expect(synced.activeProtocolVersion).toBeLessThan(forkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('resumes them from every ledger version’s key objects, using the ledger-v8 side for the V1 variants', () =>
    Effect.gen(function* () {
      const facade = yield* facadeOverRestoredWallets({ seeds, chainVersion });

      const synced = yield* startAndSync(facade, {
        v8: {
          shielded: ledgerV8.ZswapSecretKeys.fromSeed(seeds.shielded),
          dust: ledgerV8.DustSecretKey.fromSeed(seeds.dust),
        },
        v9: {
          shielded: ledgerV9.ZswapSecretKeys.fromSeed(seeds.shielded),
          dust: ledgerV9.DustSecretKey.fromSeed(seeds.dust),
        },
        v10: {
          shielded: ledgerV10.ZswapSecretKeys.fromSeed(seeds.shielded),
          dust: ledgerV10.DustSecretKey.fromSeed(seeds.dust),
        },
      });

      expect(synced.activeProtocolVersion).toBeLessThan(forkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('A facade asked to synchronize by hand over wallets restored below forks.v9', () => {
  const seeds = WalletSeeds.fromMasterSeed(MASTER_SEED);

  it('refuses manualSync in start(), before starting anything', () =>
    Effect.gen(function* () {
      const lifecycle = new StartRecordingLifecycle();
      const facade = yield* facadeOverRestoredWallets({ seeds, chainVersion, lifecycle });
      const dustVersion = yield* dustVersionOf(facade);
      expect(dustVersion).toBeLessThan(forkVersion);

      const rejection = yield* rejectionOf(facade.start(seeds, { manualSync: true }));

      expect(rejection).toBeInstanceOf(ManualSyncUnsupportedError);
      expect(rejection).toMatchObject({ protocolVersion: dustVersion });
      expect(lifecycle.starts).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('resumes them in the background when started again without it, each service started once', () =>
    Effect.gen(function* () {
      const lifecycle = new StartRecordingLifecycle();
      const facade = yield* facadeOverRestoredWallets({ seeds, chainVersion, lifecycle });
      yield* rejectionOf(facade.start(seeds, { manualSync: true }));

      const synced = yield* startAndSync(facade, seeds);

      expect(synced.activeProtocolVersion).toBeLessThan(forkVersion);
      expect(lifecycle.starts).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('refuses doSync with the error itself, not a wrapper around it', () =>
    Effect.gen(function* () {
      const facade = yield* facadeOverRestoredWallets({ seeds, chainVersion });
      const dustVersion = yield* dustVersionOf(facade);

      const rejection = yield* rejectionOf(facade.doSync(seeds));

      expect(rejection).toBeInstanceOf(ManualSyncUnsupportedError);
      expect(rejection).toMatchObject({ protocolVersion: dustVersion });
    }).pipe(Effect.scoped, Effect.runPromise));
});
