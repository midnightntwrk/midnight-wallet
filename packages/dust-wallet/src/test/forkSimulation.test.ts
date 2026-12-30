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
 * A dust wallet crossing a hard fork and re-discovering its dust from the replayed timeline.
 *
 * @remarks
 *   Every other test of this machinery specifies one seam. This drives all of them at once: a real ledger-v8 dust chain
 *   registers Night for dust generation, the V1 variant syncs the events it produced, the timeline reaches the boundary
 *   version, the wallet hands over to the ledger-v9 variant with a state holding _no dust_, and that variant finds the
 *   same dust again by syncing the indexer's replay.
 *
 *   Which is the whole point of the corrected design: nothing about the dust crosses the boundary. The migration is
 *   allowed to carry identity and a place in the timeline, and the dust is re-discovered by ordinary synchronization.
 *   If the wallet ends up whole here, it did so through the sync path it uses every day.
 *
 *   **Unit tier, and complete — with no integration companion.** The shielded proof needs one: its replay re-mints
 *   equivalent coins, so only the ledger team's real v8-to-v9 state translation can say whether the tree it rebuilds is
 *   the tree the fork actually produced. Dust needs no such thing, because the two ledger versions turn out to encode a
 *   `dustInitialUtxo` event identically apart from its header — so the replay here is the same event bytes, and the V2
 *   wallet's dust is comparable to the V1 wallet's directly, UTXO for UTXO and root for root. The `describe` block
 *   below establishes exactly that, and it is the load-bearing assumption of the whole file: if a ledger release ever
 *   changes the encoding, it fails and the model is retired rather than quietly becoming a fiction.
 *
 *   **What this proof does not do, and why.** The shielded proof ends by spending the re-discovered coins into the chain
 *   and watching it accept them, which is what ties the wallet's rebuilt Merkle path to a root the ledger holds. There
 *   is no dust analogue available here: dust is spent as the fee half of a transaction, which a chain has to validate,
 *   and this harness has no ledger-v9 chain — the replay is an event log, which is what an indexer serves and all a
 *   fork's aftermath consists of. What stands in its place is stronger than the spend on one axis and weaker on
 *   another: the V2 wallet's own commitment-tree root is asserted equal to the V1 wallet's, so the tree the path would
 *   be built against is byte-identical, but no ledger is asked to accept anything.
 */

import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import {
  DustSecretKey as V8SecretKey,
  Event as V8Event,
  LedgerParameters as V8LedgerParameters,
} from '@midnightntwrk/ledger-v8';
import {
  DustSecretKey as V9SecretKey,
  LedgerParameters as V9LedgerParameters,
  Event as V9Event,
} from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Deferred, Duration, Array as EArray, Effect, Option, Queue, Ref, Schedule, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { CoreWallet as V1CoreWallet } from '../v1/CoreWallet.js';
import { V1Tag } from '../v1/RunningV1Variant.js';
import * as V1TransactionHistory from '../v1/TransactionHistory.js';
import { DUST_EVENT_COUNT, buildDustChain, dustSeed, freshWallet as freshV1Wallet } from '../v1/test/dustEvents.js';
import { CoreWallet as V2CoreWallet } from '../v2/CoreWallet.js';
import { V2Tag } from '../v2/RunningV2Variant.js';
import * as V2TransactionHistory from '../v2/TransactionHistory.js';
import { dustParameters as v9DustParameters, freshWallet as freshV2Wallet } from '../v2/test/dustEvents.js';
import { type TimelineEvent, numberedFrom, reframeAsV9 } from './forkReplay.js';
import { type ForkedState, makeForkWallet } from './forkHarness.js';
import { type DustStorage, dustStorage, receivedPerTransaction } from './historyStorage.js';
import {
  balanceAt,
  commitmentTreeRoot,
  dustCount,
  dustIdentities,
  dustIndices,
  generationTreeRoot,
} from './forkWalletAssertions.js';

// Building a real dust chain (rewards + registrations through WASM) fits vitest's 5s default on a laptop but not on
// a CI runner — the whole file measured ~23s there. Sized like the shielded fork proof's override, with CI headroom.
vi.setConfig({ testTimeout: 30_000 });

const networkId = NetworkId.NetworkId.Undeployed;

/**
 * The boundary, stated once.
 *
 * `forkVersion` is where the V2 variant is registered _and_ the version the indexer reports the replayed events under —
 * the same number reaching the runtime through registration and through the timeline, which is the whole point of D5.
 * It is deliberately an arbitrary number: the real fork's protocol version is not final, and nothing here may depend on
 * it.
 */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);

/** A version bump the V1 variant owns: inside `[MinSupportedVersion, forkVersion)`, so it must not migrate. */
const withinRangeVersion = ProtocolVersion.ProtocolVersion(5n);

/** What the indexer reports the ledger-v8 history under. */
const v8Version = Number(ProtocolVersion.MinSupportedVersion);

/**
 * The event id the replay opens at.
 *
 * @remarks
 *   One past the ledger-v8 history, because there is only one id space: the indexer numbers its replay onwards from the
 *   id it had reached when the fork happened. This is therefore also where a migrated wallet's parked cursor is
 *   waiting.
 */
const boundaryId = DUST_EVENT_COUNT + 1;

/** Where the replay ends, and so where a wallet that consumed all of it lands. */
const replayEndId = boundaryId + DUST_EVENT_COUNT - 1;

/** Every dust UTXO the fixture's registrations produce, in commitment order. */
const dustIndicesAtFork = [0n, 1n, 2n, 3n];

/** The ledger-v8 history as the indexer served it: the fixture's events, numbered from one, at the ledger-v8 version. */
const v8History = (eventBytes: readonly Uint8Array[]): readonly TimelineEvent[] =>
  numberedFrom(eventBytes, 1, v8Version);

/** The replay: the same events again, renumbered from the boundary and reported at the ledger-v9 version. */
const replayOf = (eventBytes: readonly Uint8Array[]): readonly TimelineEvent[] =>
  numberedFrom(eventBytes, boundaryId, Number(forkVersion));

/** Re-reports the last event of a run at `version`, which is how a timeline announces a version change. */
const reportedAt = (events: readonly TimelineEvent[], version: ProtocolVersion.ProtocolVersion) =>
  events.map((event, index) => (index === events.length - 1 ? { ...event, protocolVersion: Number(version) } : event));

/**
 * What a wallet that read this whole history holds, computed by ledger-v8 and nothing else.
 *
 * @remarks
 *   The independent oracle. The fixture's dust is sampled fresh per chain — the backing Night nonces are random — so
 *   there are no constants to write down the way the shielded proof writes down its coin values. This stands in for
 *   them: `CoreWallet` folding the events directly, with no variant, no runtime and no fork anywhere near it. A V2
 *   wallet that agrees with this agrees with a reading the fork machinery had no hand in producing.
 */
const walletOfHistory = (eventBytes: readonly Uint8Array[], at: Date): V1CoreWallet => {
  const [wallet] = V1CoreWallet.applyEventsWithChanges(
    freshV1Wallet(),
    V8SecretKey.fromSeed(dustSeed()),
    eventBytes.map((bytes) => V8Event.deserialize(bytes)),
    at,
  );
  return wallet;
};

describe('the two ledger versions agree on what a dust event says', () => {
  it('derives the same dust public key from one seed, which is what makes the replayed dust the same dust', () => {
    // The lemma everything below rests on. A `dustInitialUtxo` event names its owner's dust public key, and a wallet
    // only takes the events addressed to its own; if the two ledger versions derived different keys from one seed, the
    // replay would be somebody else's dust and the V2 wallet would end up empty.
    const seed = dustSeed();

    expect(V9SecretKey.fromSeed(seed).publicKey).toBe(V8SecretKey.fromSeed(seed).publicKey);
  });

  it('values dust against the same initial parameters', () => {
    // Dust's local state is parameterised where shielded's is not, and the migration supplies the ledger-v9 parameters
    // rather than carrying the ledger-v8 ones. Comparing balances across the boundary only means something because the
    // two sets agree.
    const v8Parameters = V8LedgerParameters.initialParameters().dust;
    const v9Parameters = V9LedgerParameters.initialParameters().dust;

    expect(v9Parameters.nightDustRatio).toBe(v8Parameters.nightDustRatio);
    expect(v9Parameters.generationDecayRate).toBe(v8Parameters.generationDecayRate);
    expect(v9Parameters.dustGracePeriodSeconds).toBe(v8Parameters.dustGracePeriodSeconds);
  });

  it('refuses the other version framing, which is why a replayed event has to be re-framed at all', async () => {
    const chain = await buildDustChain();

    // Not a modelling convenience: a ledger-v9 wallet cannot be handed a ledger-v8 event, full stop. Whatever replays
    // the timeline after a fork has to re-emit it under the new version, and this is the wall that says so.
    expect(() => V9Event.deserialize(chain.eventBytes[0])).toThrowError(/midnight:event/);
  });

  it('builds the same dust from a re-framed event as from the original', async () => {
    const chain = await buildDustChain();

    const v1Wallet = walletOfHistory(chain.eventBytes, chain.syncTime);
    const [v2Wallet] = V2CoreWallet.applyEventsWithChanges(
      freshV2Wallet(),
      V9SecretKey.fromSeed(dustSeed()),
      chain.eventBytes.map((bytes) => V9Event.deserialize(reframeAsV9(bytes))),
      chain.syncTime,
    );

    // The claim the replay model stands on, and the reason this package needs no state translation to prove a fork:
    // re-framing changes the header and nothing else, so ledger-v9 reconstructs the very dust ledger-v8 did.
    expect(dustIdentities(v2Wallet)).toEqual(dustIdentities(v1Wallet));
    expect(commitmentTreeRoot(v2Wallet)).toBe(commitmentTreeRoot(v1Wallet));
    expect(generationTreeRoot(v2Wallet)).toBe(generationTreeRoot(v1Wallet));
    expect(balanceAt(v2Wallet, chain.syncTime)).toBe(balanceAt(v1Wallet, chain.syncTime));
  });
});

describe('a dust wallet crossing a hard fork', () => {
  it(
    'starts the new variant with no dust and re-discovers it from the replayed timeline',
    async () =>
      Effect.gen(function* () {
        const chain = yield* Effect.promise(() => buildDustChain());
        const replay = replayOf(chain.eventBytes);
        const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
        const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

        const wallet = yield* makeForkWallet({
          v8: Stream.fromQueue(wire),
          replayed: Deferred.await(replayed),
          networkId,
          forkVersion,
          seed: dustSeed(),
          dustParameters: {
            v8: V8LedgerParameters.initialParameters().dust,
            v9: v9DustParameters(),
          },
          syncTime: chain.syncTime,
        });
        yield* Effect.addFinalizer(() => wallet.stop);
        yield* wallet.start;

        // --- ledger-v8: the ledger-v8 variant syncs the ledger-v8 chain's events -----------------------------------
        yield* Queue.offer(wire, v8History(chain.eventBytes));

        const v1State = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
        expect(yield* wallet.activeTag).toBe(V1Tag);
        expect(dustIndices(v1State.state)).toEqual(dustIndicesAtFork);
        expect(v1State.state.progress.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));
        // Everything the V1 wallet knows, recorded before the hand-over destroys the ledger-v8 objects holding it.
        const v8Dust = dustIdentities(v1State.state);
        const v8CommitmentRoot = commitmentTreeRoot(v1State.state);
        const v8GenerationRoot = generationTreeRoot(v1State.state);
        const v8Balance = balanceAt(v1State.state, chain.syncTime);
        expect(v8CommitmentRoot).toBeDefined();
        expect(v8Balance).toBeGreaterThan(0n);

        // --- the fork: the indexer's first ledger-v9 event reaches the still-open ledger-v8 subscription ------------
        // It is the replay's own opening event, framed as ledger-v9 frames it, which the V1 variant cannot read. The
        // ledger-v8 variant will not apply it — it is past the end of that variant's range — so all that reaches the
        // wallet from it is the version it was reported under.
        yield* Queue.offer(wire, [replay[0]]);
        yield* Deferred.succeed(replayed, replay);

        const migration = yield* wallet.awaitMigration;
        expect(yield* wallet.activeTag).toBe(V2Tag);

        // What the V1 variant handed over: its identity, the version that triggered the hand-over, and a cursor
        // parked on the last event it applied — the boundary event was observed and annotated, deliberately not applied.
        expect(migration.from.dustPublicKey).toBe(V8SecretKey.fromSeed(dustSeed()).publicKey);
        expect(migration.from.protocolVersion).toBe(forkVersion);
        expect(migration.from.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));

        // And what it produced: a wallet holding no dust at all — no UTXOs, nothing pending, neither tree standing —
        // because exactly that dust is about to arrive again as replayed events, and carrying it would double-count what
        // the replay is delivering.
        const empty = freshV2Wallet();
        expect(migration.to.dustCount).toBe(0);
        expect(migration.to.pendingDustCount).toBe(0);
        expect(migration.to.commitmentTreeRoot).toBe(commitmentTreeRoot(empty));
        expect(migration.to.generationTreeRoot).toBe(generationTreeRoot(empty));
        // **Parked, not rewound.** The one place the two cursor semantics are directly distinguishable: the state the
        // migration produced, before any sync has touched it. The replay continues the indexer's event ids from where the
        // fork found them, so this wallet resumes on the cursor its predecessor stopped at. A migration that reset to
        // zero fails here — and only here, because a cursor behind the replay still reads all of it.
        expect(migration.to.appliedIndex).toBe(migration.from.appliedIndex);
        expect(migration.to.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));
        // Identity is the one thing that does cross: without this key the replay decrypts into nothing.
        expect(migration.to.dustPublicKey).toBe(V9SecretKey.fromSeed(dustSeed()).publicKey);
        expect(migration.to.networkId).toBe(networkId);
        // Kept so the restarted variant sits inside its own activation range instead of signalling backwards at once.
        expect(migration.to.protocolVersion).toBe(forkVersion);
        // The empty state is valued against the parameters the migration was handed, not against anything carried over.
        expect(migration.to.nightDustRatio).toBe(v9DustParameters().nightDustRatio);

        // --- ledger-v9: the dust is re-discovered, not carried -----------------------------------------------------
        const v2State = yield* wallet.awaitState(
          (state) => state.version >= forkVersion && dustCount(state.state) === DUST_EVENT_COUNT,
        );
        // The same dust, not merely the same amount of it: same nonces, same backing Night, same creation times, same
        // initial values, at the same commitment indices.
        expect(dustIdentities(v2State.state)).toEqual(v8Dust);
        // And the same trees, which is what a spend's Merkle path would be built against.
        expect(commitmentTreeRoot(v2State.state)).toBe(v8CommitmentRoot);
        expect(generationTreeRoot(v2State.state)).toBe(v8GenerationRoot);
        // Valued at the same instant on both sides, because dust generates and decays and a balance means nothing
        // without one.
        expect(balanceAt(v2State.state, chain.syncTime)).toBe(v8Balance);
        // Read onwards from the boundary rather than from the start of anything: the replay opens where the parked
        // cursor is waiting and runs to its own end.
        expect(v2State.state.progress.appliedIndex).toBe(BigInt(replayEndId));
      }).pipe(Effect.scoped, Effect.runPromise),
    60_000,
  );

  it(
    'does not migrate on a version bump that stays inside the running variant range',
    async () =>
      Effect.gen(function* () {
        // Same timeline, same registration, one number different: the indexer reports a version the V1 variant
        // still owns. The version is written onto the state either way — what must not happen is a hand-over.
        const chain = yield* Effect.promise(() => buildDustChain());
        const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
        const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

        const wallet = yield* makeForkWallet({
          v8: Stream.fromQueue(wire),
          replayed: Deferred.await(replayed),
          networkId,
          forkVersion,
          seed: dustSeed(),
          dustParameters: {
            v8: V8LedgerParameters.initialParameters().dust,
            v9: v9DustParameters(),
          },
          syncTime: chain.syncTime,
        });
        yield* Effect.addFinalizer(() => wallet.stop);
        yield* wallet.start;

        yield* Queue.offer(wire, reportedAt(v8History(chain.eventBytes), withinRangeVersion));

        const state = yield* wallet.awaitState(
          (current) =>
            current.state.protocolVersion === withinRangeVersion && dustCount(current.state) === DUST_EVENT_COUNT,
        );

        // Seen and annotated on the wallet's own state — the annotation the runtime reads — and, being inside the range,
        // it decided nothing. (Asserted here rather than on `ProtocolState.version`, which the runtime publishes one
        // state emission behind a within-range bump.)
        expect(state.state.protocolVersion).toBe(withinRangeVersion);
        expect(yield* wallet.activeTag).toBe(V1Tag);
        expect(yield* wallet.migration).toStrictEqual(Option.none());
        // The bumped event was applied rather than deferred, so nothing was left behind for a variant that never ran.
        expect(state.state.progress.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));
        expect(dustIndices(state.state)).toEqual(dustIndicesAtFork);
      }).pipe(Effect.scoped, Effect.runPromise),
    60_000,
  );

  it(
    'migrates a wallet whose first sync already contains the fork',
    async () =>
      Effect.gen(function* () {
        // Scenario 2: a wallet started from seed after the v9 fork has happened. Its V1 variant meets the whole
        // ledger-v8 history and the boundary in a single batch, so the split happens *within* one update rather than
        // across two.
        const chain = yield* Effect.promise(() => buildDustChain());
        const replay = replayOf(chain.eventBytes);
        const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();

        const wallet = yield* makeForkWallet({
          v8: Stream.fromQueue(wire),
          replayed: Effect.succeed(replay),
          networkId,
          forkVersion,
          seed: dustSeed(),
          dustParameters: {
            v8: V8LedgerParameters.initialParameters().dust,
            v9: v9DustParameters(),
          },
          syncTime: chain.syncTime,
        });
        yield* Effect.addFinalizer(() => wallet.stop);
        yield* wallet.start;

        yield* Queue.offer(wire, [...v8History(chain.eventBytes), replay[0]]);

        const migration = yield* wallet.awaitMigration;
        expect(migration.from.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));
        expect(migration.to.dustCount).toBe(0);
        // Reached in one batch rather than two, and the cursor still parks on the boundary: where the split happened
        // does not change what the next variant inherits.
        expect(migration.to.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));

        // The end state is the same as the live transition reaches, which is the point: how the timeline was delivered is
        // not supposed to change what the wallet ends up holding.
        const v2State = yield* wallet.awaitState(
          (state) => state.version >= forkVersion && dustCount(state.state) === DUST_EVENT_COUNT,
        );
        expect(yield* wallet.activeTag).toBe(V2Tag);
        // Compared against the history folded straight into a `CoreWallet`, because this run never exposes a ledger-v8
        // state to compare with — the boundary arrived in the wallet's very first batch.
        const expected = walletOfHistory(chain.eventBytes, chain.syncTime);
        expect(dustIdentities(v2State.state)).toEqual(dustIdentities(expected));
        expect(commitmentTreeRoot(v2State.state)).toBe(commitmentTreeRoot(expected));
        expect(balanceAt(v2State.state, chain.syncTime)).toBe(balanceAt(expected, chain.syncTime));
        expect(v2State.state.progress.appliedIndex).toBe(BigInt(replayEndId));
      }).pipe(Effect.scoped, Effect.runPromise),
    60_000,
  );
});

const transactionDetailsOf = (hash: string) => ({
  hash,
  block: { hash: 'block-hash', height: 1, timestamp: 1_700_000_000 },
  status: 'SUCCESS' as const,
  identifiers: [] as readonly string[],
  fees: null,
});

/** The built-in history services of both variants, writing into `storage`. */
const builtInHistories = (storage: DustStorage) => {
  const configuration = { txHistoryStorage: storage, indexerClientConnection: { indexerHttpUrl: 'http://unused:0' } };
  return {
    v1: V1TransactionHistory.makeDefaultTransactionHistoryService(configuration, () => undefined),
    v2: V2TransactionHistory.makeDefaultTransactionHistoryService(configuration, () => undefined),
  };
};

/**
 * A dust wallet on the V1 variant over the fixture's chain, its history going through `histories`, stopped when the
 * test ends.
 */
const walletOverTheChain = (
  histories: Readonly<{
    v1History: V1TransactionHistory.TransactionHistoryService;
    v2History?: V2TransactionHistory.TransactionHistoryService;
  }>,
) =>
  Effect.gen(function* () {
    const chain = yield* Effect.promise(() => buildDustChain());
    const replay = replayOf(chain.eventBytes);
    const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
    const replayed = yield* Deferred.make<readonly TimelineEvent[]>();
    const v1SyncStopped = yield* Deferred.make<void>();
    const wallet = yield* makeForkWallet({
      v8: Stream.fromQueue(wire).pipe(Stream.ensuring(Deferred.succeed(v1SyncStopped, undefined))),
      replayed: Deferred.await(replayed),
      networkId,
      forkVersion,
      seed: dustSeed(),
      dustParameters: { v8: V8LedgerParameters.initialParameters().dust, v9: v9DustParameters() },
      syncTime: chain.syncTime,
      ...histories,
    });
    yield* Effect.addFinalizer(() => wallet.stop);
    yield* wallet.start;
    return {
      wallet,
      /** The ledger-v8 history reaches the V1 variant: each of the fixture's registrations pays the wallet. */
      paid: Queue.offer(wire, v8History(chain.eventBytes)).pipe(
        Effect.zipRight(wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT)),
      ),
      /** The indexer's first ledger-v9 event reaches the V1 variant, which hands over on it. */
      boundary: Queue.offer(wire, [replay[0]]),
      /** The indexer's replay of the timeline becomes available to the V2 variant. */
      replay: Deferred.succeed(replayed, replay),
      /**
       * Completes once the V1 variant's sync has stopped. Closing the V1 variant at a hand-over stops its sync before
       * it waits on anything else it runs, so this is the moment the hand-over has begun.
       */
      v1SyncStopped: Deferred.await(v1SyncStopped),
    };
  });

/** Each of `hashes` recorded once, with the one dust UTxO its registration gave the wallet. */
const eachRecordedOnce = (hashes: readonly string[]) =>
  hashes.toSorted((a, b) => a.localeCompare(b)).map((hash) => [hash, 1] as const);

/** What `check` gives once `until` holds of it, or after two seconds, whichever comes first. */
const eventually = <A>(check: Effect.Effect<A>, until: (value: A) => boolean): Effect.Effect<A> =>
  check.pipe(
    Effect.filterOrFail(until),
    Effect.retry(Schedule.spaced(Duration.millis(10)).pipe(Schedule.upTo(Duration.seconds(2)))),
    Effect.orElse(() => check),
  );

/** The hashes of what a snapshot owes its transaction history. */
const owedIn = (snapshot: string): readonly string[] =>
  ((JSON.parse(snapshot) as { historyBacklog?: readonly { hash: string }[] }).historyBacklog ?? []).map(
    (owed) => owed.hash,
  );

/** The hashes of the timeline's events that begin with `prefix`, in order. */
const hashesNoted = (events: readonly string[], prefix: string): readonly string[] =>
  events.filter((event) => event.startsWith(prefix)).map((event) => event.slice(prefix.length));

/** A V2 state that has applied the replay and written everything it owes. */
const v2SettledAndOwingNothing = (state: ForkedState): boolean =>
  state.version >= forkVersion &&
  dustCount(state.state) === DUST_EVENT_COUNT &&
  HistoryBacklog.size(state.state.historyBacklog ?? HistoryBacklog.empty()) === 0;

describe('a dust wallet’s transaction history across a hard fork', () => {
  it('should carry what the V1 variant owes across the fork, cut its V1 lookups, and write it through the V2 variant before the replay arrives, each transaction kept once', async () =>
    Effect.gen(function* () {
      // The V1 variant's lookups never answer: whatever it owes when it closes, it has not written.
      const v1LookUpsStarted = yield* Ref.make<readonly string[]>([]);
      const v1LookUpsCut = yield* Ref.make<readonly string[]>([]);
      const v1Writes = yield* Ref.make(0);
      const v2Written = yield* Ref.make<readonly V2TransactionHistory.HistoryChange[]>([]);
      const storage = dustStorage();
      const builtIn = builtInHistories(storage);
      const { wallet, paid, boundary, replay } = yield* walletOverTheChain({
        v1History: {
          getTransactionDetails: (hash) =>
            Ref.update(v1LookUpsStarted, (hashes) => [...hashes, hash]).pipe(
              Effect.zipRight(
                Effect.never.pipe(Effect.onInterrupt(() => Ref.update(v1LookUpsCut, (hashes) => [...hashes, hash]))),
              ),
            ),
          write: () => Ref.update(v1Writes, (n) => n + 1),
          put: () => Ref.update(v1Writes, (n) => n + 1),
        },
        v2History: {
          getTransactionDetails: (hash) => Effect.succeed(transactionDetailsOf(hash)),
          write: (change, metadata) =>
            Ref.update(v2Written, (written) => [...written, change]).pipe(
              Effect.zipRight(builtIn.v2.write?.(change, metadata) ?? Effect.void),
            ),
          put: (changes, metadata, protocolVersion) => builtIn.v2.put(changes, metadata, protocolVersion),
        },
      });

      yield* paid;
      // The premise: the V1 variant is looking up each transaction when the fork arrives.
      expect(yield* eventually(Ref.get(v1LookUpsStarted), (hashes) => hashes.length >= DUST_EVENT_COUNT)).toHaveLength(
        DUST_EVENT_COUNT,
      );
      yield* boundary;
      const migration = yield* wallet.awaitMigration;
      // The replay is held back: whatever the V2 variant writes now, it writes from what the V1 variant owed.
      const drained = yield* eventually(Ref.get(v2Written), (written) => written.length >= DUST_EVENT_COUNT);
      yield* replay;
      yield* wallet.awaitState(v2SettledAndOwingNothing);

      expect(new Set(migration.from.owedHashes).size).toBe(DUST_EVENT_COUNT);
      expect(migration.to.owedHashes).toEqual(migration.from.owedHashes);
      expect(drained.map(({ hash }) => hash).toSorted()).toEqual(migration.from.owedHashes.toSorted());
      // Written as the V1 variant applied them, at ledger-v8, not as the replay applies them again.
      expect(drained.map(({ protocolVersion }) => protocolVersion)).toEqual(
        EArray.replicate(v8Version, DUST_EVENT_COUNT),
      );
      // The replay owes the same transactions again; writing them again keeps each UTxO once.
      expect((yield* Ref.get(v1LookUpsCut)).toSorted()).toEqual((yield* Ref.get(v1LookUpsStarted)).toSorted());
      expect(yield* Ref.get(v1Writes)).toBe(0);
      expect(yield* receivedPerTransaction(storage)).toEqual(eachRecordedOnce(migration.from.owedHashes));
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should hand over only once each V1 write already in storage has landed, and let the V2 variant write none of those transactions before, because a write cut off may land after a later one', async () =>
    Effect.gen(function* () {
      // Both variants write through the built-in services into one storage, as an application's would. The V1 writes
      // are held in storage until the test lets them land, once the v9 fork has arrived.
      const storage = dustStorage();
      const builtIn = builtInHistories(storage);
      const storageAnswers = yield* Deferred.make<void>();
      const timeline = yield* Ref.make<readonly string[]>([]);
      const note = (event: string) => Ref.update(timeline, (events) => [...events, event]);
      const v1InStorage = <E>(hash: string, write: Effect.Effect<void, E>) =>
        note(`v1 write started ${hash}`).pipe(
          Effect.zipRight(Deferred.await(storageAnswers)),
          Effect.zipRight(write),
          Effect.zipRight(note(`v1 write landed ${hash}`)),
        );
      const v2InStorage = <E>(hash: string, write: Effect.Effect<void, E>) =>
        note(`v2 write started ${hash}`).pipe(Effect.zipRight(write));
      const { wallet, paid, boundary, replay, v1SyncStopped } = yield* walletOverTheChain({
        v1History: {
          getTransactionDetails: (hash) => Effect.succeed(transactionDetailsOf(hash)),
          write: (change, metadata) => v1InStorage(change.hash, builtIn.v1.write?.(change, metadata) ?? Effect.void),
          put: (changes, metadata, protocolVersion) =>
            v1InStorage(changes.source, builtIn.v1.put(changes, metadata, protocolVersion)),
        },
        v2History: {
          getTransactionDetails: (hash) => Effect.succeed(transactionDetailsOf(hash)),
          write: (change, metadata) => v2InStorage(change.hash, builtIn.v2.write?.(change, metadata) ?? Effect.void),
          put: (changes, metadata, protocolVersion) =>
            v2InStorage(changes.source, builtIn.v2.put(changes, metadata, protocolVersion)),
        },
      });
      // Registered after the wallet's own stop, so it runs first: a stop waiting on these writes cannot hold the test.
      yield* Effect.addFinalizer(() => Deferred.succeed(storageAnswers, undefined));

      yield* paid;
      // The premise: a write per transaction is in storage, and none has landed.
      const inStorage = hashesNoted(
        yield* eventually(
          Ref.get(timeline),
          (events) => hashesNoted(events, 'v1 write started ').length >= DUST_EVENT_COUNT,
        ),
        'v1 write started ',
      );
      expect(new Set(inStorage).size).toBe(DUST_EVENT_COUNT);

      yield* boundary;
      yield* replay;
      // The hand-over has begun: the runtime is closing the V1 variant. Time to finish it is given, bounded, before the
      // storage answers.
      const handOverBegun = yield* v1SyncStopped.pipe(Effect.timeoutOption(Duration.seconds(5)));
      yield* Effect.sleep(Duration.millis(300));
      const tagWhileInStorage = yield* wallet.activeTag;
      const migratedWhileInStorage = Option.isSome(yield* wallet.migration);
      yield* Deferred.succeed(storageAnswers, undefined);
      yield* wallet.awaitMigration;
      yield* wallet.awaitState(v2SettledAndOwingNothing);

      expect(Option.isSome(handOverBegun)).toBe(true);
      expect(tagWhileInStorage).toBe(V1Tag);
      expect(migratedWhileInStorage).toBe(false);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      const events = yield* Ref.get(timeline);
      expect(hashesNoted(events, 'v1 write landed ').toSorted()).toEqual(inStorage.toSorted());
      expect(
        hashesNoted(events, 'v2 write started ').filter(
          (hash) => events.indexOf(`v1 write landed ${hash}`) > events.indexOf(`v2 write started ${hash}`),
        ),
      ).toEqual([]);
      expect(yield* receivedPerTransaction(storage)).toEqual(eachRecordedOnce(inStorage));
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should wait for each V1 write already in storage when stop() is called, however long it takes, and leave nothing a restored wallet would record twice, because a write cut off may land after a later one', async () =>
    Effect.gen(function* () {
      const storage = dustStorage();
      const builtIn = builtInHistories(storage);
      const release = yield* Deferred.make<void>();
      const started = yield* Ref.make<readonly string[]>([]);
      const landed = yield* Ref.make<readonly string[]>([]);
      const landingOnRelease = <E>(hash: string, write: Effect.Effect<void, E>) =>
        Ref.update(started, (hashes) => [...hashes, hash]).pipe(
          Effect.zipRight(Deferred.await(release)),
          Effect.zipRight(write),
          Effect.zipRight(Ref.update(landed, (hashes) => [...hashes, hash])),
        );
      const { wallet, paid } = yield* walletOverTheChain({
        v1History: {
          getTransactionDetails: (hash) => Effect.succeed(transactionDetailsOf(hash)),
          write: (change, metadata) =>
            landingOnRelease(change.hash, builtIn.v1.write?.(change, metadata) ?? Effect.void),
          put: (changes, metadata, protocolVersion) =>
            landingOnRelease(changes.source, builtIn.v1.put(changes, metadata, protocolVersion)),
        },
      });
      // Registered after the wallet's own stop, so it runs first: a stop waiting on these writes cannot hold the test.
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));

      yield* paid;
      // The premise: the V1 variant runs, a write per transaction is in storage, and none has landed.
      expect(yield* wallet.activeTag).toBe(V1Tag);
      const inStorage = yield* eventually(Ref.get(started), (hashes) => hashes.length >= DUST_EVENT_COUNT);
      expect(new Set(inStorage).size).toBe(DUST_EVENT_COUNT);
      expect(yield* Ref.get(landed)).toEqual([]);

      // The storage answers a second and a half after the wallet is asked to stop.
      yield* Deferred.succeed(release, undefined).pipe(Effect.delay(Duration.millis(1500)), Effect.forkDaemon);
      yield* wallet.stop;

      expect((yield* Ref.get(landed)).toSorted()).toEqual(inStorage.toSorted());
      expect(yield* receivedPerTransaction(storage)).toEqual(eachRecordedOnce(inStorage));

      // The snapshot taken after stop() may still owe what landed during it: the wallet stops publishing its state
      // before it waits on those writes. A wallet restored from it writes them again, which records nothing twice.
      const stoppedSnapshot = yield* Effect.promise(() => wallet.dust.serializeState());
      const restored = wallet.walletClass.restore(stoppedSnapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      yield* Effect.promise(() => restored.start(wallet.keys));
      const restoredSnapshot = yield* eventually(
        Effect.promise(() => restored.serializeState()),
        (snapshot) => owedIn(snapshot).length === 0,
      );

      expect(owedIn(restoredSnapshot)).toEqual([]);
      // What the snapshot still owed is written again, and nothing else.
      expect((yield* Ref.get(landed)).slice(inStorage.length).toSorted()).toEqual(owedIn(stoppedSnapshot).toSorted());
      expect(yield* receivedPerTransaction(storage)).toEqual(eachRecordedOnce(inStorage));
    }).pipe(Effect.scoped, Effect.runPromise));
});
