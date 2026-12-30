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
import { Effect, ParseResult, Either, pipe, Schema } from 'effect';
import { SnapshotFormat, type SyncProgress } from '@midnightntwrk/wallet-sdk-abstractions';
import * as ledger from '@midnightntwrk/ledger-v10';
import { OtherWalletError, type WalletError } from './WalletError.js';
import { CoreWallet } from './CoreWallet.js';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { historyChangeTrait, withHistoryBacklog } from './HistoryDrain.js';
import {
  FieldElementSchema,
  OffsetSchema,
  OwedHistoryChangeSchema,
  PendingDustSchema,
  ProtocolVersionFieldSchema,
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_FORMAT_VERSIONS,
  type SyncKind,
  SyncKindSchema,
  upgradeSnapshotV1ToV2,
} from '../SnapshotFormat.js';
// Re-exported because the version this variant writes is part of its serialization surface, as on the V2 twin.
export { SNAPSHOT_FORMAT_VERSION } from '../SnapshotFormat.js';

export type SerializationCapability<TWallet, TAux, TSerialized> = {
  serialize(wallet: TWallet): TSerialized;
  deserialize(aux: TAux, data: TSerialized): Either.Either<TWallet, WalletError>;
};

const StateSchema = Schema.declare(
  (input: unknown): input is ledger.DustLocalState => input instanceof ledger.DustLocalState,
).annotations({
  identifier: 'ledger.DustLocalState',
});

export const Uint8ArraySchema = Schema.declare(
  (input: unknown): input is Uint8Array => input instanceof Uint8Array,
).annotations({
  identifier: 'Uint8Array',
});

const StateFromUInt8Array: Schema.Schema<ledger.DustLocalState, Uint8Array> = Schema.asSchema(
  Schema.transformOrFail(Uint8ArraySchema, StateSchema, {
    encode: (state) => {
      return Effect.try({
        try: () => {
          return state.serialize();
        },
        catch: (err) => {
          return new ParseResult.Unexpected(err, 'Could not serialize local state');
        },
      });
    },
    decode: (bytes) =>
      Effect.try({
        try: () => ledger.DustLocalState.deserialize(bytes),
        catch: (err) => {
          return new ParseResult.Unexpected(err, 'Could not deserialize local state');
        },
      }),
  }),
);

const HexedState: Schema.Schema<ledger.DustLocalState, string> = pipe(
  Schema.Uint8ArrayFromHex,
  Schema.compose(StateFromUInt8Array),
);

const SnapshotSchema = Schema.Struct({
  // The version names the snapshot's shape, not the variant that wrote it, and the constants live in
  // `../SnapshotFormat.ts` so the twins cannot drift apart. Both variants write this shape; a `v1` payload is upgraded
  // in one step before this schema sees it (`upgradeSnapshotV1ToV2`).
  version: SnapshotFormat.versionField('dust', SNAPSHOT_FORMAT_VERSION),
  writtenBy: SnapshotFormat.writtenByField(),
  publicKey: Schema.Struct({
    publicKey: FieldElementSchema,
  }),
  state: HexedState,
  protocolVersion: ProtocolVersionFieldSchema,
  networkId: Schema.String,
  // The position the synchronization named by `syncKind` resumes from: see {@link offsetOf}.
  offset: Schema.optional(OffsetSchema),
  // Which synchronization moved the position, because the two that this variant can run resume from different ones.
  syncKind: SyncKindSchema,
  pendingDust: Schema.Array(PendingDustSchema),
  // The dust the wallet has applied and not yet written to its transaction history (see `CoreWallet.historyBacklog`),
  // so a wallet restored from this snapshot writes it. Optional: absent when the wallet owes nothing, and absent from
  // every snapshot written before it existed.
  historyBacklog: Schema.optional(Schema.Array(OwedHistoryChangeSchema)),
});

type Snapshot = Schema.Schema.Type<typeof SnapshotSchema>;

/**
 * The position a wallet's synchronization resumes from, as a snapshot saves it in `offset`.
 *
 * @remarks
 *   Event replay resumes from the last event it applied, `appliedIndex`. A projections pass resumes from the height of
 *   the block its last pass synced to, `highestIndex`; its `appliedIndex` is a count of the work a pass has done, which
 *   the next pass works out again from the ledger state, so it is not saved.
 * @param wallet The wallet being saved.
 * @returns What the snapshot records as `offset`.
 */
const offsetOf = (wallet: CoreWallet): bigint =>
  wallet.syncKind === 'projections' ? wallet.progress.highestIndex : wallet.progress.appliedIndex;

/**
 * The progress a snapshot's `offset` restores, put back where the synchronization that saved it reads it.
 *
 * @param syncKind Which synchronization saved `offset`.
 * @param offset The saved position; `0` when the snapshot recorded none.
 * @returns The restored progress, every index it does not carry at `0`.
 */
const progressFromOffset = (
  syncKind: SyncKind,
  offset: bigint,
): Omit<SyncProgress.SyncProgressData, 'isConnected'> => ({
  appliedIndex: syncKind === 'projections' ? 0n : offset,
  highestRelevantWalletIndex: 0n,
  highestIndex: syncKind === 'projections' ? offset : 0n,
  highestRelevantIndex: 0n,
});

export const makeDefaultV3SerializationCapability = (): SerializationCapability<CoreWallet, null, string> => {
  return {
    serialize: (wallet) => {
      const buildSnapshot = (w: CoreWallet): Snapshot => ({
        version: SNAPSHOT_FORMAT_VERSION,
        writtenBy: SnapshotFormat.V3_SNAPSHOT_WRITER,
        publicKey: w.publicKey,
        state: w.state,
        protocolVersion: w.protocolVersion,
        networkId: w.networkId,
        offset: offsetOf(w),
        syncKind: w.syncKind,
        pendingDust: w.pendingDust,
        ...(w.historyBacklog !== undefined && HistoryBacklog.size(w.historyBacklog) > 0
          ? { historyBacklog: HistoryBacklog.entries(w.historyBacklog) }
          : {}),
      });

      return SnapshotFormat.writeSnapshot(SnapshotSchema, buildSnapshot(wallet), wallet.unknownFields);
    },
    deserialize: (aux, serialized): Either.Either<CoreWallet, WalletError> => {
      return pipe(
        serialized,
        SnapshotFormat.readSnapshotWithUnknownFields({
          surface: 'dust',
          reads: SNAPSHOT_FORMAT_VERSIONS,
          schema: SnapshotSchema,
          upgrade: upgradeSnapshotV1ToV2,
        }),
        Either.flatMap(({ snapshot, unknownFields }) =>
          Either.try({
            try: () =>
              SnapshotFormat.withUnknownFields(
                withHistoryBacklog(
                  CoreWallet.restore(
                    snapshot.state,
                    snapshot.publicKey,
                    [...snapshot.pendingDust],
                    progressFromOffset(snapshot.syncKind, snapshot.offset ?? 0n),
                    snapshot.protocolVersion,
                    snapshot.networkId,
                    snapshot.syncKind,
                  ),
                  HistoryBacklog.fromEntries(historyChangeTrait, snapshot.historyBacklog ?? []),
                ),
                unknownFields,
              ),
            catch: (err) => new OtherWalletError({ message: 'Error while restoring core wallet', cause: err }),
          }),
        ),
      );
    },
  };
};
