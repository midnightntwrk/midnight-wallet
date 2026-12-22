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
/** Puts the Dust updates into the SDK's wallet: the ledger state is built here, when a pass is applied. */
import type { DustSecretKey, DustStateChanges } from '@midnightntwrk/ledger-v9';
import type { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { CoreWallet, type SyncService } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { Array as EArray, Either } from 'effect';
import type { DustPort } from '../../ports/types.js';
import type { DustPass } from '../../private/types.js';
import type { PartFeed } from '../shielded/part-feed.js';
import { type PartUpdate, type PassUpdate, sdkProgress } from '../shielded/part-update.js';

export type DustUpdate = PartUpdate<DustPass, DustSecretKey, DustStateChanges>;
export type DustFeed = PartFeed<DustPass, DustPort, DustSecretKey, DustStateChanges>;

interface CapabilityParts {
  readonly feed: Pick<DustFeed, 'port' | 'applied' | 'refused'>;
  /** Every block of the connection is of this version. */
  readonly protocolVersion: ProtocolVersion.ProtocolVersion;
}

/**
 * A pass's state is built from its own data, both trees at their exact sizes and roots. `syncTime` and the highest
 * index become the pass's block time and height, which the SDK values and dates Dust by; an advance moves neither.
 */
export const dustSyncCapability = ({
  feed,
  protocolVersion,
}: CapabilityParts): SyncService.SyncCapability<CoreWallet, DustUpdate, SyncService.ChangesResult> => {
  const nothing: SyncService.ChangesResult = { changes: [], protocolVersion: Number(protocolVersion) };

  const held = (wallet: CoreWallet, { pass, keys, progress }: PassUpdate<DustPass, DustSecretKey>): CoreWallet => {
    if (feed.port === undefined) throw new Error('a pass came from no port');
    const graceMs = Number(pass.parameters.dustGracePeriodSeconds) * 1000;
    const { state, notHeld } = feed.port.build(
      pass,
      keys,
      wallet.pendingDust.map(({ nullifier, declaredTime }) => ({
        nullifier,
        until: new Date(declaredTime.getTime() + graceMs),
      })),
    );
    const time = new Date(pass.blockTimeMs);
    const settled = state.processTtls(time);
    settled.syncTime = time;
    return CoreWallet.updateProgress(
      {
        ...CoreWallet.withProtocolVersion(wallet, protocolVersion),
        state: settled,
        syncKind: 'projections',
        pendingDust: stillReserved(wallet.pendingDust, pass, notHeld, (inState) =>
          CoreWallet.settlePendingDust(inState, state, settled, [], time),
        ),
      },
      { ...sdkProgress(progress), highestIndex: BigInt(pass.height) },
    );
  };

  return {
    applyUpdate: (wallet, update) => {
      switch (update.kind) {
        case 'pass':
          return Either.try({ try: () => held(wallet, update), catch: (error) => error }).pipe(
            Either.match({
              onLeft: (error) => {
                feed.refused(update, error);
                return [CoreWallet.updateProgress(wallet, { isConnected: false }), nothing];
              },
              onRight: (taken) => {
                feed.applied(update);
                return [taken, nothing];
              },
            }),
          );
        case 'advance':
          feed.applied(update);
          return [CoreWallet.updateProgress(wallet, sdkProgress(update.progress)), nothing];
        case 'history':
          feed.applied(update);
          return [wallet, { changes: [...update.changes], protocolVersion: update.protocolVersion }];
        case 'not connected':
          feed.applied(update);
          return [CoreWallet.updateProgress(wallet, { isConnected: false }), nothing];
      }
    },
  };
};

/**
 * A coin whose chain is not settled in the pass is in no state, and stays reserved unless its spend is confirmed. The
 * SDK settles the others, by the state that has them.
 */
const stillReserved = (
  pending: CoreWallet['pendingDust'],
  pass: DustPass,
  notHeld: readonly bigint[],
  settle: (inState: CoreWallet['pendingDust']) => CoreWallet['pendingDust'],
): CoreWallet['pendingDust'] => {
  const spent = new Set(pass.chains.flatMap(({ spends }) => spends.map((spend) => spend.spent.nullifier)));
  const missing = new Set(notHeld);
  const [inState, outside] = EArray.partition(pending, ({ nullifier }) => missing.has(nullifier));
  return [...settle(inState), ...outside.filter(({ nullifier }) => !spent.has(nullifier))];
};
