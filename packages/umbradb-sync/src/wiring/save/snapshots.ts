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
/** What a save reads of the SDK's own snapshots: where each stands, and the transactions it still owes the history. */
import { Either, Schema } from 'effect';

const Position = Schema.optionalWith(Schema.BigInt, { default: () => 0n });

const SnapshotSchema = Schema.parseJson(
  Schema.Struct({
    /** Of the shielded and the Dust snapshot: a height under this package. */
    offset: Position,
    /** Of the unshielded snapshot: the position of its last transaction. */
    appliedId: Position,
    historyBacklog: Schema.optionalWith(Schema.Array(Schema.Struct({ hash: Schema.optional(Schema.String) })), {
      default: () => [],
    }),
  }),
);

export interface SnapshotFacts {
  readonly offset: number;
  readonly appliedId: number;
  readonly owed: readonly string[];
}

export const snapshotFacts = (snapshot: string): Either.Either<SnapshotFacts, Error> =>
  Schema.decodeUnknownEither(SnapshotSchema)(snapshot).pipe(
    Either.map(({ offset, appliedId, historyBacklog }) => ({
      offset: Number(offset),
      appliedId: Number(appliedId),
      owed: historyBacklog.flatMap(({ hash }) => hash ?? []),
    })),
  );
