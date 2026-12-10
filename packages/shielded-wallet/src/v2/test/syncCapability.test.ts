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
import * as ledger from '@midnightntwrk/ledger-v9';
import * as otherLedger from '@midnightntwrk/ledger-v8';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { V8 as OtherSimulation, V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { Effect, Either, Option, Stream, identity } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';
import { CoreWallet } from '../CoreWallet.js';
import { makeDefaultV2SerializationCapability } from '../Serialization.js';
import {
  type EventsSyncUpdate,
  SimulatorSyncUpdate,
  VersionSignalSyncUpdate,
  WalletSyncUpdate,
  makeEventsSyncCapability,
  makeSimulatorSyncCapability,
} from '../Sync.js';
import { LATER_FIELD, laterFieldIn, storedByLaterRelease } from '../../test/laterReleaseField.js';

const networkId = NetworkId.NetworkId.Undeployed;

/**
 * The boundary under test. The variant owns `[0, 7)`; anything reported at 7 or beyond belongs to the next variant and
 * must not be applied here.
 */
const activeRange = ProtocolVersion.makeRange(ProtocolVersion.ProtocolVersion(0n), ProtocolVersion.ProtocolVersion(7n));

const secretKeys = (): ledger.ZswapSecretKeys => ledger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 7));

/** The six genesis mints, in ascending amount order: 100, 200, ..., 600 — 2100 in total. */
const MINT_COUNT = 6;
const MINT_TOTAL = 2100n;

const mintingSimulator = (protocolVersion?: ProtocolVersion.ProtocolVersion) =>
  V9.Simulator.init({
    ...(protocolVersion === undefined ? {} : { protocolVersion }),
    genesisMints: Array.from({ length: MINT_COUNT }, (_, i) => ({
      type: 'shielded' as const,
      tokenType: ledger.shieldedToken().raw,
      amount: BigInt((i + 1) * 100),
      recipient: secretKeys(),
    })) as never,
  });

const simulatorStateAt = (protocolVersion?: ProtocolVersion.ProtocolVersion): Promise<V9.SimulatorState> =>
  Effect.gen(function* () {
    const simulator = yield* mintingSimulator(protocolVersion);
    return Option.getOrThrow(yield* simulator.state$.pipe(Stream.take(1), Stream.runHead));
  }).pipe(Effect.scoped, Effect.runPromise);

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/**
 * Hex of the six real `zswapOutput` events the genesis mints emit, in chain order — as the indexer serves them.
 *
 * They are kept encoded rather than as `ledger.Event` instances on purpose: `replayEventsWithChanges` consumes the
 * event objects it is handed (wasm-bindgen moves ownership), so a second use of the same instance throws. Every test
 * therefore hands over what the indexer hands over, and whatever reads it makes its own instances.
 */
let eventHex: readonly string[];

/**
 * A real event of the _other_ ledger version, as the indexer serves it.
 *
 * @remarks
 *   The bytes the chain produced before this variant's boundary. This ledger version cannot deserialize them at all — the
 *   serialization header names a different version — which is why an event outside the range this variant applies must
 *   never reach the deserializer, rather than merely never reaching the state.
 */
let otherLedgerEventHex: string;

beforeAll(async () => {
  const state = await simulatorStateAt();
  eventHex = V9.getLastBlockEvents(state).map((event) => hex(event.serialize()));
  expect(eventHex.length).toBe(MINT_COUNT);

  otherLedgerEventHex = await Effect.gen(function* () {
    const simulator = yield* OtherSimulation.Simulator.init({
      genesisMints: [
        {
          type: 'shielded' as const,
          tokenType: otherLedger.shieldedToken().raw,
          amount: 100n,
          recipient: otherLedger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 7)),
        },
      ] as never,
    });
    const otherState = Option.getOrThrow(yield* simulator.state$.pipe(Stream.take(1), Stream.runHead));
    return hex(OtherSimulation.getLastBlockEvents(otherState)[0].serialize());
  }).pipe(Effect.scoped, Effect.runPromise);

  expect(() => ledger.Event.deserialize(Buffer.from(otherLedgerEventHex, 'hex'))).toThrow();
});

/** When the source stamped every batch here. Nothing in this file is booked, so the time itself is immaterial. */
const stampedAt = new Date('2026-10-08T12:00:00Z');

/** Builds a batch of sync updates, one per `(id, protocolVersion)` pair, each carrying its own event, encoded. */
const batch = (items: readonly (readonly [id: number, protocolVersion: number])[]): WalletSyncUpdate =>
  WalletSyncUpdate.create(
    items.map(([id, protocolVersion]): EventsSyncUpdate => ({
      _tag: 'EventsSyncUpdate',
      id,
      protocolVersion,
      maxId: MINT_COUNT,
      raw: eventHex[id - 1],
    })),
    secretKeys(),
    stampedAt,
  );

/** A single update carrying bytes this ledger version cannot read, reported at `protocolVersion`. */
const unreadable = (id: number, protocolVersion: number, maxId: number): EventsSyncUpdate => ({
  _tag: 'EventsSyncUpdate',
  id,
  protocolVersion,
  maxId,
  raw: otherLedgerEventHex,
});

const freshWallet = (): CoreWallet => CoreWallet.initEmpty(secretKeys(), networkId);

const coinIndices = (wallet: CoreWallet): readonly bigint[] =>
  [...wallet.state.coins].map((coin) => coin.mt_index).sort((a, b) => Number(a - b));

const totalValue = (wallet: CoreWallet): bigint => [...wallet.state.coins].reduce((sum, coin) => sum + coin.value, 0n);

describe('makeEventsSyncCapability.applyUpdate boundary handling', () => {
  const capability = makeEventsSyncCapability();

  it('applies every update and annotates the state when the whole batch is inside the active range', () => {
    const [state, result] = capability.applyUpdate(
      freshWallet(),
      batch([
        [1, 3],
        [2, 3],
        [3, 3],
        [4, 3],
        [5, 3],
        [6, 3],
      ]),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(6n);
    expect(state.progress.highestRelevantWalletIndex).toBe(BigInt(MINT_COUNT));
    expect(state.progress.isConnected).toBe(true);
    expect(state.protocolVersion).toBe(3n);
    expect(coinIndices(state)).toEqual([0n, 1n, 2n, 3n, 4n, 5n]);
    expect(totalValue(state)).toBe(MINT_TOTAL);
    expect(state.state.firstFree).toBe(6n);
    expect(result.changes.length).toBe(1);
    expect(result.changes[0].receivedCoins.length).toBe(MINT_COUNT);
    expect(result.protocolVersion).toBe(3);
  });

  it('re-annotates the state on a version bump that stays inside the active range', () => {
    const [afterFirst] = capability.applyUpdate(
      freshWallet(),
      batch([
        [1, 3],
        [2, 3],
        [3, 3],
      ]),
      activeRange,
    );
    expect(afterFirst.protocolVersion).toBe(3n);

    const [state, result] = capability.applyUpdate(
      afterFirst,
      batch([
        [4, 5],
        [5, 5],
        [6, 5],
      ]),
      activeRange,
    );

    expect(state.protocolVersion).toBe(5n);
    expect(state.progress.appliedIndex).toBe(6n);
    expect(coinIndices(state)).toEqual([0n, 1n, 2n, 3n, 4n, 5n]);
    expect(totalValue(state)).toBe(MINT_TOTAL);
    expect(result.changes.length).toBe(1);
    expect(result.changes[0].receivedCoins.length).toBe(3);
  });

  it('applies only the prefix of a straddling batch and takes the version from the first suffix item', () => {
    const [state, result] = capability.applyUpdate(
      freshWallet(),
      batch([
        [1, 3],
        [2, 3],
        [3, 3],
        [4, 9],
        [5, 9],
        [6, 11],
      ]),
      activeRange,
    );

    // Prefix only: the last applied id is 3, so the next variant resumes there and re-fetches ids 4-6.
    expect(state.progress.appliedIndex).toBe(3n);
    // The suffix's first version is what makes the variant hand over — not the batch's last version.
    expect(state.protocolVersion).toBe(9n);
    expect(coinIndices(state)).toEqual([0n, 1n, 2n]);
    expect(state.state.firstFree).toBe(3n);
    // Changes come from the prefix alone.
    expect(result.changes.length).toBe(1);
    expect(result.changes[0].receivedCoins.length).toBe(3);
    // The reported version tags the applied changes, so it is the prefix's version.
    expect(result.protocolVersion).toBe(3);
    // The tip is a property of the source, so it still comes from the batch tail.
    expect(state.progress.highestRelevantWalletIndex).toBe(BigInt(MINT_COUNT));
  });

  it('applies nothing when the whole batch is at or beyond the end of the active range', () => {
    const [state, result] = capability.applyUpdate(
      freshWallet(),
      batch([
        [1, 7],
        [2, 7],
        [3, 9],
        [4, 9],
        [5, 9],
        [6, 9],
      ]),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(0n);
    expect(state.protocolVersion).toBe(7n);
    expect(coinIndices(state)).toEqual([]);
    expect(state.state.firstFree).toBe(0n);
    expect(result.changes).toEqual([]);
    expect(state.progress.highestRelevantWalletIndex).toBe(BigInt(MINT_COUNT));
  });

  it('reads no event reported beyond the active range, not merely applying none of them', () => {
    // The suffix is bytes of the ledger version on the other side of the boundary, which is what the source serves
    // once the chain has moved past this variant. Deferring cannot be a decision taken after decoding: this ledger
    // version cannot decode them at all, so the split has to keep them away from the deserializer entirely.
    const [state, result] = capability.applyUpdate(
      freshWallet(),
      WalletSyncUpdate.create(
        [
          { _tag: 'EventsSyncUpdate', id: 1, protocolVersion: 3, maxId: 3, raw: eventHex[0] },
          { _tag: 'EventsSyncUpdate', id: 2, protocolVersion: 3, maxId: 3, raw: eventHex[1] },
          unreadable(3, 7, 3),
        ],
        secretKeys(),
        stampedAt,
      ),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(2n);
    // Seen and recorded, which is what hands the wallet over to the variant that can read it.
    expect(state.protocolVersion).toBe(7n);
    expect(coinIndices(state)).toEqual([0n, 1n]);
    expect(result.changes[0].receivedCoins.length).toBe(2);
    expect(result.protocolVersion).toBe(3);
  });

  it('reads no event at or below the applied index, which the inclusive cursor re-delivers', () => {
    // The subscription resumes one below the applied index, so the source re-delivers the boundary event. This
    // variant inherits its cursor from the one before it, which held a position in *another* ledger version's
    // timeline — so the re-delivered event is one it cannot read, and must not try to.
    const [applied] = capability.applyUpdate(
      freshWallet(),
      batch([
        [1, 3],
        [2, 3],
      ]),
      activeRange,
    );
    expect(applied.progress.appliedIndex).toBe(2n);

    const [state, result] = capability.applyUpdate(
      applied,
      WalletSyncUpdate.create(
        [unreadable(2, 3, 3), { _tag: 'EventsSyncUpdate', id: 3, protocolVersion: 3, maxId: 3, raw: eventHex[2] }],
        secretKeys(),
        stampedAt,
      ),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(3n);
    expect(coinIndices(state)).toEqual([0n, 1n, 2n]);
    expect(result.changes[0].receivedCoins.length).toBe(1);
  });

  it('never lowers the recorded protocol version when a later batch reports a stale lower one', () => {
    const [afterFirst] = capability.applyUpdate(
      freshWallet(),
      batch([
        [1, 5],
        [2, 5],
        [3, 5],
      ]),
      activeRange,
    );
    expect(afterFirst.protocolVersion).toBe(5n);

    const [state] = capability.applyUpdate(
      afterFirst,
      batch([
        [4, 2],
        [5, 2],
        [6, 2],
      ]),
      activeRange,
    );

    // The batch still applies; only the version annotation is held at its high-water mark.
    expect(state.protocolVersion).toBe(5n);
    expect(state.progress.appliedIndex).toBe(6n);
    expect(coinIndices(state)).toEqual([0n, 1n, 2n, 3n, 4n, 5n]);
  });

  it('leaves the state untouched for an empty batch', () => {
    const initial = freshWallet();
    const [state, result] = capability.applyUpdate(
      initial,
      WalletSyncUpdate.create([], secretKeys(), stampedAt),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(0n);
    expect(state.protocolVersion).toBe(ProtocolVersion.MinSupportedVersion);
    expect(coinIndices(state)).toEqual([]);
    expect(result.changes).toEqual([]);
    expect(result.protocolVersion).toBe(Number(initial.protocolVersion));
  });
});

// Zswap events share one id sequence with dust and contract events in the indexer, so a zswap stream is strictly
// ascending but full of gaps. Order is checked; contiguity must not be, or every honest stream would be refused.
describe('shielded sync capability ordering', () => {
  const capability = makeEventsSyncCapability();

  /** Applies a batch, capturing the throw as a Left. */
  const attempt = (
    wallet: CoreWallet,
    update: WalletSyncUpdate,
  ): Either.Either<ReturnType<typeof capability.applyUpdate>, unknown> =>
    Either.try({ try: () => capability.applyUpdate(wallet, update, activeRange), catch: identity });

  /**
   * Reads the refusal structurally: the tag and both ids are all a caller sees once the running variant re-labels the
   * throw.
   */
  const isOutOfOrderRefusal = (
    thrown: unknown,
  ): thrown is { readonly _tag: 'Wallet.OutOfOrderSyncUpdate'; readonly expected: bigint; readonly received: bigint } =>
    typeof thrown === 'object' && thrown !== null && '_tag' in thrown && thrown._tag === 'Wallet.OutOfOrderSyncUpdate';

  /** Like `batch`, but each item names the event it carries, so ids can be chosen freely and have gaps. */
  const sparseBatch = (items: readonly (readonly [id: number, eventIndex: number])[]): WalletSyncUpdate =>
    WalletSyncUpdate.create(
      items.map(([id, eventIndex]): EventsSyncUpdate => ({
        _tag: 'EventsSyncUpdate',
        id,
        protocolVersion: 3,
        maxId: Math.max(...items.map(([itemId]) => itemId)),
        raw: eventHex[eventIndex],
      })),
      secretKeys(),
      stampedAt,
    );

  it('applies a batch whose ids skip ahead, since the gaps belong to other event groupings', () => {
    const [afterFirst] = capability.applyUpdate(
      freshWallet(),
      sparseBatch([
        [1, 0],
        [4, 1],
        [9, 2],
      ]),
      activeRange,
    );
    expect(afterFirst.progress.appliedIndex).toBe(9n);
    expect(coinIndices(afterFirst)).toEqual([0n, 1n, 2n]);

    // The boundary event comes back under its sparse id; the next real event sits well past it.
    const [afterSecond] = capability.applyUpdate(
      afterFirst,
      sparseBatch([
        [9, 2],
        [15, 3],
      ]),
      activeRange,
    );
    expect(afterSecond.progress.appliedIndex).toBe(15n);
    expect(coinIndices(afterSecond)).toEqual([0n, 1n, 2n, 3n]);
  });

  it('rejects a batch whose ids are not ascending', () => {
    const wallet = freshWallet();

    const outcome = attempt(
      wallet,
      sparseBatch([
        [1, 0],
        [3, 1],
        [2, 2],
      ]),
    );

    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome)) {
      expect(isOutOfOrderRefusal(outcome.left)).toBe(true);
      if (isOutOfOrderRefusal(outcome.left)) {
        expect(outcome.left.expected).toBe(3n);
        expect(outcome.left.received).toBe(2n);
      }
    }

    // The whole batch is refused, sound prefix included.
    expect(wallet.progress.appliedIndex).toBe(0n);
    expect(coinIndices(wallet)).toEqual([]);
  });

  it('rejects an id repeated within a batch', () => {
    const wallet = freshWallet();

    const outcome = attempt(
      wallet,
      sparseBatch([
        [1, 0],
        [2, 1],
        [2, 2],
      ]),
    );

    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome)) {
      expect(isOutOfOrderRefusal(outcome.left)).toBe(true);
      if (isOutOfOrderRefusal(outcome.left)) {
        expect(outcome.left.expected).toBe(2n);
        expect(outcome.left.received).toBe(2n);
      }
    }
    expect(coinIndices(wallet)).toEqual([]);
  });

  it('still applies a contiguous batch after the re-delivered boundary event', () => {
    const [applied] = capability.applyUpdate(
      freshWallet(),
      batch([
        [1, 3],
        [2, 3],
      ]),
      activeRange,
    );
    expect(applied.progress.appliedIndex).toBe(2n);

    // The inclusive cursor re-delivers event 2; contiguity is checked on what survives the boundary filter (3, 4).
    const [state, result] = capability.applyUpdate(
      applied,
      batch([
        [2, 3],
        [3, 3],
        [4, 3],
      ]),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(4n);
    expect(coinIndices(state)).toEqual([0n, 1n, 2n, 3n]);
    // Zswap groups changes by source transaction, and the genesis mints share one, so the two fresh events land in a
    // single change carrying both coins.
    expect(result.changes.length).toBe(1);
    expect(result.changes[0].receivedCoins.length).toBe(2);
  });
});

describe('makeSimulatorSyncCapability.applyUpdate boundary handling', () => {
  const capability = makeSimulatorSyncCapability();

  it('applies an in-range block and annotates the state with the block version', async () => {
    const simulatorState = await simulatorStateAt(ProtocolVersion.ProtocolVersion(3n));

    const [state, result] = capability.applyUpdate(
      freshWallet(),
      SimulatorSyncUpdate.create(simulatorState, secretKeys()),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(1n);
    expect(state.protocolVersion).toBe(3n);
    expect(coinIndices(state)).toEqual([0n, 1n, 2n, 3n, 4n, 5n]);
    expect(totalValue(state)).toBe(MINT_TOTAL);
    expect(result.changes.length).toBe(1);
  });

  it('applies no block at or beyond the end of the active range, but still annotates the version', async () => {
    const simulatorState = await simulatorStateAt(ProtocolVersion.ProtocolVersion(9n));

    const [state, result] = capability.applyUpdate(
      freshWallet(),
      SimulatorSyncUpdate.create(simulatorState, secretKeys()),
      activeRange,
    );

    // The block carries six real mint events; none of them may be applied by this variant.
    expect(state.progress.appliedIndex).toBe(0n);
    expect(state.protocolVersion).toBe(9n);
    expect(coinIndices(state)).toEqual([]);
    expect(state.state.firstFree).toBe(0n);
    expect(result.changes).toEqual([]);
  });
});

// The simulator is the chain itself, so reaching it is being connected, and its last block is the tip. Progress is
// read in the cursor's own unit — the next block to process — so a wallet that has applied everything is exactly at it.
describe('makeSimulatorSyncCapability.applyUpdate progress', () => {
  const capability = makeSimulatorSyncCapability();

  it('should report the wallet synced once it has applied every block the simulator holds', async () => {
    const simulatorState = await simulatorStateAt(ProtocolVersion.ProtocolVersion(3n));

    const [state] = capability.applyUpdate(
      freshWallet(),
      SimulatorSyncUpdate.create(simulatorState, secretKeys()),
      activeRange,
    );

    // One genesis block, so the next block to process past the simulator's tip is 1.
    expect(state.progress.appliedIndex).toBe(1n);
    expect(state.progress.highestRelevantWalletIndex).toBe(1n);
    expect(state.progress.isConnected).toBe(true);
    expect(state.progress.isStrictlyComplete()).toBe(true);
  });

  it("should not report the wallet synced while the simulator holds blocks beyond the active range, because those are the next variant's to apply", async () => {
    const simulatorState = await simulatorStateAt(ProtocolVersion.ProtocolVersion(9n));

    const [state] = capability.applyUpdate(
      freshWallet(),
      SimulatorSyncUpdate.create(simulatorState, secretKeys()),
      activeRange,
    );

    expect(state.progress.appliedIndex).toBe(0n);
    expect(state.progress.highestRelevantWalletIndex).toBe(1n);
    expect(state.progress.isConnected).toBe(true);
    expect(state.progress.isStrictlyComplete()).toBe(false);
  });
});

// The answer that the source's zswap timeline is empty is read off the tip, apart from the timeline, so it can land on
// either side of the first events the timeline delivers. Wherever it lands, it must not make the wallet look synced
// ahead of what the timeline has shown it.
describe('an empty-tree signal racing the event timeline', () => {
  const capability = makeEventsSyncCapability();
  const emptyTree = VersionSignalSyncUpdate.create(3, null);

  /** The six genesis outputs in three batches, each carrying the source's tip of 6: behind until the last one lands. */
  const timeline = (): readonly WalletSyncUpdate[] => [
    batch([
      [1, 3],
      [2, 3],
    ]),
    batch([
      [3, 3],
      [4, 3],
    ]),
    batch([
      [5, 3],
      [6, 3],
    ]),
  ];

  /** Every place the signal can land: before the first batch, between any two, after the last. */
  const positions: readonly number[] = [0, 1, 2, 3];

  const withSignalAt = (position: number): readonly WalletSyncUpdate[] => {
    const updates = timeline();
    return [...updates.slice(0, position), emptyTree, ...updates.slice(position)];
  };

  type Step = {
    readonly before: CoreWallet;
    readonly after: CoreWallet;
    /** The highest tip any batch folded so far has reported. */
    readonly tipShown: bigint;
  };

  const tipOf = (update: WalletSyncUpdate): bigint =>
    update._tag === 'Events'
      ? update.updates.reduce((tip, event) => (BigInt(event.maxId) > tip ? BigInt(event.maxId) : tip), 0n)
      : 0n;

  /** Folds the updates into a fresh wallet, one step per update. */
  const trace = (updates: readonly WalletSyncUpdate[]): readonly Step[] =>
    updates.reduce<readonly Step[]>((steps, update) => {
      const previous = steps.at(-1);
      const before = previous?.after ?? freshWallet();
      const [after] = capability.applyUpdate(before, update, activeRange);
      const tipShown = previous === undefined || tipOf(update) > previous.tipShown ? tipOf(update) : previous.tipShown;
      return [...steps, { before, after, tipShown }];
    }, []);

  it('should never report the wallet synced while the timeline has shown it a tip it has not reached, wherever the signal lands', () => {
    const traces = positions.map((position) => ({ position, steps: trace(withSignalAt(position)) }));

    const syncedAhead = traces.flatMap(({ position, steps }) =>
      steps
        .filter(({ after, tipShown }) => after.progress.isStrictlyComplete() && after.progress.appliedIndex < tipShown)
        .map(({ after, tipShown }) => ({ position, appliedIndex: after.progress.appliedIndex, tipShown })),
    );

    expect(syncedAhead).toEqual([]);
    // And the timeline does get there, whichever the order: the property above is not met by never syncing at all.
    expect(traces.map(({ steps }) => steps.at(-1)?.after.progress.isStrictlyComplete())).toEqual(
      positions.map(() => true),
    );
  });

  it('should hand back the very same wallet when the signal lands after the timeline has shown it anything, because from then on the timeline alone moves its progress', () => {
    const late = positions.filter((position) => position > 0);

    const untouched = late.map((position) => {
      const { before, after } = trace(withSignalAt(position))[position];
      return after === before;
    });

    expect(untouched).toEqual(late.map(() => true));
  });
});

/**
 * An application may save the snapshot after any update, so a field it was read with — one a later release stored, and
 * this build does not declare — has to survive every update, not only a bare read and write. Each update rebuilds the
 * wallet; one that rebuilds it from the fields it knows writes the next save without that field.
 */
describe('a restored wallet keeps a snapshot field this build does not know through a sync update', () => {
  const capability = makeEventsSyncCapability();
  const serialization = makeDefaultV2SerializationCapability();

  const restoredCarrying = (): CoreWallet =>
    Either.getOrThrow(serialization.deserialize(null, storedByLaterRelease(serialization.serialize(freshWallet()))));

  it('should write the field back after an update that replays events, so a later release reading the snapshot still finds it', () => {
    const restored = restoredCarrying();

    const [synced] = capability.applyUpdate(
      restored,
      batch(Array.from({ length: MINT_COUNT }, (_, index) => [index + 1, 3] as const)),
      activeRange,
    );

    expect(totalValue(synced)).toBe(MINT_TOTAL);
    expect(laterFieldIn(serialization.serialize(synced))).toStrictEqual(LATER_FIELD);
  });

  it.each([
    { name: 'a version signal', signal: VersionSignalSyncUpdate.create(5, 0) },
    { name: 'a version signal saying the timeline is empty', signal: VersionSignalSyncUpdate.create(5, null) },
  ])(
    'should write the field back after $name, so a later release reading the snapshot still finds it',
    ({ signal }) => {
      const restored = restoredCarrying();
      expect(restored.protocolVersion).not.toBe(ProtocolVersion.ProtocolVersion(5n));

      const [synced] = capability.applyUpdate(restored, signal, activeRange);

      expect(synced.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(5n));
      expect(laterFieldIn(serialization.serialize(synced))).toStrictEqual(LATER_FIELD);
    },
  );

  it('should write the field back after a simulator chain state it replays, so a later release reading the snapshot still finds it', async () => {
    const simulatorState = await simulatorStateAt(ProtocolVersion.ProtocolVersion(3n));

    const [synced] = makeSimulatorSyncCapability().applyUpdate(
      restoredCarrying(),
      SimulatorSyncUpdate.create(simulatorState, secretKeys()),
      activeRange,
    );

    expect(totalValue(synced)).toBe(MINT_TOTAL);
    expect(laterFieldIn(serialization.serialize(synced))).toStrictEqual(LATER_FIELD);
  });

  it('should write the field back after a simulator chain state beyond the variant, which only records its version, so a later release reading the snapshot still finds it', async () => {
    const simulatorState = await simulatorStateAt(ProtocolVersion.ProtocolVersion(9n));

    const [synced] = makeSimulatorSyncCapability().applyUpdate(
      restoredCarrying(),
      SimulatorSyncUpdate.create(simulatorState, secretKeys()),
      activeRange,
    );

    expect(synced.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(9n));
    expect(laterFieldIn(serialization.serialize(synced))).toStrictEqual(LATER_FIELD);
  });
});

/**
 * Each change waiting for its history entry sits on the wallet's history backlog until that entry is written, and an
 * update rebuilds the wallet. One that rebuilds it from the fields it knows would drop every change still owed, and the
 * next start would never write them.
 */
describe('a wallet keeps its history backlog through a sync update', () => {
  const capability = makeEventsSyncCapability();
  const coin = { type: '00'.repeat(32), nonce: '01'.repeat(32), value: 10n, mtIndex: 3n };
  const historyBacklog = [
    { hash: 'aa'.repeat(32), protocolVersion: 3, section: { receivedCoins: [coin], spentCoins: [] } },
    { hash: 'bb'.repeat(32), protocolVersion: 3, section: { receivedCoins: [], spentCoins: [coin] } },
  ];
  const owing = (): CoreWallet => CoreWallet.addToHistoryBacklog(freshWallet(), historyBacklog);

  it('should keep every change still owed an entry after an update with no changes for the wallet', () => {
    const [synced, result] = capability.applyUpdate(
      owing(),
      WalletSyncUpdate.create([], secretKeys(), stampedAt),
      activeRange,
    );

    expect(result.changes).toEqual([]);
    expect(synced.historyBacklog).toEqual(historyBacklog);
  });

  it('should keep every change still owed an entry after an update that replays events', () => {
    const [synced] = capability.applyUpdate(
      owing(),
      batch(Array.from({ length: MINT_COUNT }, (_, index) => [index + 1, 3] as const)),
      activeRange,
    );

    expect(totalValue(synced)).toBe(MINT_TOTAL);
    expect(synced.historyBacklog).toEqual(historyBacklog);
  });

  it('should keep every change still owed an entry after a version signal', () => {
    const [synced] = capability.applyUpdate(owing(), VersionSignalSyncUpdate.create(5, 0), activeRange);

    expect(synced.protocolVersion).toBe(ProtocolVersion.ProtocolVersion(5n));
    expect(synced.historyBacklog).toEqual(historyBacklog);
  });

  it('should keep every change still owed an entry after a simulator chain state it replays', async () => {
    const simulatorState = await simulatorStateAt(ProtocolVersion.ProtocolVersion(3n));

    const [synced] = makeSimulatorSyncCapability().applyUpdate(
      owing(),
      SimulatorSyncUpdate.create(simulatorState, secretKeys()),
      activeRange,
    );

    expect(totalValue(synced)).toBe(MINT_TOTAL);
    expect(synced.historyBacklog).toEqual(historyBacklog);
  });
});
