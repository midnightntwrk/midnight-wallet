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

/**
 * A dust wallet following one timeline from ledger-v8 through ledger-v9 to ledger-v10.
 *
 * @remarks
 *   `forkSimulation.test.ts` proves the v9 fork, where the wallet hands over holding no dust and re-discovers it from the
 *   indexer's replay; `v10Crossing.test.ts` proves the v10 fork, starting on the V2 variant. This joins them: the same
 *   wallet syncs ledger-v8 dust on the V1 variant, re-discovers it on the V2 variant from the replay, and is still
 *   holding it on the V3 variant once the replay has run on past `forks.v10`.
 *
 *   The v10 fork re-emits nothing, so the replay's tail is what the V3 variant reads, framed as ledger-v10 frames it. Its
 *   first events are applied by the V2 variant and never shown to ledger-v10, which could not read them; so a V3 wallet
 *   holding all of the dust has carried what the V2 variant had applied across the V2 to V3 migration.
 */

import { LedgerParameters as V8LedgerParameters } from '@midnightntwrk/ledger-v8';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Deferred, Effect, Queue, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { V1Tag } from '../v1/RunningV1Variant.js';
import { DUST_EVENT_COUNT, buildDustChain, dustSeed } from '../v1/test/dustEvents.js';
import { dustParameters as v9DustParameters } from '../v2/test/dustEvents.js';
import { V3Tag } from '../v3/RunningV3Variant.js';
import { type TimelineEvent, numberedFrom } from './forkReplay.js';
import { makeForkWallet } from './forkHarness.js';
import {
  balanceAt,
  commitmentTreeRoot,
  dustCount,
  dustIdentities,
  generationTreeRoot,
} from './forkWalletAssertions.js';

// Building a real dust chain (rewards + registrations through WASM) is slow on a CI runner; sized like the other fork
// proofs of this package.
vi.setConfig({ testTimeout: 30_000 });

const networkId = NetworkId.NetworkId.Undeployed;

/** Both boundaries, as the versions the wallet registers its variants at. Arbitrary on purpose. */
const forks: ProtocolVersion.ForkSchedule = {
  v9: ProtocolVersion.ProtocolVersion(7n),
  v10: ProtocolVersion.ProtocolVersion(11n),
};

/** What the indexer reports each stretch of the timeline under: the native ledger-v8 version, then one in each epoch. */
const v8Version = Number(ProtocolVersion.MinSupportedVersion);
const v9Version = 9;
/** Deliberately past `forks.v10` rather than exactly at it. */
const v10Version = 12;

/** How many of the replay's events the chain reports before it reaches `forks.v10`. */
const replayedOnV9 = 2;

/** Where the replay ends: the ledger-v8 history's ids, then the same events again. */
const replayEndId = 2 * DUST_EVENT_COUNT;

/** The ledger-v8 history as the indexer served it, numbered from one. */
const v8History = (eventBytes: readonly Uint8Array[]): readonly TimelineEvent[] =>
  numberedFrom(eventBytes, 1, v8Version);

/**
 * The indexer's replay after the v9 fork: the same events again, numbered on from the ledger-v8 history, the first
 * {@link replayedOnV9} of them reported on ledger-v9 and the rest past `forks.v10`.
 */
const replayOf = (eventBytes: readonly Uint8Array[]): readonly TimelineEvent[] => [
  ...numberedFrom(eventBytes.slice(0, replayedOnV9), DUST_EVENT_COUNT + 1, v9Version),
  ...numberedFrom(eventBytes.slice(replayedOnV9), DUST_EVENT_COUNT + 1 + replayedOnV9, v10Version),
];

describe('a dust wallet following one timeline across both forks', () => {
  it('should hold on the V3 variant the dust it re-discovered on the V2 variant, so the V2 to V3 migration carried it', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const replay = replayOf(chain.eventBytes);
      const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
      const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

      const wallet = yield* makeForkWallet({
        v8: Stream.fromQueue(wire),
        replayed: Deferred.await(replayed),
        networkId,
        forkVersion: forks.v9,
        v10ForkVersion: forks.v10,
        seed: dustSeed(),
        dustParameters: { v8: V8LedgerParameters.initialParameters().dust, v9: v9DustParameters() },
        syncTime: chain.syncTime,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;

      yield* Queue.offer(wire, v8History(chain.eventBytes));
      const v1State = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V1Tag);
      // Recorded before the hand-over destroys the ledger-v8 objects holding it.
      const v8Dust = dustIdentities(v1State.state);
      const v8CommitmentRoot = commitmentTreeRoot(v1State.state);
      const v8GenerationRoot = generationTreeRoot(v1State.state);
      const v8Balance = balanceAt(v1State.state, chain.syncTime);

      // The replay's opening event reaches the ledger-v8 subscription first, which is how the V1 variant learns of the
      // v9 fork; then the replay exists, running on past `forks.v10`.
      yield* Queue.offer(wire, [replay[0]]);
      yield* Deferred.succeed(replayed, replay);

      // The v9 fork wiped dust, so the V2 variant opens holding none and re-discovers it from the replay.
      const v2Migration = yield* wallet.awaitMigration;
      expect(v2Migration.to.dustCount).toBe(0);
      expect(v2Migration.to.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));

      // The V2 variant hands over holding exactly the dust it re-discovered on ledger-v9, parked on the last event it
      // applied; the v10 fork keeps that dust, so the V3 variant opens holding it rather than holding none.
      const v3Migration = yield* wallet.awaitV3Migration;
      expect(v3Migration.from.dustCount).toBe(replayedOnV9);
      expect(v3Migration.from.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT + replayedOnV9));
      expect(v3Migration.to.dustCount).toBe(replayedOnV9);
      expect(v3Migration.to.appliedIndex).toBe(v3Migration.from.appliedIndex);

      const v3State = yield* wallet.awaitState(
        (state) => state.version >= forks.v10 && state.state.progress.appliedIndex === BigInt(replayEndId),
      );

      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect(dustIdentities(v3State.state)).toEqual(v8Dust);
      expect(commitmentTreeRoot(v3State.state)).toBe(v8CommitmentRoot);
      expect(generationTreeRoot(v3State.state)).toBe(v8GenerationRoot);
      expect(balanceAt(v3State.state, chain.syncTime)).toBe(v8Balance);
    }).pipe(Effect.scoped, Effect.runPromise));
});
