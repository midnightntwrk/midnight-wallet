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
import { IndexerLiveness } from '@midnightntwrk/wallet-sdk-abstractions';
import { DEFAULT_LIVENESS_CONFIGURATION } from '@midnightntwrk/wallet-sdk-capabilities';
import { Effect, Stream, SubscriptionRef } from 'effect';
import type { UmbraConnection } from '../types.js';
import type { SyncUpdate } from './movements.js';

/** A height, and when it was read by the platform's monotonic clock. */
interface Reading {
  readonly height: number;
  readonly atMs: number;
}

interface Readings {
  /** The height every change up to which was read; undefined after a failure. */
  readonly changes: Reading | undefined;
  /** The node's finalized head; undefined after a failure. */
  readonly node: Reading | undefined;
}

/** What the readiness of the unshielded part is judged by. */
export interface Readiness {
  /** Every change up to `height` was read. */
  readonly changesRead: (height: number) => Effect.Effect<void>;
  readonly changesFailed: Effect.Effect<void>;
  /**
   * The verdict, again whenever it changes: `Unknown`, which keeps the wallet from reading synced, unless the changes
   * and the node's finalized head were both read in the last `silenceMs` and neither failed since; else how far the
   * changes are behind the head.
   */
  readonly verdicts: Stream.Stream<SyncUpdate>;
}

export const makeReadiness = ({ node, options, platform, timing }: UmbraConnection): Readiness => {
  const readings = Effect.runSync(SubscriptionRef.make<Readings>({ changes: undefined, node: undefined }));

  const note = (part: keyof Readings, height: number | undefined): Effect.Effect<void> =>
    SubscriptionRef.update(readings, (before) => ({
      ...before,
      [part]: height === undefined ? undefined : { height, atMs: platform.monotonic() },
    }));

  const isFresh = (reading: Reading | undefined): reading is Reading =>
    reading !== undefined && platform.monotonic() - reading.atMs <= timing.silenceMs;

  const judge = ({ changes, node: head }: Readings): IndexerLiveness.IndexerLiveness =>
    isFresh(changes) && isFresh(head)
      ? IndexerLiveness.evaluate({
          indexerHeight: BigInt(changes.height),
          finalizedHeight: BigInt(head.height),
          maxBehindBlocks: BigInt(options.maxBehindBlocks),
          maxAheadBlocks: DEFAULT_LIVENESS_CONFIGURATION.maxAheadBlocks,
        })
      : IndexerLiveness.Unknown();

  const ticks = Stream.tick(timing.nodeHeadMs);
  const nodeReads = ticks.pipe(
    Stream.mapEffect(() =>
      Effect.tryPromise(() => node.finalized()).pipe(
        Effect.matchEffect({
          onFailure: () => note('node', undefined),
          onSuccess: ({ height }) => note('node', height),
        }),
      ),
    ),
    Stream.drain,
  );

  return {
    changesRead: (height) => note('changes', height),
    changesFailed: note('changes', undefined),
    verdicts: Stream.merge(readings.changes, ticks.pipe(Stream.mapEffect(() => SubscriptionRef.get(readings)))).pipe(
      Stream.merge(nodeReads),
      Stream.map(judge),
      Stream.changesWith(IndexerLiveness.equivalent),
      Stream.map((verdict) => ({ type: 'IndexerLiveness' as const, verdict })),
    ),
  };
};
