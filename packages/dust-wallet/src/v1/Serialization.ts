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
import { SnapshotFormat } from '@midnightntwrk/wallet-sdk-abstractions';
import * as ledger from '@midnightntwrk/ledger-v8';
import { OtherWalletError, type WalletError } from './WalletError.js';
import { CoreWallet } from './CoreWallet.js';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { historyChangeTrait, withHistoryBacklog } from './HistoryDrain.js';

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

// The format version lives beside the twins, not in either of them, so the V2 variant can read it without loading
// ledger-v8. Re-exported here because the version is part of this variant's serialization surface.
export { SNAPSHOT_FORMAT_VERSION } from '../SnapshotFormat.js';
import {
  FieldElementSchema,
  OffsetSchema,
  OwedHistoryChangeSchema,
  PendingDustSchema,
  ProtocolVersionFieldSchema,
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_FORMAT_VERSIONS,
  SyncKindSchema,
  upgradeSnapshotV1ToV2,
} from '../SnapshotFormat.js';

const SnapshotSchema = Schema.Struct({
  // Both variants write this shape; a `v1` payload is upgraded in one step before this schema sees it
  // (`upgradeSnapshotV1ToV2` in `../SnapshotFormat.ts`).
  version: SnapshotFormat.versionField('dust', SNAPSHOT_FORMAT_VERSION),
  writtenBy: SnapshotFormat.writtenByField(),
  publicKey: Schema.Struct({
    publicKey: FieldElementSchema,
  }),
  state: HexedState,
  protocolVersion: ProtocolVersionFieldSchema,
  networkId: Schema.String,
  offset: Schema.optional(OffsetSchema),
  // Which synchronization saved `offset`. Shared with the V2 variant, which can run either; this one only ever replays
  // events, so it always writes `events`, its `offset` is always an event id, and it has nothing to check on the way in:
  // a snapshot this variant can decode holds a ledger-v8 state, which only event replay produces.
  syncKind: SyncKindSchema,
  pendingDust: Schema.Array(PendingDustSchema),
  // The dust the wallet has applied and not yet written to its transaction history (see `CoreWallet.historyBacklog`),
  // so a wallet restored from this snapshot writes it. Optional: absent when the wallet owes nothing, and absent from
  // every snapshot written before it existed.
  historyBacklog: Schema.optional(Schema.Array(OwedHistoryChangeSchema)),
});

type Snapshot = Schema.Schema.Type<typeof SnapshotSchema>;

export const makeDefaultV1SerializationCapability = (): SerializationCapability<CoreWallet, null, string> => {
  return {
    serialize: (wallet) => {
      const buildSnapshot = (w: CoreWallet): Snapshot => ({
        version: SNAPSHOT_FORMAT_VERSION,
        writtenBy: SnapshotFormat.V1_SNAPSHOT_WRITER,
        publicKey: w.publicKey,
        state: w.state,
        protocolVersion: w.protocolVersion,
        networkId: w.networkId,
        offset: w.progress?.appliedIndex,
        syncKind: 'events',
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
                    {
                      appliedIndex: snapshot.offset ?? 0n,
                      highestRelevantWalletIndex: 0n,
                      highestIndex: 0n,
                      highestRelevantIndex: 0n,
                    },
                    snapshot.protocolVersion,
                    snapshot.networkId,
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
