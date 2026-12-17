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
 * Starting the facade over wallets restored from snapshots written from `forks.v10`.
 *
 * @remarks
 *   Restored there, a wallet resumes on its V3 variant, which runs ledger-v10 and so needs ledger-v10 keys. Seeds derive
 *   those with ledger-v10's own derivation, and `FacadeKeysByEpoch` carries them under `v10` — so a facade started from
 *   either must resume these wallets where their snapshots left them, rather than fail for want of keys it was handed.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { WalletSeeds } from '@midnightntwrk/wallet-sdk-hd';
import { Duration, Effect, Option } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { type FacadeKeysByEpoch, type WalletFacade } from '../src/index.js';
import { facadeOverRestoredWallets, rejectionOf, restoredWalletsSchedule } from './utils/index.js';

vi.setConfig({ testTimeout: 30_000 });

const MASTER_SEED = Buffer.from('0000000000000000000000000000000000000000000000000000000000000010', 'hex');

/** A version in the ledger-v10 epoch, where every wallet here is on its V3 variant. */
const chainVersion = ProtocolVersion.ProtocolVersion(restoredWalletsSchedule.v10 + 1n);

/**
 * The versions the wallets report once all three have caught up with the chain, or none if they have not within a bound
 * far beyond what this empty chain takes: a wallet started without the keys its variant runs on fails every sync update
 * it is handed, and never gets there.
 */
const syncedVersionsOf = (facade: WalletFacade) =>
  Effect.promise(() => rx.firstValueFrom(facade.state().pipe(rx.filter((state) => state.isSynced)))).pipe(
    Effect.timeoutOption(Duration.seconds(10)),
    Effect.map(Option.map((state) => state.protocolVersion)),
  );

/** What every wallet reports on the chain here. */
const atChainVersion = { shielded: chainVersion, unshielded: chainVersion, dust: chainVersion };

describe('A facade started over wallets restored from forks.v10', () => {
  const seeds = WalletSeeds.fromMasterSeed(MASTER_SEED);

  it('should resume them from seeds, which derive the ledger-v10 keys their V3 variants run on', () =>
    Effect.gen(function* () {
      const facade = yield* facadeOverRestoredWallets({ seeds, chainVersion });

      const rejection = yield* rejectionOf(facade.start(seeds));

      expect(rejection).toBeUndefined();
      expect(yield* syncedVersionsOf(facade)).toStrictEqual(Option.some(atChainVersion));
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should resume them from every ledger version’s key objects, using the ledger-v10 side for the V3 variants', () =>
    Effect.gen(function* () {
      const facade = yield* facadeOverRestoredWallets({ seeds, chainVersion });
      const keys: FacadeKeysByEpoch = {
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
      };

      const rejection = yield* rejectionOf(facade.start(keys));

      expect(rejection).toBeUndefined();
      expect(yield* syncedVersionsOf(facade)).toStrictEqual(Option.some(atChainVersion));
    }).pipe(Effect.scoped, Effect.runPromise));
});
