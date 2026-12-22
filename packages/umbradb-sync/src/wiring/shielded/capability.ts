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
/** Puts the shielded updates into the SDK's wallet: the ledger state is built here, when a pass is applied. */
import type { ZswapSecretKeys, ZswapStateChanges } from '@midnightntwrk/ledger-v9';
import { type ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { CoinHashesMap, CoreWallet, type Sync } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Either } from 'effect';
import type { ShieldedPort } from '../../ports/types.js';
import type { ShieldedPass } from '../../private/types.js';
import type { PartFeed } from './part-feed.js';
import { type AdvanceUpdate, type PartUpdate, type PassUpdate, sdkProgress } from './part-update.js';
import type { HeldState, ShieldedReservations } from './reservations.js';

export type ShieldedUpdate = PartUpdate<ShieldedPass, ZswapSecretKeys, ZswapStateChanges>;
export type ShieldedFeed = PartFeed<ShieldedPass, ShieldedPort, ZswapSecretKeys, ZswapStateChanges>;

interface CapabilityParts {
  readonly feed: Pick<ShieldedFeed, 'port' | 'applied' | 'refused'>;
  readonly reservations: ShieldedReservations;
  /** Every block of the connection is of this version. */
  readonly protocolVersion: ProtocolVersion.ProtocolVersion;
}

/**
 * A pass's state is built from its own data at its exact size and root, never from the state before; reservations,
 * expected outputs and expiry by the pass's block time come after. A pass whose state cannot be built leaves the wallet
 * as it was, not connected.
 */
export const shieldedSyncCapability = ({
  feed,
  reservations,
  protocolVersion,
}: CapabilityParts): Sync.SyncCapability<CoreWallet, ShieldedUpdate, Sync.ChangesResult> => {
  const nothing: Sync.ChangesResult = { changes: [], protocolVersion: Number(protocolVersion) };

  const held = (wallet: CoreWallet, { pass, keys, progress }: PassUpdate<ShieldedPass, ZswapSecretKeys>): Held => {
    if (feed.port === undefined) throw new Error('a pass came from no port');
    const state = reservations.onto(feed.port.build(pass, keys), pass, wallet, keys);
    const { bookings: _, ...rest } = wallet;
    const built: CoreWallet = {
      ...rest,
      state: state.state,
      coinHashes: CoinHashesMap.init(keys, CoinHashesMap.pickAllCoins(state.state)),
      ...(Object.keys(state.bookings).length === 0 ? {} : { bookings: state.bookings }),
    };
    const dated = pass.complete ? CoreWallet.expireBookings(built, keys, new Date(pass.blockTimeMs)) : built;
    const highestIndex = BigInt(progress.head ?? pass.height);
    return {
      state,
      wallet: CoreWallet.updateProgress(CoreWallet.withProtocolVersion(dated, protocolVersion), {
        ...sdkProgress(progress),
        highestIndex,
      }),
    };
  };

  const expired = (wallet: CoreWallet, { keys, progress, chainTimeMs }: AdvanceUpdate<ZswapSecretKeys>): CoreWallet => {
    if (chainTimeMs === undefined) return wallet;
    const free = CoreWallet.expireBookings(wallet, keys, new Date(chainTimeMs));
    return reservations.expire(free, keys, progress.applied, chainTimeMs);
  };

  const next = (wallet: CoreWallet, update: ShieldedUpdate): [CoreWallet, Sync.ChangesResult] => {
    switch (update.kind) {
      case 'pass':
        return Either.try({ try: () => held(wallet, update), catch: (error) => error }).pipe(
          Either.match({
            onLeft: (error) => {
              feed.refused(update, error);
              return [CoreWallet.updateProgress(wallet, { isConnected: false }), nothing];
            },
            onRight: (taken) => {
              reservations.hold(taken.state, update.pass);
              feed.applied(update);
              return [taken.wallet, nothing];
            },
          }),
        );
      case 'advance': {
        const dated = expired(wallet, update);
        const highestIndex = update.progress.head === undefined ? {} : { highestIndex: BigInt(update.progress.head) };
        feed.applied(update);
        return [CoreWallet.updateProgress(dated, { ...sdkProgress(update.progress), ...highestIndex }), nothing];
      }
      case 'history':
        feed.applied(update);
        return [wallet, { changes: [...update.changes], protocolVersion: update.protocolVersion }];
      case 'not connected':
        feed.applied(update);
        return [CoreWallet.updateProgress(wallet, { isConnected: false }), nothing];
    }
  };

  return {
    applyUpdate: (wallet, update) => {
      const [applied, changes] = next(wallet, update);
      reservations.expecting(applied);
      return [applied, changes];
    },
  };
};

interface Held {
  readonly wallet: CoreWallet;
  readonly state: HeldState;
}
