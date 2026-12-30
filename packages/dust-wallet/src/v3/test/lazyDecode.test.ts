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
 * What this variant does with bytes belonging to the ledger version on the other side of the boundary.
 *
 * @remarks
 *   A V3 variant meets them constantly. It resumes on the cursor it inherited, so the inclusive event cursor re-delivers
 *   the last event the previous variant applied — an event of the previous ledger version. And its nullifier lookup
 *   runs from block zero, so every ledger-v9 block it matches carries that version's ledger parameters and that
 *   version's raw events.
 *
 *   None of that is an error; it is what crossing a boundary looks like. But a schema that deserializes on arrival turns
 *   each of them into one, and into the worst kind: the whole batch fails, the stream retries, fetches the same batch,
 *   and fails again forever. So the bytes cross the schema boundary as the indexer served them, and are read only where
 *   something is actually about to use them.
 */

import {
  DustSecretKey as V9SecretKey,
  Event as V9Event,
  LedgerParameters as V9LedgerParameters,
} from '@midnightntwrk/ledger-v9';
import { DustSecretKey, LedgerParameters } from '@midnightntwrk/ledger-v10';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Effect, Either, Schema } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DUST_EVENT_COUNT,
  type DustChain,
  buildDustChain as buildV9Chain,
  dustSeed,
} from '../../v2/test/dustEvents.js';
import { buildDustChain as buildV8Chain } from '../../v1/test/dustEvents.js';
import { buildDustSpend, type DustSpendFixture } from '../../v2/test/dustSpendEvent.js';
import { reframeAsV10 } from '../../test/forkReplay.js';
import { type CoreWallet } from '../CoreWallet.js';
import { makeCrossLedgerMigration } from '../Migration.js';
import { createDustUtxoUpdates, makeDefaultSyncCapability, matchedDustSpends } from '../Sync.js';
import {
  DustGenerationsSubscriptionSchema,
  DustNullifierTransactionSubscriptionSchema,
  DustUtxoMap,
  SyncEventsUpdateSchema,
  WalletSyncUpdate,
  readCollapsedUpdate,
  readEvent,
  readGenerationTreeInsertionPath,
} from '../SyncSchema.js';
import { fixtureSecretKey, freshWallet } from './dustEvents.js';

// The other ledger version's bytes come from a real dust chain built through WASM, which does not fit vitest's 5s
// default on a CI runner.
vi.setConfig({ testTimeout: 60_000 });

/** Where this variant takes over. Everything below belongs to the variant before it. */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);

const activeRange = ProtocolVersion.makeRange(forkVersion, ProtocolVersion.MaxSupportedVersion);

/** What the indexer reports the ledger-v9 history under. */
const v9Version = 1;

let v9Chain: DustChain;
let v9Spend: DustSpendFixture;
let v8EventBytes: Uint8Array;

beforeAll(async () => {
  v9Chain = await buildV9Chain();
  expect(v9Chain.eventBytes.length).toBe(DUST_EVENT_COUNT);
  v9Spend = await buildDustSpend();
  v8EventBytes = (await buildV8Chain()).eventBytes[0];
});

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/**
 * An event of the ledger version this variant took over from — real bytes off a real ledger-v9 chain.
 *
 * @remarks
 *   `forkSimulation.test.ts` asserts directly that this ledger version refuses them: the serialization header names the
 *   previous version. They reach this variant anyway, because the cursor it inherits is inclusive.
 */
const previousVersionEvent = (index: number): string => hexOf(v9Chain.eventBytes[index]);

/** The same event framed by this ledger version, as this variant reads its own events. */
const ownEvent = (index: number): string => hexOf(reframeAsV10(v9Chain.eventBytes[index]));

/** The previous ledger version's serialized ledger parameters, framed under the codec this version shares. */
const previousVersionParameters = (): string => hexOf(V9LedgerParameters.initialParameters().serialize());

/** One item as the indexer's event subscription delivers it, before any of it has been read. */
const wireItem = (id: number, protocolVersion: number, raw: string): unknown => ({
  id,
  maxId: DUST_EVENT_COUNT * 2,
  raw,
  protocolVersion,
});

const decodeItem = (item: unknown) => Schema.decodeUnknownSync(SyncEventsUpdateSchema)(item);

const utxoCount = (wallet: CoreWallet): number => wallet.state.utxos.length;

describe('a dust sync update carrying an event of the previous ledger version', () => {
  it('crosses the schema boundary without being decoded', () => {
    const raw = previousVersionEvent(0);

    const decoded = Schema.decodeUnknownEither(SyncEventsUpdateSchema)(wireItem(1, v9Version, raw));

    expect(Either.isRight(decoded)).toBe(true);
    expect(Either.getOrThrow(decoded)).toMatchObject({ id: 1, protocolVersion: v9Version, raw });
  });

  it('is refused only when this variant is actually asked to read it', () => {
    const item = decodeItem(wireItem(1, v9Version, previousVersionEvent(0)));

    expect(() => readEvent(item)).toThrowError();
  });

  it('is read normally when it belongs to this variant', () => {
    const item = decodeItem(wireItem(1, Number(forkVersion), ownEvent(0)));

    expect(readEvent(item)).toBeDefined();
  });
});

describe('a dust batch resuming on the cursor a previous variant parked', () => {
  it('skips the re-delivered event of the previous version and applies its own', () => {
    // Exactly what the inclusive cursor produces after a hand-over: the boundary event again, in the encoding the
    // previous variant read it in, followed by this variant's own events.
    const restored = { ...freshWallet(), progress: { ...freshWallet().progress, appliedIndex: 4n } };
    const update = WalletSyncUpdate.create(
      [
        decodeItem(wireItem(4, v9Version, previousVersionEvent(3))),
        decodeItem(wireItem(5, Number(forkVersion), ownEvent(0))),
        decodeItem(wireItem(6, Number(forkVersion), ownEvent(1))),
      ],
      fixtureSecretKey(),
      v9Chain.syncTime,
    );

    const [state, result] = makeDefaultSyncCapability().applyUpdate(restored, update, activeRange);

    // Before deferred decoding this batch could not be read at all: the re-delivered boundary event was deserialized
    // on arrival by a ledger version that cannot read it, so the two events this variant does own never arrived.
    expect(utxoCount(state)).toBe(2);
    expect(result.changes.length).toBe(2);
    expect(state.progress.appliedIndex).toBe(6n);
  });
});

describe('a nullifier lookup reaching back past the boundary', () => {
  /** A matched transaction in a block of the previous ledger version — parameters, events and all. */
  const v9Match = (raw: string = previousVersionEvent(0)): unknown => ({
    nullifierLeBytes: '00'.repeat(32),
    commitmentLeBytes: '00'.repeat(32),
    transactionId: 1,
    transactionHash: 'ab'.repeat(32),
    blockHeight: 1,
    blockHash: 'cd'.repeat(32),
    transaction: {
      __typename: 'RegularTransaction',
      block: { protocolVersion: v9Version, ledgerParameters: previousVersionParameters() },
      id: 1,
      hash: 'ab'.repeat(32),
      dustLedgerEvents: [{ id: 1, raw, maxId: DUST_EVENT_COUNT, protocolVersion: v9Version }],
      zswapLedgerEvents: [],
    },
  });

  const decodeMatch = (match: unknown) =>
    Either.getOrThrow(Schema.decodeUnknownEither(DustNullifierTransactionSubscriptionSchema)(match));

  it('reads a ledger-v9 block without asking this ledger version to deserialize any of it', () => {
    const decoded = Schema.decodeUnknownEither(DustNullifierTransactionSubscriptionSchema)(v9Match());

    // The subscription runs from block zero, so it necessarily matches transactions of the previous version. Failing
    // on them would take down the whole nullifier lookup — and with it every dust spend this wallet ever made.
    expect(Either.isRight(decoded)).toBe(true);
  });

  it('skips a matched ledger-v9 event that is not a dust spend', () => {
    // The lookup over-delivers by design — a nullifier _prefix_ match, from block zero — so most of what it matches is
    // other parties' events, and some are not spends at all.
    expect(matchedDustSpends([decodeMatch(v9Match())])).toEqual([]);
  });

  it('skips a matched event neither ledger-v10 nor ledger-v9 can read instead of failing the lookup', () => {
    // A ledger-v8 event: dust did not survive the v9 fork, so no event of that ledger can spend dust this wallet holds,
    // and failing on one would take every dust spend this wallet ever made down with it.
    expect(matchedDustSpends([decodeMatch(v9Match(hexOf(v8EventBytes)))])).toEqual([]);
  });

  it('should resolve a dust spend ledger-v9 recorded into the spent coin and its successor, because dust this wallet spent before the v10 fork must not be counted again', async () => {
    // The wallet as it stood before spending, carried across the v10 fork by the real migration: it holds the coin.
    const carried = await Effect.runPromise(makeCrossLedgerMigration().migrate(v9Spend.walletBeforeSpend));
    const recorded = V9Event.deserialize(v9Spend.spendEventBytes).content;
    expect(recorded.tag).toBe('dustSpendProcessed');

    const updates = await Effect.runPromise(
      createDustUtxoUpdates(
        carried.state,
        matchedDustSpends([decodeMatch(v9Match(hexOf(v9Spend.spendEventBytes)))]),
        DustSecretKey.fromSeed(v9Spend.dustSeed),
        DustUtxoMap.create([]),
        new Map(),
        [],
      ),
    );

    expect(updates.map(({ isSpent }) => isSpent)).toEqual([true, false]);
    expect(updates[0].dustNullifier).toBe('nullifier' in recorded ? recorded.nullifier : undefined);
  });

  it('still reads a block of its own version', () => {
    const decoded = Schema.decodeUnknownEither(DustNullifierTransactionSubscriptionSchema)({
      ...(v9Match() as Record<string, unknown>),
      transaction: {
        __typename: 'RegularTransaction',
        block: {
          protocolVersion: Number(forkVersion),
          ledgerParameters: hexOf(LedgerParameters.initialParameters().serialize()),
        },
        id: 1,
        hash: 'ab'.repeat(32),
        dustLedgerEvents: [{ id: 5, raw: ownEvent(0), maxId: DUST_EVENT_COUNT, protocolVersion: Number(forkVersion) }],
        zswapLedgerEvents: [],
      },
    });

    expect(Either.isRight(decoded)).toBe(true);
  });
});

describe('the projections subscriptions', () => {
  /** Bytes this ledger version cannot deserialize, standing in for anything the indexer serves that it cannot read. */
  const unreadableBytes = (): string => previousVersionEvent(0);

  it('carries a collapsed Merkle tree update without asserting this version can read it', () => {
    const decoded = Schema.decodeUnknownEither(DustGenerationsSubscriptionSchema)({
      __typename: 'DustGenerationsProgress',
      highestIndex: 4,
      collapsedMerkleTree: {
        startIndex: 0,
        endIndex: 3,
        update: unreadableBytes(),
        protocolVersion: v9Version,
      },
    });

    // One item the wallet may never apply must not be able to fail the whole subscription on arrival.
    expect(Either.isRight(decoded)).toBe(true);
    const item = Either.getOrThrow(decoded);
    if (item.__typename !== 'DustGenerationsProgress') {
      throw new Error('Expected a progress item');
    }
    const collapsed = item.collapsedMerkleTree;
    if (collapsed === null) {
      throw new Error('Expected a progress item carrying a collapsed Merkle tree update');
    }
    expect(() => readCollapsedUpdate(collapsed)).toThrowError();
  });

  it('carries a generation tree insertion path without asserting this version can read it', () => {
    const decoded = Schema.decodeUnknownEither(DustGenerationsSubscriptionSchema)({
      __typename: 'DustGenerationDtimeUpdateItem',
      generationMtIndex: 0,
      nightUtxoHash: 'ef'.repeat(32),
      newDtime: 1_700_000_000,
      treeInsertionPath: unreadableBytes(),
    });

    expect(Either.isRight(decoded)).toBe(true);
    const item = Either.getOrThrow(decoded);
    if (item.__typename !== 'DustGenerationDtimeUpdateItem') {
      throw new Error('Expected a dtime update item');
    }
    expect(() => readGenerationTreeInsertionPath(item.treeInsertionPath)).toThrowError();
  });
});

describe('the fixture the other side of the boundary is built from', () => {
  it('is a real chain of the previous ledger version, which this one refuses outright', () => {
    // Guards the whole file: if the two ledger versions ever stopped refusing each other's events, every assertion
    // above would pass for the wrong reason.
    expect(() => V9Event.deserialize(v9Chain.eventBytes[0])).not.toThrow();
    expect(V9SecretKey.fromSeed(dustSeed()).publicKey).toBeDefined();
  });
});
