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
/** The Dust part's stream of updates, and the block data the SDK asks its sync service for. */
import type { DustSecretKey } from '@midnightntwrk/ledger-v9';
import { type CoreWallet, SyncService, WalletError } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { Effect, Stream } from 'effect';
import { messageOf } from '../../umbradb/redact.js';
import type { BlockDataSource } from '../block-data.js';
import type { UpdateGate } from '../save/gate.js';
import type { DustFeed, DustUpdate } from './capability.js';

interface ServiceParts {
  readonly feed: Pick<DustFeed, 'updates'>;
  readonly gate: UpdateGate;
  readonly blockData: BlockDataSource;
}

/**
 * One stream ends with the update that says where the part stands, so that a caller who synchronizes by hand gets an
 * end; the SDK starts the next one at once. Its position is a height: `resumesFrom` keeps a snapshot of the SDK's own
 * event sync out.
 */
export const dustSyncService = ({
  feed,
  gate,
  blockData,
}: ServiceParts): SyncService.SyncService<CoreWallet, DustSecretKey, DustUpdate> => ({
  backgroundRepeat: SyncService.BackgroundRepeat.WithDelay({ delay: 0 }),
  resumesFrom: 'projections',
  updates: (_wallet, key) =>
    feed.updates(gate, key).pipe(
      Stream.takeUntil(({ kind }) => kind === 'advance' || kind === 'not connected'),
      Stream.mapError((cause) => new WalletError.SyncWalletError({ message: cause.message, cause })),
    ),
  blockData: (height) =>
    Effect.tryPromise({
      try: () => (height === undefined ? blockData.newest() : blockData.at(height)),
      catch: (cause) => new WalletError.SyncWalletError({ message: messageOf(cause), cause }),
    }),
});
