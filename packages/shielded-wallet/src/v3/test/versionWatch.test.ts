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
 * Noticing a protocol version the event timeline never mentions.
 *
 * @remarks
 *   A shielded wallet learns which version the chain is on from the events it is served, and the zswap event subscription
 *   carries no progress arm — it says nothing at all when there is nothing to say. On a chain that forks and then
 *   produces no shielded traffic, that wallet never hears about the fork: it stays on the V2 variant, and everything
 *   the facade builds through it stays routed to ledger-v9. That is what the version watcher removes, by asking the
 *   chain its version on a timer and feeding the answer into the same state-recording path the events use.
 *
 *   The gate is the load-bearing half. Recording a version past the boundary is what triggers the hand-over, and the
 *   hand-over parks the sync cursor where it stands: any event still unread below the tip would then be re-fetched by
 *   the V3 variant as bytes of the version that preceded it, which its ledger cannot deserialize — and, worse, an
 *   unread ledger-v9 event may be carrying a coin that would never enter the carried state. So the signal may be
 *   adopted only when the wallet is provably caught up on the source's **event ids**, which is why the signal carries
 *   the highest event id the source holds and not merely a version.
 */

import * as ledger from '@midnightntwrk/ledger-v10';
import { NetworkId, ProtocolVersion, type SyncProgress } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  BlockHash,
  ZswapEventTip,
  ZswapEvents,
  type BlockHashQuery,
  type BlockHashQueryVariables,
  type ZswapEventTipSubscription,
  type ZswapEventTipSubscriptionVariables,
  type ZswapEventsSubscription,
  type ZswapEventsSubscriptionVariables,
} from '@midnightntwrk/wallet-sdk-indexer-client';
import { type SubscriptionClient } from '@midnightntwrk/wallet-sdk-indexer-client/effect';
import { type ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { Chunk, Duration, Effect, Fiber, Ref, Stream, TestClock, TestContext } from 'effect';
import { describe, expect, it } from 'vitest';
import { CoreWallet } from '../CoreWallet.js';
import { VersionSignalSyncUpdate, makeEventsSyncCapability, makeEventsSyncService } from '../Sync.js';

const networkId = NetworkId.NetworkId.Undeployed;

/** The variant under test owns `[0, 2_000_000)`. A version at or past that end is what triggers the hand-over. */
const activeRange = ProtocolVersion.makeRange(
  ProtocolVersion.ProtocolVersion(0n),
  ProtocolVersion.ProtocolVersion(2_000_000n),
);
const v9Version = 1_000_000;
const v10Version = 2_001_000;

const keys = (): ledger.ZswapSecretKeys => ledger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 9));

const progressAt = (appliedIndex: bigint): SyncProgress.SyncProgressData => ({
  appliedIndex,
  highestRelevantWalletIndex: appliedIndex,
  highestIndex: appliedIndex,
  highestRelevantIndex: appliedIndex,
  isConnected: true,
});

/** A wallet that has read the timeline up to `appliedIndex` and recorded the ledger-v9 version doing so. */
const syncedWallet = (appliedIndex: bigint): CoreWallet =>
  CoreWallet.restore(
    new ledger.ZswapLocalState(),
    keys(),
    progressAt(appliedIndex),
    ProtocolVersion.ProtocolVersion(BigInt(v9Version)),
    networkId,
  );

/**
 * A wallet that has read nothing, already on `version` — what a start that asked the chain its version builds, so the
 * version watcher has no version news to give it.
 */
const freshWalletAt = (version: number): CoreWallet =>
  CoreWallet.withProtocolVersion(
    CoreWallet.initEmpty(keys(), networkId),
    ProtocolVersion.ProtocolVersion(BigInt(version)),
  );

// =============================================================================
// The fold
// =============================================================================

describe('folding a version signal into the wallet state', () => {
  const capability = makeEventsSyncCapability();

  it('records a post-boundary version once the wallet is caught up on the event ids', () => {
    const caughtUp = syncedWallet(41n);

    const [state, result] = capability.applyUpdate(
      caughtUp,
      VersionSignalSyncUpdate.create(v10Version, 41),
      activeRange,
    );

    // The version is the whole of it: recording one outside the activation range is what makes the runtime hand over.
    expect(state.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(BigInt(v10Version)));
    // A signal is an observation about the chain, not a piece of it. Nothing that describes what the wallet holds or
    // where its reading has got to may move.
    expect(state.progress).toEqual(caughtUp.progress);
    expect([...state.state.coins]).toEqual([]);
    expect(state.state.firstFree).toBe(caughtUp.state.firstFree);
    expect(result.changes).toEqual([]);
    expect(result.protocolVersion).toBe(v9Version);
  });

  it('ignores a signal while events below the source tip are still unread', () => {
    // The gate. Handing over here would park the cursor at 41 and leave events 42..97 to be re-fetched by the
    // V3 variant as bytes of the version that preceded it — unreadable, and possibly carrying coins.
    const behind = syncedWallet(41n);

    const [state, result] = capability.applyUpdate(behind, VersionSignalSyncUpdate.create(v10Version, 97), activeRange);

    expect(state).toBe(behind);
    expect(state.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(BigInt(v9Version)));
    expect(result.changes).toEqual([]);
  });

  it('adopts a signal from a chain that holds no zswap events at all', () => {
    // Nothing has ever been indexed, so nothing can be unread: a fresh wallet on a forked chain that has never seen
    // shielded traffic is exactly the wallet that would otherwise sit on ledger-v9 forever.
    const fresh = CoreWallet.initEmpty(keys(), networkId);

    const [state] = capability.applyUpdate(fresh, VersionSignalSyncUpdate.create(v10Version, null), activeRange);

    expect(state.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(BigInt(v10Version)));
  });

  it('adopts a signal on a wallet still awaiting its coin hashes, and leaves the marker standing', () => {
    // A byte-crossed wallet is complete except for its coin hashes, which need keys a signal does not carry. The
    // observation is safe to record — the tree already exists — and the marker survives for the first keyed batch.
    const crossing = { ...syncedWallet(41n), coinHashesPending: true as const };

    const [state, result] = capability.applyUpdate(
      crossing,
      VersionSignalSyncUpdate.create(v10Version, 41),
      activeRange,
    );

    expect(state.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(BigInt(v10Version)));
    expect(state.coinHashesPending).toBe(true);
    expect(result.changes).toEqual([]);
  });

  it('leaves the state alone when the chain reports a version it has already passed', () => {
    // A reconnect against a lagging replica must not be able to drag a wallet back below a boundary it has crossed.
    const caughtUp = syncedWallet(41n);

    const [state] = capability.applyUpdate(caughtUp, VersionSignalSyncUpdate.create(7, 41), activeRange);

    expect(state).toBe(caughtUp);
    expect(state.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(BigInt(v9Version)));
  });

  it('should report a wallet that has read nothing synced when the source holds no zswap event, even on the version it already holds, because an empty commitment tree leaves nothing to read', () => {
    // The event timeline of such a chain never delivers anything, so this signal is the only thing that can tell the
    // wallet it is at the tip.
    const fresh = freshWalletAt(v9Version);

    const [state, result] = capability.applyUpdate(fresh, VersionSignalSyncUpdate.create(v9Version, null), activeRange);

    expect(state.progress.isConnected).toBe(true);
    expect(state.progress.isStrictlyComplete()).toBe(true);
    // Connected where it already stood: nothing was read, so neither the cursor nor the tip moves.
    expect(state.progress.appliedIndex).toBe(0n);
    expect(state.progress.highestRelevantWalletIndex).toBe(0n);
    expect(state.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(BigInt(v9Version)));
    expect(result.changes).toEqual([]);
  });

  it('should leave a fresh wallet disconnected on a signal from a source with unread events, because only an empty timeline proves it is at the tip', () => {
    // A wallet that has read nothing hears a version above its own from a source holding events up to 97. It is behind
    // by every one of them, and the signal itself says so.
    const fresh = freshWalletAt(v9Version);

    const [state] = capability.applyUpdate(fresh, VersionSignalSyncUpdate.create(v10Version, 97), activeRange);

    expect(state.progress.isConnected).toBe(false);
    expect(state.progress.isStrictlyComplete()).toBe(false);
  });

  it('should leave a wallet that has been shown events exactly as it was on an empty-tree signal, because for that wallet the answer can only be stale', () => {
    // The state a hand-over leaves: cursor and tip carried across, not yet connected. Only the timeline may connect it,
    // by re-delivering the event the cursor stands on.
    const handedOver = CoreWallet.updateProgress(syncedWallet(41n), { isConnected: false });

    const [state] = capability.applyUpdate(handedOver, VersionSignalSyncUpdate.create(v9Version, null), activeRange);

    expect(state).toBe(handedOver);
  });

  it('should leave a restored wallet disconnected on an empty-tree signal, because a cursor past zero means it has read events this chain does not hold', () => {
    // The shape a snapshot restores to: the cursor at the stored offset, no tip yet, not connected. A source whose
    // timeline is empty cannot be the one that cursor was read from, so its answer says nothing about this wallet.
    const restored = CoreWallet.updateProgress(freshWalletAt(v9Version), {
      appliedIndex: 30n,
      highestRelevantWalletIndex: 0n,
      isConnected: false,
    });

    const [state] = capability.applyUpdate(restored, VersionSignalSyncUpdate.create(v9Version, null), activeRange);

    expect(state.progress.isConnected).toBe(false);
    // Nor within the default gap, which a wallet connected at 30 against a tip of 0 would fall inside.
    expect(state.progress.isCompleteWithin()).toBe(false);
  });

  it('should leave a wallet that has applied nothing disconnected on an empty-tree signal once it has been shown a tip, because the timeline has already told it there are events to read', () => {
    // What a hand-over leaves when the variant before it applied nothing: every event it was served lay past its
    // range, so the cursor stayed at zero while the tip moved. The cursor alone reads like a fresh wallet's; the tip
    // says there are events to read.
    const shownTip = CoreWallet.updateProgress(freshWalletAt(v9Version), {
      appliedIndex: 0n,
      highestRelevantWalletIndex: 6n,
      isConnected: false,
    });

    const [state] = capability.applyUpdate(shownTip, VersionSignalSyncUpdate.create(v9Version, null), activeRange);

    expect(state.progress.isConnected).toBe(false);
    // Nor within the default gap, which a wallet connected at 0 against a tip of 6 would fall inside.
    expect(state.progress.isCompleteWithin()).toBe(false);
  });

  it('should leave a wallet already synced on an empty tree alone when the empty-tree signal repeats, because the repeat has nothing new to say', () => {
    const synced = CoreWallet.restore(
      new ledger.ZswapLocalState(),
      keys(),
      progressAt(0n),
      ProtocolVersion.ProtocolVersion(BigInt(v9Version)),
      networkId,
    );

    const [state] = capability.applyUpdate(synced, VersionSignalSyncUpdate.create(v9Version, null), activeRange);

    expect(state).toBe(synced);
  });
});

// =============================================================================
// The source
// =============================================================================

/** A tip block as the indexer serves it, with the two fields the watcher reads and the rest filled in. */
const tipBlock = (protocolVersion: number, zswapEndIndex: number): BlockHashQuery => ({
  block: {
    height: 100,
    hash: '0xabc',
    protocolVersion,
    ledgerParameters: '0x00',
    timestamp: 1_700_000_000,
    zswapEndIndex,
    dustCommitmentEndIndex: 0,
    dustGenerationEndIndex: 0,
    dustCommitmentMerkleTreeRoot: null,
    dustGenerationMerkleTreeRoot: null,
  },
});

const indexerClientConnection = {
  indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
  indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
};

/**
 * A chain that has forked and gone quiet: the event subscription is open and will never say anything again.
 *
 * @remarks
 *   `Stream.never` rather than `Stream.empty`, and the difference is the whole point: an empty stream is a source that
 *   has finished, which is not the situation. The drill's chain kept its subscription open and simply had nothing to
 *   push, so the wallet sat there with no reason to believe anything had changed.
 */
const quietChain = (
  _variables: ZswapEventsSubscriptionVariables,
): Stream.Stream<ZswapEventsSubscription, ClientError | ServerError, SubscriptionClient> => Stream.never;

type Recorder<T> = Ref.Ref<readonly T[]>;

const recorder = <T>(): Recorder<T> => Effect.runSync(Ref.make<readonly T[]>([]));

/** The indexer's answer about its tip, recording what it was asked. */
const servingTip =
  (answer: BlockHashQuery, asked: Recorder<BlockHashQueryVariables>) => (variables: BlockHashQueryVariables) =>
    Ref.update(asked, (all) => [...all, variables]).pipe(Effect.as(answer));

/** The indexer's answer about how far its zswap event timeline goes, recording the cursor it was asked from. */
const servingEventTip =
  (maxId: number, asked: Recorder<ZswapEventTipSubscriptionVariables>) =>
  (
    variables: ZswapEventTipSubscriptionVariables,
  ): Stream.Stream<ZswapEventTipSubscription, ClientError | ServerError, SubscriptionClient> =>
    Stream.unwrap(
      Ref.update(asked, (all) => [...all, variables]).pipe(
        Effect.as(Stream.make({ zswapLedgerEvents: { id: 1, maxId } })),
      ),
    );

/** Batching turned down so far that the event stream contributes nothing to what a short window collects. */
const service = (intervalMs: number) =>
  makeEventsSyncService({
    indexerClientConnection,
    batchUpdates: { size: 100, timeout: 60_000, spacing: 0 },
    versionWatch: { intervalMs },
  });

describe('watching the chain for a version the events never mention', () => {
  it('keeps signalling the tip version on a quiet chain, with the highest event id the source holds', async () => {
    const caughtUp = syncedWallet(41n);
    const tipAsked = recorder<BlockHashQueryVariables>();
    const eventTipAsked = recorder<ZswapEventTipSubscriptionVariables>();

    const collected = await service(20)
      .updates(caughtUp, keys())
      .pipe(
        Stream.filter((update): update is VersionSignalSyncUpdate => update._tag === 'VersionSignal'),
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(BlockHash.tag, servingTip(tipBlock(v10Version, 42), tipAsked)),
        Effect.provideService(ZswapEventTip.tag, servingEventTip(41, eventTipAsked)),
        Effect.provideService(ZswapEvents.tag, quietChain),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(Chunk.toArray(collected)).toEqual([
      VersionSignalSyncUpdate.create(v10Version, 41),
      VersionSignalSyncUpdate.create(v10Version, 41),
    ]);
    // The tip is what the chain is on now, so the question is asked without an offset.
    expect(Effect.runSync(Ref.get(tipAsked))).toEqual([{ offset: null }, { offset: null }]);
    // The event-id question is asked from the wallet's own cursor: the event it last applied provably exists, so the
    // answer comes back at once, and the source has the least backfill to abandon.
    expect(Effect.runSync(Ref.get(eventTipAsked))).toEqual([{ id: 40 }, { id: 40 }]);

    // Folded, this is the hand-over: a caught-up wallet records the version the chain moved to.
    const [state] = makeEventsSyncCapability().applyUpdate(caughtUp, Chunk.toArray(collected)[0], activeRange);
    expect(state.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(BigInt(v10Version)));
  });

  it('reports no event id, without asking for one, when the chain has produced no zswap commitment', async () => {
    // A tree that has never grown cannot have had a nullifier spent against it either, so a chain at index zero
    // provably holds no zswap ledger event — the one case where "nothing is unread" is answerable from the tip alone.
    const fresh = CoreWallet.initEmpty(keys(), networkId);
    const eventTipAsked = recorder<ZswapEventTipSubscriptionVariables>();

    const collected = await service(20)
      .updates(fresh, keys())
      .pipe(
        Stream.filter((update): update is VersionSignalSyncUpdate => update._tag === 'VersionSignal'),
        Stream.take(1),
        Stream.runCollect,
        Effect.provideService(BlockHash.tag, servingTip(tipBlock(v10Version, 0), recorder())),
        Effect.provideService(ZswapEventTip.tag, servingEventTip(0, eventTipAsked)),
        Effect.provideService(ZswapEvents.tag, quietChain),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(Chunk.toArray(collected)).toEqual([VersionSignalSyncUpdate.create(v10Version, null)]);
    expect(Effect.runSync(Ref.get(eventTipAsked))).toEqual([]);
  });

  it('should signal an empty commitment tree as sync starts and on every interval after, even while the chain stays on the version the wallet holds, because nothing else tells such a wallet it is at the tip', async () => {
    const intervalMs = 20;
    const intervals = 2;
    const elapsed = Duration.millis(intervals * intervalMs + intervalMs / 2);
    const eventTipAsked = recorder<ZswapEventTipSubscriptionVariables>();

    const collected = await Effect.gen(function* () {
      const listening = yield* service(intervalMs)
        .updates(freshWalletAt(v9Version), keys())
        .pipe(
          Stream.filter((update): update is VersionSignalSyncUpdate => update._tag === 'VersionSignal'),
          Stream.interruptAfter(elapsed),
          Stream.runCollect,
          Effect.fork,
        );
      yield* TestClock.adjust(elapsed);
      return yield* Fiber.join(listening);
    }).pipe(
      Effect.provideService(BlockHash.tag, servingTip(tipBlock(v9Version, 0), recorder())),
      Effect.provideService(ZswapEventTip.tag, servingEventTip(0, eventTipAsked)),
      Effect.provideService(ZswapEvents.tag, quietChain),
      Effect.scoped,
      Effect.provide(TestContext.TestContext),
      Effect.runPromise,
    );

    // One check as sync starts, then one per interval.
    expect(Chunk.toArray(collected)).toEqual(
      Array.from({ length: intervals + 1 }, () => VersionSignalSyncUpdate.create(v9Version, null)),
    );
    // The tip alone proves the tree empty, so the event-id probe is never opened.
    expect(Effect.runSync(Ref.get(eventTipAsked))).toEqual([]);
  });

  it('skips a tick the indexer will not answer, and signals on the next one', async () => {
    // A poll that fails says nothing about the chain, so it must not reach the state and must not take the sync stream
    // down with it: the retry is the next tick, which costs nothing to wait for.
    const caughtUp = syncedWallet(41n);
    const attempts = recorder<BlockHashQueryVariables>();
    const flaky = (variables: BlockHashQueryVariables) =>
      Ref.updateAndGet(attempts, (all) => [...all, variables]).pipe(
        Effect.flatMap((all) =>
          all.length === 1
            ? Effect.fail(new ServerError({ message: 'the indexer is down' }))
            : Effect.succeed(tipBlock(v10Version, 42)),
        ),
      );

    const collected = await service(20)
      .updates(caughtUp, keys())
      .pipe(
        Stream.filter((update): update is VersionSignalSyncUpdate => update._tag === 'VersionSignal'),
        Stream.take(1),
        Stream.runCollect,
        Effect.provideService(BlockHash.tag, flaky),
        Effect.provideService(ZswapEventTip.tag, servingEventTip(41, recorder())),
        Effect.provideService(ZswapEvents.tag, quietChain),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(Chunk.toArray(collected)).toEqual([VersionSignalSyncUpdate.create(v10Version, 41)]);
    expect(Effect.runSync(Ref.get(attempts))).toHaveLength(2);
  });

  it('says nothing at all when the chain is still on the version the wallet started from', async () => {
    // The signal would be a provable no-op — the state's version only ever rises — so the tick stops at the tip query
    // and never opens the event-id probe. That is what keeps a settled wallet from polling a subscription forever.
    const caughtUp = syncedWallet(41n);
    const eventTipAsked = recorder<ZswapEventTipSubscriptionVariables>();

    const collected = await service(5)
      .updates(caughtUp, keys())
      .pipe(
        Stream.filter((update) => update._tag === 'VersionSignal'),
        Stream.interruptAfter('150 millis'),
        Stream.runCollect,
        Effect.provideService(BlockHash.tag, servingTip(tipBlock(v9Version, 42), recorder())),
        Effect.provideService(ZswapEventTip.tag, servingEventTip(41, eventTipAsked)),
        Effect.provideService(ZswapEvents.tag, quietChain),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(Chunk.toArray(collected)).toEqual([]);
    expect(Effect.runSync(Ref.get(eventTipAsked))).toEqual([]);
  });

  it('does not watch at all when the interval is turned off', async () => {
    const caughtUp = syncedWallet(41n);
    const tipAsked = recorder<BlockHashQueryVariables>();

    const collected = await service(0)
      .updates(caughtUp, keys())
      .pipe(
        Stream.interruptAfter('100 millis'),
        Stream.runCollect,
        Effect.provideService(BlockHash.tag, servingTip(tipBlock(v10Version, 42), tipAsked)),
        Effect.provideService(ZswapEventTip.tag, servingEventTip(41, recorder())),
        Effect.provideService(ZswapEvents.tag, quietChain),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(Chunk.toArray(collected)).toEqual([]);
    expect(Effect.runSync(Ref.get(tipAsked))).toEqual([]);
  });
  it('takes one answer from the event-id probe and closes it before signalling', async () => {
    // The probe rides the zswap event subscription, which goes on pushing every event after the cursor for as long as
    // it is open, into an unbounded queue. Reading more than the first answer, or leaving it open, buffers the timeline
    // on every tick of the watcher.
    const pulled = Effect.runSync(Ref.make(0));
    const closed = Effect.runSync(Ref.make(false));
    const endlessTimeline = (): Stream.Stream<
      ZswapEventTipSubscription,
      ClientError | ServerError,
      SubscriptionClient
    > =>
      Stream.iterate(1, (id) => id + 1).pipe(
        Stream.tap(() => Ref.update(pulled, (n) => n + 1)),
        Stream.map((id) => ({ zswapLedgerEvents: { id, maxId: 41 } })),
        Stream.ensuring(Ref.set(closed, true)),
      );

    const closedWhenSignalled = await service(20)
      .updates(syncedWallet(41n), keys())
      .pipe(
        Stream.filter((update): update is VersionSignalSyncUpdate => update._tag === 'VersionSignal'),
        Stream.take(1),
        Stream.mapEffect(() => Ref.get(closed)),
        Stream.runCollect,
        Effect.map(Chunk.toArray),
        Effect.provideService(BlockHash.tag, servingTip(tipBlock(v10Version, 42), recorder())),
        Effect.provideService(ZswapEventTip.tag, endlessTimeline),
        Effect.provideService(ZswapEvents.tag, quietChain),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(closedWhenSignalled).toEqual([true]);
    expect(Effect.runSync(Ref.get(pulled))).toBeLessThanOrEqual(2);
  });
});

describe('the source on a chain with no shielded traffic and no new version', () => {
  it('should still send a heartbeat on every interval with the keys and the time, because releasing an expired booking needs both and nothing else arrives', async () => {
    // The tip is on the version the wallet already holds, so there is no signal to send and no event to batch: the
    // heartbeat is the only thing the wallet hears. The test clock stands in for time passing, so what arrives is
    // exactly what the elapsed intervals produce.
    const intervalMs = 20;
    const intervals = 5;
    const elapsed = Duration.millis(intervals * intervalMs + intervalMs / 2);

    const collected = await Effect.gen(function* () {
      const listening = yield* service(intervalMs)
        .updates(syncedWallet(41n), keys())
        .pipe(Stream.interruptAfter(elapsed), Stream.runCollect, Effect.fork);
      yield* TestClock.adjust(elapsed);
      return yield* Fiber.join(listening);
    }).pipe(
      Effect.provideService(BlockHash.tag, servingTip(tipBlock(v9Version, 42), recorder<BlockHashQueryVariables>())),
      Effect.provideService(ZswapEventTip.tag, servingEventTip(41, recorder<ZswapEventTipSubscriptionVariables>())),
      Effect.provideService(ZswapEvents.tag, quietChain),
      Effect.scoped,
      Effect.provide(TestContext.TestContext),
      Effect.runPromise,
    );

    const updates = Chunk.toArray(collected);
    expect(updates.map((update) => update._tag)).toEqual(Array.from({ length: intervals }, () => 'Events'));
    const heartbeats = updates.flatMap((update) => (update._tag === 'Events' ? [update] : []));
    expect(heartbeats.map((heartbeat) => heartbeat.updates)).toEqual(heartbeats.map(() => []));
    expect(heartbeats.every((heartbeat) => heartbeat.secretKeys instanceof ledger.ZswapSecretKeys)).toBe(true);
    // Each carries the source's time at its own interval: the clock a booking's lifetime is measured against.
    expect(heartbeats.map((heartbeat) => heartbeat.now.getTime())).toEqual(
      Array.from({ length: intervals }, (_, index) => (index + 1) * intervalMs),
    );
  });
});

describe('a wallet on a chain whose zswap commitment tree is empty', () => {
  it('should report synced before its first interval has passed, because the source checks the chain as soon as sync starts', async () => {
    // A chain that has never produced a shielded output: the timeline is open and silent, and the tip proves the tree
    // empty. The wallet is already on the chain's version, as a start that asked the chain builds it.
    const intervalMs = 30_000;
    const elapsed = Duration.millis(intervalMs / 2);
    const fresh = freshWalletAt(v9Version);
    const capability = makeEventsSyncCapability();

    const synced = await Effect.gen(function* () {
      const syncing = yield* service(intervalMs)
        .updates(fresh, keys())
        .pipe(
          Stream.interruptAfter(elapsed),
          Stream.runFold(fresh, (wallet, update) => capability.applyUpdate(wallet, update, activeRange)[0]),
          Effect.fork,
        );
      yield* TestClock.adjust(elapsed);
      return yield* Fiber.join(syncing);
    }).pipe(
      Effect.provideService(BlockHash.tag, servingTip(tipBlock(v9Version, 0), recorder())),
      Effect.provideService(ZswapEventTip.tag, servingEventTip(0, recorder())),
      Effect.provideService(ZswapEvents.tag, quietChain),
      Effect.scoped,
      Effect.provide(TestContext.TestContext),
      Effect.runPromise,
    );

    expect(synced.progress.isStrictlyComplete()).toBe(true);
  });
});
