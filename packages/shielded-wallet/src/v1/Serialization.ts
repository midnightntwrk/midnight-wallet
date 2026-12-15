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
import { type WalletError } from './WalletError.js';
import * as ledger from '@midnightntwrk/ledger-v8';
import { CoreWallet } from './CoreWallet.js';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { historyChangeTrait, withHistoryBacklog } from './HistoryDrain.js';
import { HistoryChangeSchema } from '../types/ShieldedWalletTypes.js';
import { type NetworkId, SnapshotFormat } from '@midnightntwrk/wallet-sdk-abstractions';

export type SerializationCapability<TWallet, TAux, TSerialized> = {
  serialize(wallet: TWallet): TSerialized;
  deserialize(aux: TAux, data: TSerialized): Either.Either<TWallet, WalletError>;
};

export type DefaultSerializationConfiguration = {
  networkId: NetworkId.NetworkId;
};

const StateSchema = Schema.declare(
  (input: unknown): input is ledger.ZswapLocalState => input instanceof ledger.ZswapLocalState,
).annotations({
  identifier: 'ledger.ZswapLocalState',
});

const Uint8ArraySchema = Schema.declare(
  (input: unknown): input is Uint8Array => input instanceof Uint8Array,
).annotations({
  identifier: 'Uint8Array',
});

const StateFromUInt8Array = (): Schema.Schema<ledger.ZswapLocalState, Uint8Array> =>
  Schema.asSchema(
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
          try: () => ledger.ZswapLocalState.deserialize(bytes),
          catch: (err) => {
            return new ParseResult.Unexpected(err, 'Could not deserialize local state');
          },
        }),
    }),
  );

const HexedState = (): Schema.Schema<ledger.ZswapLocalState, string> =>
  pipe(Schema.Uint8ArrayFromHex, Schema.compose(StateFromUInt8Array()));

// The format version lives beside the twins, not in either of them, so the V2 variant can read it without loading
// ledger-v8. Re-exported here because the version is part of this variant's serialization surface.
export { SNAPSHOT_FORMAT_VERSION } from '../SnapshotFormat.js';
import { SNAPSHOT_FORMAT_VERSION } from '../SnapshotFormat.js';

export const makeDefaultV1SerializationCapability = (): SerializationCapability<CoreWallet, null, string> => {
  const SnapshotSchema = Schema.Struct({
    version: SnapshotFormat.versionField('shielded', SNAPSHOT_FORMAT_VERSION),
    writtenBy: SnapshotFormat.writtenByField(),
    publicKeys: Schema.Struct({
      coinPublicKey: Schema.String,
      encryptionPublicKey: Schema.String,
    }),
    state: HexedState(),
    protocolVersion: Schema.BigInt,
    offset: Schema.optional(Schema.BigInt),
    networkId: Schema.String,
    coinHashes: Schema.Record({
      key: Schema.String,
      value: Schema.Struct({ nullifier: Schema.String, commitment: Schema.String }),
    }),
    // 1.0.0 embedded the transaction history here, as hex-encoded proven ledger transactions. The field was dropped
    // from this schema when history moved to its own storage, and because Effect Schema ignores keys it does not
    // know, those snapshots restored without complaint and lost the history on the next write. Declaring it optional
    // carries it back out untouched. Optional, not defaulted: a snapshot written without it keeps its exact bytes.
    txHistory: Schema.optional(Schema.Array(Schema.String)),
    // For each booked coin, when sync first saw the booking and its transaction's TTL (see `CoreWallet.bookings`), from
    // which its deadline is derived, so a restart neither extends nor shortens how long a coin stays locked. Optional:
    // absent when nothing is recorded, and absent from every snapshot written before it existed, whose bookings are
    // counted as first seen by the first update after loading.
    bookings: Schema.optional(
      Schema.Record({
        key: Schema.String,
        value: Schema.Struct({
          seen: Schema.optionalWith(Schema.Date, { exact: true }),
          ttl: Schema.optionalWith(Schema.Date, { exact: true }),
        }),
      }),
    ),
    // The V2 variant's mid-crossing marker. This variant is never in that state and never reads this, but the twins
    // share one format version, so a V2-written snapshot is this schema's shape too — and a key this schema did not
    // declare would be ignored on the way in and dropped on the way out, which is exactly how `txHistory` above was
    // lost. Declared here so it is carried instead. See `CoreWallet.foreignCoinHashesPending`.
    coinHashesPending: Schema.optional(Schema.Literal(true)),
    // The transaction-history sections the wallet has applied and not yet written (see `CoreWallet.historyBacklog`), so
    // a wallet restored from this snapshot writes them. Optional: absent when the wallet owes nothing, and absent from
    // every snapshot written before it existed.
    historyBacklog: Schema.optional(Schema.Array(HistoryChangeSchema)),
  });

  type Snapshot = Schema.Schema.Type<typeof SnapshotSchema>;
  return {
    serialize: (wallet) => {
      const buildSnapshot = (w: CoreWallet): Snapshot => ({
        version: SNAPSHOT_FORMAT_VERSION,
        writtenBy: SnapshotFormat.V1_SNAPSHOT_WRITER,
        publicKeys: w.publicKeys,
        state: w.state,
        protocolVersion: w.protocolVersion,
        networkId: w.networkId,
        coinHashes: w.coinHashes,
        // Optional fields are spread in only when present, so the snapshot object never carries an `undefined` key:
        // the bytes must not depend on `JSON.stringify` dropping one.
        ...(w.progress?.appliedIndex !== undefined ? { offset: w.progress.appliedIndex } : {}),
        ...(w.legacyTxHistory !== undefined ? { txHistory: w.legacyTxHistory } : {}),
        ...(w.foreignCoinHashesPending !== undefined ? { coinHashesPending: w.foreignCoinHashesPending } : {}),
        ...(w.bookings !== undefined ? { bookings: w.bookings } : {}),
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
          surface: 'shielded',
          reads: [SNAPSHOT_FORMAT_VERSION],
          schema: SnapshotSchema,
        }),
        Either.flatMap(({ snapshot, unknownFields }) =>
          pipe(
            CoreWallet.restoreWithCoinHashes(
              snapshot.publicKeys,
              snapshot.state,
              snapshot.coinHashes,
              {
                appliedIndex: snapshot.offset ?? 0n,
                highestRelevantWalletIndex: 0n,
                highestIndex: 0n,
                highestRelevantIndex: 0n,
                isConnected: false,
              },
              snapshot.protocolVersion,
              snapshot.networkId,
              snapshot.txHistory,
              snapshot.coinHashesPending,
            ),
            Either.map((wallet: CoreWallet) =>
              SnapshotFormat.withUnknownFields(
                withHistoryBacklog(
                  snapshot.bookings !== undefined ? { ...wallet, bookings: snapshot.bookings } : wallet,
                  HistoryBacklog.fromEntries(historyChangeTrait, snapshot.historyBacklog ?? []),
                ),
                unknownFields,
              ),
            ),
          ),
        ),
      );
    },
  };
};
