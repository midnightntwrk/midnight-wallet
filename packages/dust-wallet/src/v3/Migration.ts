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
import { type DustParameters, DustLocalState, DustSecretKey } from '@midnightntwrk/ledger-v10';
import { SnapshotFormat, type SyncProgress, WalletSeed } from '@midnightntwrk/wallet-sdk-abstractions';
import { EitherOps, LedgerOps } from '@midnightntwrk/wallet-sdk-utilities';
import { Effect, Either, pipe } from 'effect';
import { CoreWallet } from './CoreWallet.js';
import { withHistoryBacklog } from './HistoryDrain.js';
import { type PendingDust } from './types/Dust.js';
import { type NetworkId } from './types/ledger.js';
import { type WalletError } from './WalletError.js';
import { type OwedHistoryChange, type SyncKind } from '../SnapshotFormat.js';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';

/**
 * How this variant produces its first state from whatever came before it.
 *
 * @remarks
 *   The strategy is injected through the builder rather than hard-coded into the variant, because "whatever came before"
 *   is not one thing: an empty wallet at first start, a wallet of this same ledger version, or a wallet of the ledger
 *   version this one replaced. Those are different functions with different input types, and the runtime only ever
 *   needs one of them per registration — so which one is a build-time decision, expressed as a dictionary in the
 *   repository's usual dictionary-passing style.
 * @typeParam TPreviousState The state this migration consumes.
 */
export type StateMigration<TPreviousState> = {
  migrate: (previousState: TPreviousState) => Effect.Effect<CoreWallet, WalletError>;
};

export type EmptyWalletMigrationConfiguration = {
  networkId: NetworkId;
  /**
   * The dust parameters the fresh state is built on.
   *
   * @remarks
   *   Dust's local state is parameterised where shielded's is not: generation and decay rates live on the state itself,
   *   so there is no such thing as a parameterless empty dust wallet.
   */
  dustParameters: DustParameters;
};

/**
 * The migration used when there is no previous wallet at all.
 *
 * @remarks
 *   It backs `WalletLike.startEmpty`, which builds a wallet before any key material exists. The resulting state holds no
 *   dust and has a public key derived from a fixed placeholder seed; it is a scaffold to be replaced by a real start,
 *   not a wallet anybody can pay fees with.
 * @example
 *   ```typescript
 *   const builder = new V3Builder().withDefaults().withMigration(makeEmptyWalletMigration({ networkId, dustParameters }));
 *   ```;
 *
 * @param configuration Supplies the network the scaffold state claims to be on, and the dust parameters it uses.
 * @returns A migration from `null`.
 */
export const makeEmptyWalletMigration = (configuration: EmptyWalletMigrationConfiguration): StateMigration<null> => ({
  migrate: () => {
    const seed = WalletSeed.fromString('0000000000000000000000000000000000000000000000000000000000000001');
    return Effect.succeed(
      CoreWallet.initEmpty(configuration.dustParameters, DustSecretKey.fromSeed(seed), configuration.networkId),
    );
  },
});

/**
 * The migration between two variants that share this ledger version.
 *
 * @remarks
 *   Both sides speak the same state type, so the carry is the identity: the generation and commitment trees, the dust
 *   UTXOs and sync progress all remain valid. This is the right strategy for a protocol bump that does not change
 *   serialization.
 * @returns A migration from a {@link CoreWallet} of this ledger version.
 */
export const makeCarryOverMigration = (): StateMigration<CoreWallet> => ({
  migrate: (previousState) => Effect.succeed(previousState),
});

/**
 * The shape a wallet of the _previous_ ledger version must expose to be carried across the v10 fork.
 *
 * @remarks
 *   Structural on purpose. The previous variant's `CoreWallet` is built on a different ledger module, and naming that
 *   module here would drag a second multi-megabyte WASM binary into this variant for the sake of a type. The local
 *   state is read only through its serialization, and everything else is plain data, so a structural description is
 *   both sufficient and the only version-agnostic option.
 *
 *   `progress` is where the migrated wallet resumes from, read the way `syncKind` says the sync that moved it wrote it
 *   (see {@link makeCrossLedgerMigration}).
 */
export type PreviousLedgerWallet = Readonly<{
  /** The previous ledger version's dust local state, which crosses as the bytes it serializes to. */
  state: { serialize(): Uint8Array };
  publicKey: { readonly publicKey: bigint };
  networkId: string;
  protocolVersion: bigint;
  progress: SyncProgress.SyncProgressData;
  /** Which synchronization moved `progress`, and so how the position it hands over is read. */
  syncKind: SyncKind;
  /** The coins transactions still in flight had spent, as the previous wallet held them: the crossing releases them. */
  pendingDust: ReadonlyArray<PendingDust>;
  /** The dust the previous wallet owed its transaction history, when it owed any. */
  historyBacklog?: HistoryBacklog.HistoryBacklog<OwedHistoryChange>;
  /** The snapshot fields the previous wallet was restored with and did not declare, when it carried any. */
  unknownFields?: SnapshotFormat.UnknownFields;
}>;

/**
 * The migration across the v10 fork: the local state crosses as bytes, identity and position beside it.
 *
 * @remarks
 *   The chain's state translation carries dust state across the fork in place — the generation and commitment trees
 *   continue where ledger-v9 left them — and nothing re-emits the dust a wallet already holds. Ledger-v10 cannot read
 *   the ledger-v9 events it came from either (`event[v14]` against `event[v15]`). So the wallet's own state must cross
 *   with the chain's, or its dust is gone for good.
 *
 *   It crosses as bytes. Ledger-v9 and ledger-v10 serialize `DustLocalState` under the same `dust-local-state` codec, so
 *   the previous version's serialization is something this version simply reads: the dust, both trees, and the dust
 *   parameters the state was built on, which the chain carries across unchanged too. Read through
 *   `LedgerOps.ledgerTry`, so a codec that has moved is a `LedgerError` here and never a throw, and the
 *   {@link StateMigration} seam can be given the ledger team's own translation instead.
 *
 *   **The coins booked for transactions still in flight are released.** Those transactions belong to the ledger version
 *   the chain has left behind, and ledger-v10 refuses their bytes, so none of them can ever be included. Each coin goes
 *   back among the wallet's dust, unlocked, as a revert puts it back, and the new state crosses with nothing pending:
 *   left booked, it would be locked for the rest of its grace period for a transaction that will never land. The
 *   previous variant has applied every ledger-v9 event before handing over, so whatever is still booked is exactly
 *   that; and should a released coin's spend somehow arrive afterwards, applying it removes the coin as it would any
 *   other spent one.
 *
 *   Sync progress is **parked at the fork** rather than rewound: the indexer numbers ledger-v10 events onwards from
 *   whatever id it had reached when the fork happened, never from zero, so the inherited cursor is exactly where this
 *   wallet's reading resumes. It is read the way the sync that moved it wrote it, so `syncKind` crosses with it.
 *
 *   What the previous wallet still owes its transaction history crosses too, so this variant's drainer writes it.
 * @returns A migration from a previous-ledger-version wallet.
 */
export const makeCrossLedgerMigration = (): StateMigration<PreviousLedgerWallet> => ({
  migrate: (previousState) =>
    pipe(
      LedgerOps.ledgerTry(() =>
        previousState.pendingDust.reduce(
          (state, { nullifier, coin }) => state.addUtxo(nullifier, coin),
          DustLocalState.deserialize(previousState.state.serialize()),
        ),
      ),
      Either.map((state) =>
        // Snapshot fields neither variant declares cross with the wallet, so its first save on this side writes them.
        SnapshotFormat.withUnknownFields(
          withHistoryBacklog(
            CoreWallet.fromPreviousVersion({
              state,
              publicKey: { publicKey: previousState.publicKey.publicKey },
              networkId: previousState.networkId,
              protocolVersion: previousState.protocolVersion,
              progress: previousState.progress,
              syncKind: previousState.syncKind,
            }),
            // Owed by the previous variant and not yet written: this variant's drainer writes it.
            previousState.historyBacklog ?? HistoryBacklog.empty<OwedHistoryChange>(),
          ),
          previousState.unknownFields ?? {},
        ),
      ),
      EitherOps.toEffect,
    ),
});
