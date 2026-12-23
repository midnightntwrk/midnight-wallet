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
/** The shielded wallet of a connection that leaves the shielded part out: the facade needs one, and it makes no request. */
import type { ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import { CustomForkingShieldedWallet, type DefaultShieldedConfiguration } from '@midnightntwrk/wallet-sdk-shielded';
import { V1Builder } from '@midnightntwrk/wallet-sdk-shielded/v1';
import { type CoreWallet, Migration, type Sync, V2Builder } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Effect, Stream } from 'effect';
import { messageOf } from '../../umbradb/redact.js';
import { TransactionDirectory } from '../history/directory.js';
import { shieldedHistoryService } from '../history/service.js';
import { makeUpdateGate } from '../save/gate.js';
import type { UmbraConnection } from '../types.js';
import { shieldedSyncCapability, type ShieldedUpdate } from './capability.js';
import type { NotConnectedUpdate } from './part-update.js';
import { ShieldedReservations } from './reservations.js';
import { NothingToSaveError, type ShieldedPart } from './wallet.js';

/** The connection ended by itself: as the two other parts, this one reads disconnected from then on. */
const ended = (connection: UmbraConnection): Effect.Effect<NotConnectedUpdate> =>
  Effect.async((resume) => {
    const tell = (error: Error): void =>
      resume(Effect.succeed({ kind: 'not connected', reason: messageOf(error) } as const));
    if (connection.ended !== undefined) return tell(connection.ended);
    const forget = connection.onEnd(tell);
    return Effect.sync(forget);
  });

/** Synced at UmbraDB's head when `connect` ran, and nothing more while the connection lasts. */
const syncService = (connection: UmbraConnection): Sync.SyncService<CoreWallet, ZswapSecretKeys, ShieldedUpdate> => ({
  updates: (_, keys) => {
    const { height } = connection.head;
    const inStep: ShieldedUpdate = {
      kind: 'advance',
      keys,
      progress: { applied: height, target: height, head: height },
      chainTimeMs: undefined,
    };
    return Stream.make(inStep).pipe(Stream.concat(Stream.fromEffect(ended(connection))), Stream.concat(Stream.never));
  },
});

/**
 * The SDK's shielded wallet class with the address of its keys and never a coin: what is sent there shielded is not
 * seen, and a shielded payment finds nothing to spend.
 */
export const withoutShielded = (
  connection: UmbraConnection,
  configuration: DefaultShieldedConfiguration,
): ShieldedPart => {
  const { protocolVersion } = connection;
  const feed = { port: undefined, applied: () => undefined, refused: () => undefined };
  return {
    walletClass: CustomForkingShieldedWallet(
      { ...configuration, chainVersionProbe: () => Promise.resolve(protocolVersion) },
      { builder: new V1Builder().withDefaults(), configuration },
      {
        builder: new V2Builder()
          .withDefaults()
          .withSync(
            () => syncService(connection),
            () => shieldedSyncCapability({ feed, reservations: new ShieldedReservations(), protocolVersion }),
          )
          .withTransactionHistory((given: DefaultShieldedConfiguration) =>
            shieldedHistoryService(given, new TransactionDirectory()),
          )
          .withStartAuxDefaults()
          .withMigration(() => Migration.makeCrossLedgerMigration()),
        configuration,
      },
    ),
    gate: makeUpdateGate(),
    save: () =>
      Promise.reject(new NothingToSaveError('a wallet without its shielded part is not saved: start it from its keys')),
  };
};
