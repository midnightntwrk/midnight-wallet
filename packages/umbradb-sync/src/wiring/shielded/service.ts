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
/** The shielded part's stream of updates: one that goes on until the wallet stops, whatever a server does. */
import type { ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import { type CoreWallet, type Sync, WalletError } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Stream } from 'effect';
import type { UpdateGate } from '../save/gate.js';
import type { ShieldedFeed, ShieldedUpdate } from './capability.js';
import type { ShieldedReservations } from './reservations.js';

interface ServiceParts {
  readonly feed: Pick<ShieldedFeed, 'updates'>;
  readonly gate: UpdateGate;
  readonly reservations: ShieldedReservations;
}

/** Its stream fails only when a class is given the keys of a second wallet. */
export const shieldedSyncService = ({
  feed,
  gate,
  reservations,
}: ServiceParts): Sync.SyncService<CoreWallet, ZswapSecretKeys, ShieldedUpdate> => ({
  updates: (wallet, keys) => {
    reservations.expecting(wallet);
    return feed
      .updates(gate, keys)
      .pipe(Stream.mapError((cause) => new WalletError.SyncWalletError({ message: cause.message, cause })));
  },
});
