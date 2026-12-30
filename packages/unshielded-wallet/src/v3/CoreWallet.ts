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
import { ProtocolVersion, type SnapshotFormat } from '@midnightntwrk/wallet-sdk-abstractions';
import { createSyncProgress, type SyncProgress, type SyncProgressData } from './SyncProgress.js';
import { type PublicKey } from './KeyStore.js';
import { UnshieldedState, type UnshieldedUpdate, type UtxoHash } from './UnshieldedState.js';
import type * as ledger from '@midnightntwrk/ledger-v10';
import { Either, Array as Arr, pipe } from 'effect';
import { ApplyTransactionError, RollbackUtxoError, SpendUtxoError, type WalletError } from './WalletError.js';
import { type OwedHistoryUpdate } from '../SnapshotFormat.js';
import { type HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';

export type CoreWallet = Readonly<{
  state: UnshieldedState;
  publicKey: PublicKey;
  protocolVersion: ProtocolVersion.ProtocolVersion;
  progress: SyncProgress;
  networkId: string;
  /**
   * The transactions this wallet has applied and not yet written to its transaction history, oldest first, one per
   * transaction. Absent when there is none, so a snapshot of a wallet that owes nothing keeps the bytes it had.
   */
  historyBacklog?: HistoryBacklog.HistoryBacklog<OwedHistoryUpdate>;
  /**
   * The snapshot fields this variant's schema does not declare, exactly as they were read, written back with the next
   * snapshot so a later release that wrote them still finds them. Absent when the snapshot carried none.
   */
  unknownFields?: SnapshotFormat.UnknownFields;
}>;

export const CoreWallet = {
  init(publicKey: PublicKey, networkId: string): CoreWallet {
    return {
      state: UnshieldedState.empty(),
      publicKey,
      protocolVersion: ProtocolVersion.MinSupportedVersion,
      progress: createSyncProgress(),
      networkId,
    };
  },

  restore(
    state: UnshieldedState,
    publicKey: PublicKey,
    // A restored wallet holds no live verdict: `indexerLiveness` is re-established by the running liveness check, never
    // rehydrated from storage, so that a stale verdict cannot outlive the session that produced it.
    syncProgress: Omit<SyncProgressData, 'isConnected' | 'indexerLiveness'>,
    protocolVersion: ProtocolVersion.ProtocolVersion,
    networkId: string,
  ): CoreWallet {
    return {
      state,
      publicKey,
      protocolVersion,
      progress: createSyncProgress(syncProgress),
      networkId,
    };
  },

  updateProgress(
    wallet: CoreWallet,
    { appliedId, highestTransactionId, isConnected, indexerLiveness }: Partial<SyncProgressData>,
  ): CoreWallet {
    const progress = createSyncProgress({
      appliedId: appliedId ?? wallet.progress.appliedId,
      highestTransactionId: highestTransactionId ?? wallet.progress.highestTransactionId,
      isConnected: isConnected ?? wallet.progress.isConnected,
      indexerLiveness: indexerLiveness ?? wallet.progress.indexerLiveness,
    });
    return { ...wallet, progress };
  },

  /**
   * Records an observed protocol version, monotonically.
   *
   * @remarks
   *   Only ever raises it. A stale lower report — a reconnect replaying from an earlier cursor, say — would otherwise
   *   look like a downward version change and send the runtime migrating backwards into a variant this wallet has
   *   already left.
   * @param wallet The wallet to annotate.
   * @param version The protocol version the source reported.
   * @returns The wallet carrying the higher of the two versions.
   */
  withProtocolVersion(wallet: CoreWallet, version: ProtocolVersion.ProtocolVersion): CoreWallet {
    return version > wallet.protocolVersion ? { ...wallet, protocolVersion: version } : wallet;
  },

  applyUpdate(coreWallet: CoreWallet, update: UnshieldedUpdate): Either.Either<CoreWallet, WalletError> {
    return UnshieldedState.applyUpdate(coreWallet.state, update).pipe(
      Either.map((state) => ({ ...coreWallet, state })),
      Either.mapLeft((error) => new ApplyTransactionError(error)),
    );
  },

  applyFailedUpdate(coreWallet: CoreWallet, update: UnshieldedUpdate): Either.Either<CoreWallet, WalletError> {
    return UnshieldedState.applyFailedUpdate(coreWallet.state, update).pipe(
      Either.map((state) => ({ ...coreWallet, state })),
      Either.mapLeft((error) => new ApplyTransactionError(error)),
    );
  },

  rollbackUtxo(coreWallet: CoreWallet, utxo: ledger.Utxo): Either.Either<CoreWallet, WalletError> {
    return UnshieldedState.rollbackSpendByUtxo(coreWallet.state, utxo).pipe(
      Either.map((state) => ({ ...coreWallet, state })),
      Either.mapLeft((error) => new RollbackUtxoError(error)),
    );
  },

  /**
   * Rewraps `coreWallet` around a new state, or hands back the very same wallet when the state did not change.
   *
   * Identity matters here: wallet state is published through a ref that emits on every write, and a caller that reacts
   * to those emissions and then calls back in would drive itself in a loop if a no-op still produced a new object.
   */
  withState(coreWallet: CoreWallet, state: UnshieldedState): CoreWallet {
    return state === coreWallet.state ? coreWallet : { ...coreWallet, state };
  },

  /** Releases every booking that has reached its expiry. See {@link UnshieldedState.expirePending}. */
  expirePending(coreWallet: CoreWallet, now: Date): CoreWallet {
    return CoreWallet.withState(coreWallet, UnshieldedState.expirePending(coreWallet.state, now));
  },

  /**
   * Releases the bookings that came back from a snapshot and that `coveredIds` does not account for. See
   * {@link UnshieldedState.releaseRestoredPending}.
   */
  releaseRestoredPending(coreWallet: CoreWallet, coveredIds: ReadonlyArray<UtxoHash>): CoreWallet {
    return CoreWallet.withState(coreWallet, UnshieldedState.releaseRestoredPending(coreWallet.state, coveredIds));
  },

  /**
   * Releases the booked coins named by `hashes`. Unlike {@link CoreWallet.rollbackUtxo}, this needs no transaction,
   * which is what lets a caller holding only a record of the ids release them. Ids that are not booked are ignored.
   */
  revertUtxos(coreWallet: CoreWallet, hashes: ReadonlyArray<UtxoHash>): CoreWallet {
    return CoreWallet.withState(coreWallet, hashes.reduce(UnshieldedState.rollbackSpendByHash, coreWallet.state));
  },

  spend(coreWallet: CoreWallet, utxo: ledger.Utxo, ttl: Date): Either.Either<CoreWallet, WalletError> {
    return UnshieldedState.spendByUtxo(coreWallet.state, utxo, ttl).pipe(
      Either.map((state) => ({ ...coreWallet, state })),
      Either.mapLeft((error) => new SpendUtxoError(error)),
    );
  },

  /**
   * Books each of `utxos` for a transaction being balanced.
   *
   * @param ttl - The TTL of the transaction the coins are being booked for; it bounds every reservation taken here.
   */
  spendUtxos(
    wallet: CoreWallet,
    utxos: ReadonlyArray<ledger.Utxo>,
    ttl: Date,
  ): Either.Either<[ReadonlyArray<ledger.Utxo>, CoreWallet], WalletError> {
    return pipe(
      utxos,
      Arr.reduce(
        Either.right([[], wallet.state]) as Either.Either<[ledger.Utxo[], UnshieldedState], WalletError>,
        (acc, utxoToSpend) =>
          acc.pipe(
            Either.flatMap(([accUtxos, state]) =>
              UnshieldedState.spendByUtxo(state, utxoToSpend, ttl).pipe(
                Either.map(
                  (nextState) => [accUtxos.concat([utxoToSpend]), nextState] as [ledger.Utxo[], UnshieldedState],
                ),
                Either.mapLeft((error) => new SpendUtxoError(error)),
              ),
            ),
          ),
      ),
      Either.map(
        ([spentUtxos, state]) => [spentUtxos, { ...wallet, state }] as [ReadonlyArray<ledger.Utxo>, CoreWallet],
      ),
    );
  },
};
