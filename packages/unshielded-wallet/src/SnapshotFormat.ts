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
import { Schema } from 'effect';

/**
 * Every format version an unshielded snapshot has been written in, oldest first.
 *
 * The format version names the encoded shape of the snapshot and is not `protocolVersion`, which is the chain's
 * hard-fork number and lives inside it. Declared here, with no ledger import, so that both variants share one source of
 * truth and neither pulls the other's ledger into its module graph to read it.
 */
export const SNAPSHOT_FORMAT_VERSIONS = ['v1', 'v2'] as const;

/**
 * The format version the V1 variant writes: the verifying key is a bare string, implicitly a schnorr key, because
 * ledger-v8 knows no other scheme. Snapshots written before the field existed have this shape, so a missing `version`
 * reads as this one.
 */
export const V1_SNAPSHOT_FORMAT_VERSION = 'v1';

/**
 * The format version the V2 variant introduced: the verifying key carries the signature scheme it is for, as `{ tag,
 * value }`, because ledger-v9 signs with more than one. A retyped field is a new format version;
 * {@link upgradeSnapshotV1ToV2} is the one step between the two, and this is the version it stamps. Frozen: a later bump
 * adds a version and a step of its own and leaves this one as it is.
 */
export const V2_SNAPSHOT_FORMAT_VERSION = 'v2';

/**
 * The current format version of the surface, the one the V2 variant writes today. This is the constant a bump moves;
 * the upgrade steps never read it, because each stamps the version it upgrades to.
 */
export const SNAPSHOT_FORMAT_VERSION = V2_SNAPSHOT_FORMAT_VERSION;

const ResultStatusSchema = Schema.Literal('SUCCESS', 'FAILURE', 'PARTIAL_SUCCESS');

/** A UTxO an owed transaction created or spent, with what the indexer reported about it. */
const OwedUtxoSchema = Schema.Struct({
  utxo: Schema.Struct({
    value: Schema.BigInt,
    owner: Schema.String,
    type: Schema.String,
    intentHash: Schema.String,
    outputNo: Schema.Number,
  }),
  meta: Schema.Struct({
    ctime: Schema.Date,
    registeredForDustGeneration: Schema.Boolean,
  }),
});

/**
 * One transaction the wallet has applied and owes its transaction history until it is written: the sync update whole,
 * exactly as sync delivered it, because that is what the history service's `put` is handed.
 *
 * @remarks
 *   Written in the snapshot's own encodings, bigints and dates as strings, rather than the indexer's wire format, so that
 *   a change to the wire cannot change what a snapshot holds. Ledger-free, and shared by both variants, so that the
 *   wallet can keep it in its snapshot and carry it across the v9 hand-over.
 */
export const OwedHistoryUpdateSchema = Schema.Struct({
  type: Schema.Literal('UnshieldedTransaction'),
  transaction: Schema.Struct({
    id: Schema.Number,
    hash: Schema.String,
    type: Schema.Literal('RegularTransaction', 'SystemTransaction', 'BridgeClaimTransaction'),
    protocolVersion: Schema.Number,
    identifiers: Schema.optional(Schema.Array(Schema.String)),
    block: Schema.Struct({ hash: Schema.String, height: Schema.Number, timestamp: Schema.Date }),
    fees: Schema.optional(Schema.Struct({ paidFees: Schema.BigInt, estimatedFees: Schema.BigInt })),
    transactionResult: Schema.optional(
      Schema.Struct({
        status: ResultStatusSchema,
        segments: Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.Number, success: Schema.Boolean }))),
      }),
    ),
  }),
  createdUtxos: Schema.Array(OwedUtxoSchema),
  spentUtxos: Schema.Array(OwedUtxoSchema),
  status: ResultStatusSchema,
});

/** One transaction the wallet owes its transaction history. See {@link OwedHistoryUpdateSchema}. */
export type OwedHistoryUpdate = Schema.Schema.Type<typeof OwedHistoryUpdateSchema>;

/** What the upgrade step looks for: a snapshot object whose key is still the bare string `v1` wrote. */
const V1KeyedSnapshot = Schema.Struct({
  version: Schema.optional(Schema.Literal(V1_SNAPSHOT_FORMAT_VERSION)),
  publicKey: Schema.Struct({ publicKey: Schema.String }),
});

/**
 * Whether a decoded snapshot carries the key shape only the V1 variant ever wrote.
 *
 * @remarks
 *   The V2 variant has tagged the verifying key with its scheme since before either variant named itself in a snapshot,
 *   so a bare-string key is V1's signature. The upgrade step reads it to know what to retag; routing (`../Restore.ts`)
 *   reads it to send a snapshot that names no writer home to V1.
 * @param json The snapshot as decoded from its JSON string.
 * @returns Whether the snapshot is a `v1`-shaped object with a bare-string verifying key.
 */
export const isV1Keyed: (json: unknown) => json is typeof V1KeyedSnapshot.Type = Schema.is(V1KeyedSnapshot);
const isRecord = Schema.is(Schema.Record({ key: Schema.String, value: Schema.Unknown }));

/**
 * Upgrades a decoded unshielded snapshot from format version `v1` to `v2`.
 *
 * @remarks
 *   A pure function on the decoded JSON, run before any schema, so the schema only ever has to describe one shape. It
 *   fills in what is missing and never overwrites what is there: a bare-string key becomes a schnorr-tagged one, the
 *   version becomes `v2`, and everything else — known fields and unknown alike — passes through untouched. A key that
 *   already carries its tag is left alone whatever the label says, which is what lets a payload written before the
 *   label existed read as `v2`. Anything that is not a `v1` snapshot object is handed back as it came, for the schema
 *   after it to refuse with a precise reason; and applying the step twice is applying it once.
 * @param json The snapshot as decoded from its JSON string.
 * @returns The same snapshot in the current format, or the input unchanged when the step does not apply.
 */
export const upgradeSnapshotV1ToV2 = (json: unknown): unknown => {
  if (!isRecord(json)) return json;
  if (isV1Keyed(json)) {
    const { publicKey, ...rest } = json;
    return {
      ...rest,
      version: V2_SNAPSHOT_FORMAT_VERSION,
      publicKey: { ...publicKey, publicKey: { tag: 'schnorr', value: publicKey.publicKey } },
    };
  }
  // A tagged key under no label at all is the pre-release shape; under `v1` it is a mislabel. Either way the key is
  // already what `v2` says, so only the label moves. A label this step does not own is left for the schema.
  const version = json['version'];
  return version === undefined || version === V1_SNAPSHOT_FORMAT_VERSION
    ? { ...json, version: V2_SNAPSHOT_FORMAT_VERSION }
    : json;
};
