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
 * Where a dust wallet spanning a protocol boundary starts, and what it cannot do until it has crossed it.
 *
 * @remarks
 *   `forkSimulation.test.ts` drives the crossing itself: a timeline that forks under a running wallet. The two starts
 *   here are the other question — a wallet meeting a chain that is already on one side or the other, which is what
 *   every application start actually is.
 *
 *   Where it begins turns on one question: whether it asked the chain. A wallet given a way to ask starts at the variant
 *   that owns the version the chain reports, which on a chain past the boundary is the ledger-v9 one from the first
 *   moment — no hand-over, and the right epoch before a single event has arrived. A wallet with no way to ask, or one
 *   whose question went unanswered, begins on the V1 variant, because that is where a wallet with no history belongs,
 *   and hands over on the first batch it sees. Both are specified here: the second is not a fallback in name only, it
 *   is what every offline-first application and every wallet built without a probe does.
 *
 *   All of it asserts the boundary by comparison with `forkVersion` and never by the number itself: which protocol
 *   version a chain reports is a property of the chain, and the real fork's value is not final.
 */

import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import { LedgerParameters as V8LedgerParameters } from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import {
  type AnyTx,
  InMemoryTransactionHistoryStorage,
  NetworkId,
  ProtocolVersion,
  ProtocolVersionMismatchError,
  type UnprovenTx,
  WalletTransaction,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { Cause, Deferred, Duration, Effect, Option, Queue, Ref, Runtime, type Scope, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { type WalletRuntimeError } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { type DustTimelineStartProbe, asV8DustParameters, dustWalletProbes } from '../DustWallet.js';
import { V1Tag } from '../v1/RunningV1Variant.js';
import * as V1Sync from '../v1/Sync.js';
import { DUST_EVENT_COUNT, type DustChain, buildDustChain, dustSeed } from '../v1/test/dustEvents.js';
import { V2Tag } from '../v2/RunningV2Variant.js';
import * as V2Sync from '../v2/Sync.js';
import { DustTransactionHistoryEntrySchema } from '../v2/TransactionHistory.js';
import { dustParameters as v9DustParameters } from '../v2/test/dustEvents.js';
import { type ForkWallet, type ForkWalletConfig, makeForkWallet } from './forkHarness.js';
import { type TimelineEvent, numberedFrom } from './forkReplay.js';
import { balanceAt, dustCount } from './forkWalletAssertions.js';

// Building a real dust chain (rewards + registrations through WASM) does not fit vitest's 5s default on a CI runner.
vi.setConfig({ testTimeout: 60_000 });

const networkId = NetworkId.NetworkId.Undeployed;

/** Where the wallet registers its V2 variant. */
const forkVersion = ProtocolVersion.ProtocolVersion(7n);
/** A chain that has already forked — deliberately past the boundary rather than exactly at it. */
const v9Version = ProtocolVersion.ProtocolVersion(9n);
/** A chain that has not — a version the V1 variant owns. */
const v8Version = ProtocolVersion.ProtocolVersion(5n);

const dustParameters = {
  v8: V8LedgerParameters.initialParameters().dust,
  v9: v9DustParameters(),
};

/**
 * A wallet pointed at a timeline every event of which is reported at `version`.
 *
 * @remarks
 *   The whole history in one wire, and the same history again as the replay a V2 variant would read. On a chain already
 *   past the boundary the V1 variant owns none of the first and the replay is what it hands over to; on a chain still
 *   below it the V1 variant owns all of the first and the replay is never reached.
 */
const walletOnChainAt = (
  chain: DustChain,
  version: ProtocolVersion.ProtocolVersion,
  chainVersionProbe?: ChainVersionProbe,
  dustTimelineStartProbe?: DustTimelineStartProbe,
): Effect.Effect<ForkWallet, never, Scope.Scope> =>
  Effect.gen(function* () {
    const history: readonly TimelineEvent[] = numberedFrom(chain.eventBytes, 1, Number(version));
    const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
    const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

    const wallet = yield* makeForkWallet({
      v8: Stream.fromQueue(wire),
      replayed: Deferred.await(replayed),
      networkId,
      forkVersion,
      seed: dustSeed(),
      dustParameters,
      syncTime: chain.syncTime,
      ...(chainVersionProbe !== undefined ? { chainVersionProbe } : {}),
      ...(dustTimelineStartProbe !== undefined ? { dustTimelineStartProbe } : {}),
    });
    yield* Effect.addFinalizer(() => wallet.stop);
    yield* wallet.start;

    yield* Queue.offer(wire, history);
    // The replay continues the indexer's id space from where the ledger-v8 history left off only when there *was*
    // ledger-v8 history. On a chain entirely past the boundary the V1 variant applied nothing, so its cursor is
    // still at zero and the replay opens at the first id.
    yield* Deferred.succeed(replayed, history);

    return wallet;
  });

/** A probe answering as a chain on `version` would. */
const chainReporting =
  (version: ProtocolVersion.ProtocolVersion): ChainVersionProbe =>
  () =>
    Promise.resolve(version);

/**
 * A probe that never answers.
 *
 * @remarks
 *   One shape stands in for every way the question can go unanswered — no indexer, no network, a request that outlives
 *   the wallet's patience — because the wallet distinguishes none of them: it asked, it has no answer, it starts where
 *   a wallet that never asked starts.
 */
const unreachableChain: ChainVersionProbe = () => Promise.reject(new Error('the indexer cannot be reached'));

/**
 * The typed failure a wallet call rejected with.
 *
 * @remarks
 *   The wallet's API is promise-shaped and its failures are effect failures, so a rejection carries the cause rather than
 *   the error itself. A call that resolves reports `None`, which fails the assertion below rather than reading a
 *   property off nothing.
 */
const failureOf = (call: Promise<unknown>): Effect.Effect<Option.Option<unknown>> =>
  Effect.promise(() =>
    call.then(
      () => Option.none<unknown>(),
      (rejection: unknown) =>
        Runtime.isFiberFailure(rejection)
          ? Cause.failureOption(rejection[Runtime.FiberFailureCauseId])
          : Option.some(rejection),
    ),
  );

/** A transaction of the ledger-v8, sealed as an application would seal one it built for itself. */
const v8Transaction = (): UnprovenTx =>
  WalletTransaction.adopt('Unproven', ledgerV8.Transaction.fromParts(networkId), ProtocolVersion.MinSupportedVersion);

/** A transaction of the ledger-v9, sealed at the version the V2 variant answers for. */
const v9Transaction = (): AnyTx =>
  WalletTransaction.adopt('Unproven', ledgerV9.Transaction.fromParts(networkId), forkVersion);

const signingKey = (): ledgerV9.SigningKey => ledgerV9.sampleSigningKey();

/** A Night UTxO the verifying key owns, as plain data — the shape both ledger versions read identically. */
const nightUtxo = (verifyingKey: ledgerV9.SignatureVerifyingKey) => ({
  value: 1_000_000n,
  type: ledgerV9.nativeToken().raw,
  owner: ledgerV9.addressFromKey(verifyingKey),
  intentHash: '00'.repeat(32),
  outputNo: 0,
  ctime: new Date(0),
  registeredForDustGeneration: false,
});

/**
 * A dust generation transaction the wallet built for itself: the shape the registration operations act on.
 *
 * @param withRegistration Whether the base already carries a registration — `attachDustRegistration` needs one that
 *   does not, and the signing operations need one that does.
 */
const registrationTransaction = async (
  wallet: ForkWallet,
  ttl: Date,
  verifyingKey: ledgerV9.SignatureVerifyingKey,
  withRegistration: boolean,
): Promise<UnprovenTx> =>
  wallet.dust.createDustGenerationTransaction(
    undefined,
    ttl,
    [nightUtxo(verifyingKey)],
    verifyingKey,
    withRegistration ? await wallet.dust.getAddress() : undefined,
  );

/**
 * Every call that builds, signs or prices a transaction, named as the wallet names it.
 *
 * @remarks
 *   `revertTransaction` and `splitNightUtxosForDustRegistration` are deliberately not among them — see the tests below
 *   for what they do instead.
 *
 *   Every argument is stated in the wallet's own terms: a handle, and a verifying key or signature in the shape the SDK
 *   speaks. What the V1 variant is handed underneath — bare hex, and the previous ledger version's transaction — is the
 *   wallet's business, and that it manages the translation is exactly what these assert.
 */
const transactionBuildingCalls = (wallet: ForkWallet): readonly (readonly [string, () => Promise<unknown>])[] => {
  const ttl = new Date(Date.now() + 3_600_000);
  const verifyingKey = ledgerV9.signatureVerifyingKey(signingKey());
  const signature = ledgerV9.signData(signingKey(), new Uint8Array([1, 2, 3]));
  return [
    [
      'createDustGenerationTransaction',
      () => wallet.dust.createDustGenerationTransaction(undefined, ttl, [], verifyingKey, undefined),
    ],
    [
      'addDustGenerationSignature',
      async () => {
        const base = await registrationTransaction(wallet, ttl, verifyingKey, true);
        return wallet.dust.addDustGenerationSignature(base, signature);
      },
    ],
    [
      'addDustRegistrationSignature',
      async () => {
        const base = await registrationTransaction(wallet, ttl, verifyingKey, true);
        return wallet.dust.addDustRegistrationSignature(base, signature);
      },
    ],
    ['calculateFee', () => wallet.dust.calculateFee([v8Transaction()])],
    ['estimateFee', () => wallet.dust.estimateFee([v8Transaction()])],
    ['balanceTransactions', () => wallet.dust.balanceTransactions([v8Transaction()], ttl)],
  ];
};

/** A wallet on a chain that has not forked, synchronized and holding its dust. */
const syncedV1Wallet: Effect.Effect<ForkWallet, WalletRuntimeError, Scope.Scope> = Effect.gen(function* () {
  const chain = yield* Effect.promise(() => buildDustChain());
  const wallet = yield* walletOnChainAt(chain, v8Version);

  yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
  expect(yield* wallet.activeTag).toBe(V1Tag);

  return wallet;
});

describe('a dust wallet that asks the chain where it is starting', () => {
  it('starts on the V2 variant of a chain past the boundary, without a hand-over at all', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v9Version, chainReporting(v9Version));

      // The V2 variant does the syncing from the first event, and there is nothing to hand over because
      // nothing was left behind. This is what the hand-over below costs a wallet that could not ask.
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      expect(synced.state.protocolVersion).toBeGreaterThanOrEqual(forkVersion);
      // Reported at the version the chain answered, not the one the V2 variant was registered from.
      expect(synced.version).toBe(v9Version);
      expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);

      expect(yield* wallet.migration).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise));

  it('starts on the V1 variant of a chain that has not forked, and stays there', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v8Version, chainReporting(v8Version));

      // The answer sends it to the variant that owns the version, which below the boundary is the one it would have
      // started on anyway. What the probe changes here is nothing at all, which is the claim.
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);
      expect(synced.state.protocolVersion).toBeLessThan(forkVersion);
      // Reported at the version the chain answered, which synchronizing at that same version never has cause to change.
      expect(synced.version).toBe(v8Version);

      expect(yield* wallet.activeTag).toBe(V1Tag);
      expect(yield* wallet.migration).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise));
});

/** A search answering that the chain's dust event timeline reaches the boundary after event `cursor`. */
const timelineReaching =
  (cursor: bigint, version: ProtocolVersion.ProtocolVersion): DustTimelineStartProbe =>
  () =>
    Promise.resolve(Option.some({ cursor, version }));

describe('a dust wallet that skips the ledger-v8 dust history', () => {
  it.each(['seed', 'keys'] as const)(
    'starts from %s on the V2 variant at the last ledger-v8 dust event, and syncs the replay from there',
    async (startFrom) =>
      Effect.gen(function* () {
        const chain = yield* Effect.promise(() => buildDustChain());
        // A chain that forked over its history: the ledger-v8 events, then the replay continuing their ids.
        const history = numberedFrom(chain.eventBytes, 1, Number(v8Version));
        const replay = numberedFrom(chain.eventBytes, history.length + 1, Number(v9Version));
        const lastV8Id = BigInt(history.length);

        const wallet = yield* makeForkWallet({
          v8: Stream.make(history),
          replayed: Effect.succeed(replay),
          networkId,
          forkVersion,
          seed: dustSeed(),
          startFrom,
          dustParameters,
          syncTime: chain.syncTime,
          // What the default probe reports on such a chain: the version of its first block.
          chainVersionProbe: chainReporting(v8Version),
          dustTimelineStartProbe: timelineReaching(lastV8Id, v9Version),
        });
        yield* Effect.addFinalizer(() => wallet.stop);

        // Before any sync: empty, on the V2 variant, and parked where the hand-over would have parked it.
        const parked = yield* wallet.currentState;
        expect(yield* wallet.activeTag).toBe(V2Tag);
        expect(parked.version).toBe(v9Version);
        expect(parked.state.progress.appliedIndex).toBe(lastV8Id);
        expect(dustCount(parked.state)).toBe(0);
        // Built as the hand-over builds it, by the V2 variant's own migration, from an empty state at the version and
        // cursor the search found, so it is valued against whatever dust parameters that migration was built on.
        expect(Option.map(yield* wallet.migration, ({ from }) => from)).toStrictEqual(
          Option.some({
            dustPublicKey: parked.state.publicKey.publicKey,
            networkId,
            protocolVersion: v9Version,
            appliedIndex: lastV8Id,
            owedHashes: [],
          }),
        );

        yield* wallet.start;
        const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
        expect(yield* wallet.activeTag).toBe(V2Tag);
        expect(synced.state.progress.appliedIndex).toBe(BigInt(history.length + replay.length));
        expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('values the dust it parks against the dust parameters its migration is configured with, holding what a wallet that crossed holds', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const history = numberedFrom(chain.eventBytes, 1, Number(v8Version));
      const replay = numberedFrom(chain.eventBytes, history.length + 1, Number(v9Version));
      // Dust parameters an application configured, which are not the ledger's initial ones a start called without any
      // falls back to. The decay rate is the field that moves a balance, as `migrationDustParameters.test.ts` measures.
      const initial = v9DustParameters();
      const configured = new ledgerV9.DustParameters(
        initial.nightDustRatio,
        initial.generationDecayRate * 4n,
        initial.dustGracePeriodSeconds,
      );
      // The configured dust parameters reach the migration; the start, as the harness calls it, is given none.
      const configuredWallet = (
        sources: Pick<ForkWalletConfig, 'v8' | 'chainVersionProbe' | 'dustTimelineStartProbe'>,
      ): Effect.Effect<ForkWallet> =>
        makeForkWallet({
          replayed: Effect.succeed(replay),
          networkId,
          forkVersion,
          seed: dustSeed(),
          dustParameters: { v8: asV8DustParameters(configured), v9: configured },
          syncTime: chain.syncTime,
          ...sources,
        });

      // What the option stands in for: the ledger-v8 history read, and the hand-over at the boundary event.
      const crossing = yield* configuredWallet({ v8: Stream.make(history, [replay[0]]) });
      yield* Effect.addFinalizer(() => crossing.stop);
      yield* crossing.start;
      const crossed = yield* crossing.awaitState(
        (state) => state.version >= forkVersion && dustCount(state.state) === DUST_EVENT_COUNT,
      );
      expect(crossed.state.state.params.generationDecayRate).toBe(configured.generationDecayRate);

      const skipping = yield* configuredWallet({
        v8: Stream.make(history),
        chainVersionProbe: chainReporting(v8Version),
        dustTimelineStartProbe: timelineReaching(BigInt(history.length), v9Version),
      });
      yield* Effect.addFinalizer(() => skipping.stop);
      expect(yield* skipping.activeTag).toBe(V2Tag);
      const parked = yield* skipping.currentState;
      expect(parked.state.state.params.generationDecayRate).toBe(configured.generationDecayRate);

      yield* skipping.start;
      const synced = yield* skipping.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(balanceAt(synced.state, chain.syncTime)).toBe(balanceAt(crossed.state, chain.syncTime));
    }).pipe(Effect.scoped, Effect.runPromise));

  it.each<{ outcome: string; probe: DustTimelineStartProbe }>([
    { outcome: 'finds nothing', probe: () => Promise.resolve(Option.none()) },
    { outcome: 'fails', probe: () => Promise.reject(new Error('the indexer cannot be reached')) },
    { outcome: 'answers a version below the boundary', probe: timelineReaching(2n, v8Version) },
  ])('starts as a wallet without the option would when the search $outcome', async ({ probe }) =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v8Version, chainReporting(v8Version), probe);

      // Every event read, from the first: nothing was skipped on the strength of an answer that was not one.
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V1Tag);
      expect(synced.state.protocolVersion).toBeLessThan(forkVersion);
      expect(synced.state.progress.appliedIndex).toBe(BigInt(DUST_EVENT_COUNT));
      expect(yield* wallet.migration).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('is asked by a fresh start and never by a restore, which resumes from its snapshot’s cursor', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const asked = yield* Ref.make(0);
      const counting: DustTimelineStartProbe = () =>
        Effect.runPromise(Ref.update(asked, (count) => count + 1).pipe(Effect.as(Option.none())));

      const writer = yield* walletOnChainAt(chain, v8Version, chainReporting(v8Version), counting);
      yield* writer.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* Ref.get(asked)).toBe(1);
      const snapshot = yield* Effect.promise(() => writer.dust.serializeState());
      yield* writer.stop;

      const restored = writer.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));
      yield* Effect.promise(() => restored.start(writer.keys));

      expect(yield* Ref.get(asked)).toBe(1);
      const current = yield* restored.runtime.currentVariant;
      expect(current.runningVariant.__polyTag__).toBe(V1Tag);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('how long a fresh dust wallet waits to be told where the ledger-v9 dust timeline starts', () => {
  /** A wallet that has started, and has been served nothing: what is under test is only where it began. */
  const startedWallet = (
    sources: Pick<ForkWalletConfig, 'dustTimelineStartProbe' | 'dustTimelineSearch'>,
  ): Effect.Effect<ForkWallet, never, Scope.Scope> =>
    Effect.acquireRelease(
      makeForkWallet({
        v8: Stream.never,
        replayed: Effect.never,
        networkId,
        forkVersion,
        seed: dustSeed(),
        dustParameters,
        syncTime: new Date(0),
        chainVersionProbe: chainReporting(v8Version),
        ...sources,
      }),
      (wallet) => wallet.stop,
    );

  const neverAnswering: DustTimelineStartProbe = () => new Promise(() => undefined);

  it('gives up after the time the configuration allows, and starts as a wallet without the option would', async () =>
    Effect.gen(function* () {
      const [waited, wallet] = yield* Effect.timed(
        startedWallet({ dustTimelineStartProbe: neverAnswering, dustTimelineSearch: { timeoutMs: 50 } }),
      );

      expect(Duration.toSeconds(waited)).toBeLessThan(10);
      expect(yield* wallet.activeTag).toBe(V1Tag);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('stops the search when it gives up, so the indexer is not asked for an answer nobody will read', async () =>
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<void>();
      const endlessSearch = () => Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)));
      const probes = dustWalletProbes(
        {
          networkId,
          indexerClientConnection: { indexerHttpUrl: 'http://localhost:8088/api/v4/graphql' },
          txHistoryStorage: new InMemoryTransactionHistoryStorage(DustTransactionHistoryEntrySchema),
          costParameters: { feeBlocksMargin: 0 },
          forks: { v9: forkVersion, v10: ProtocolVersion.V10NativeForkVersion },
          chainVersionProbe: chainReporting(v8Version),
          skipLedgerV8DustHistory: true,
        },
        endlessSearch,
      );

      yield* startedWallet({ ...probes, dustTimelineSearch: { timeoutMs: 50 } });

      const stopping = yield* Deferred.await(stopped).pipe(Effect.timeoutOption('5 seconds'));
      expect(Option.isSome(stopping)).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise));

  it.each<{ limit: string; dustTimelineSearch: ForkWalletConfig['dustTimelineSearch']; tag: symbol }>([
    { limit: 'a limit above it', dustTimelineSearch: { timeoutMs: 120_000 }, tag: V2Tag },
    { limit: 'no limit configured', dustTimelineSearch: undefined, tag: V1Tag },
  ])('starts on $tag.description when the answer takes 108 s, with $limit', async ({ dustTimelineSearch, tag }) => {
    vi.useFakeTimers();
    try {
      const answeringLate: DustTimelineStartProbe = () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(Option.some({ cursor: 41n, version: v9Version })), 108_000);
        });
      const activeTag = Effect.gen(function* () {
        const wallet = yield* startedWallet({ dustTimelineStartProbe: answeringLate, dustTimelineSearch });
        return yield* wallet.activeTag;
      }).pipe(Effect.scoped, Effect.runPromise);
      await vi.advanceTimersByTimeAsync(120_000);

      expect(await activeTag).toBe(tag);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Every line written to the console for the rest of the scope, while the console itself stays quiet.
   *
   * @remarks
   *   The wallet runs on its own Effect runtime behind a Promise API, so its log lines reach only the global console, not
   *   a logger the test could provide. The array is mutated by the spy: it is test scaffolding, released with the
   *   scope.
   */
  const capturedConsole: Effect.Effect<readonly string[], never, Scope.Scope> = Effect.acquireRelease(
    Effect.sync(() => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
      return { lines, spy };
    }),
    ({ spy }) => Effect.sync(() => spy.mockRestore()),
  ).pipe(Effect.map(({ lines }) => lines));

  const warningsOfStart = (dustTimelineStartProbe: DustTimelineStartProbe): Promise<readonly string[]> =>
    Effect.gen(function* () {
      const lines = yield* capturedConsole;
      yield* startedWallet({ dustTimelineStartProbe, dustTimelineSearch: { timeoutMs: 50 } });
      return lines.filter((line) => line.includes('level=WARN'));
    }).pipe(Effect.scoped, Effect.runPromise);

  it.each<{ outcome: string; probe: DustTimelineStartProbe }>([
    { outcome: 'does not answer in time', probe: neverAnswering },
    { outcome: 'fails', probe: () => Promise.reject(new Error('the indexer cannot be reached')) },
    { outcome: 'answers a version below the boundary', probe: timelineReaching(2n, v8Version) },
  ])('warns that it will replay the ledger-v8 dust history when the search $outcome', async ({ probe }) => {
    expect(await warningsOfStart(probe)).toEqual([expect.stringContaining('ledger-v8 dust history')]);
  });

  it.each<{ outcome: string; probe: DustTimelineStartProbe }>([
    { outcome: 'finds the boundary', probe: timelineReaching(41n, v9Version) },
    { outcome: 'has nothing to find', probe: () => Promise.resolve(Option.none()) },
  ])('warns about nothing when the search $outcome', async ({ probe }) => {
    expect(await warningsOfStart(probe)).toEqual([]);
  });
});

describe('a dust wallet starting on a chain that has already forked', () => {
  it('hands over on the first batch, having applied nothing, and syncs on the V2 variant', async () =>
    Effect.gen(function* () {
      // No probe: the shape of every wallet built without one, and of every application that would rather not have
      // its start depend on reaching an indexer.
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v9Version);

      const migration = yield* wallet.awaitMigration;

      // The chain is past the boundary, so the V1 variant owns none of it: it read the version, applied no
      // event, and handed over with a cursor that has not moved.
      expect(migration.from.protocolVersion).toBeGreaterThanOrEqual(forkVersion);
      expect(migration.from.appliedIndex).toBe(0n);
      expect(migration.to.dustCount).toBe(0);
      // Identity crosses, which is what lets the V2 variant read anything addressed to this wallet at all.
      expect(migration.to.dustPublicKey).toBe(ledgerV9.DustSecretKey.fromSeed(dustSeed()).publicKey);

      // And the V2 variant does the syncing, having been started with key material of its own ledger version.
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      expect(synced.state.protocolVersion).toBeGreaterThanOrEqual(forkVersion);
      expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('hands over the same way when it asked the chain and got no answer', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v9Version, unreachableChain);

      // A question that cannot be answered leaves the wallet exactly where a wallet that never asked would be — and,
      // above all, leaves it started. An unreachable chain is not a reason to fail to start.
      const migration = yield* wallet.awaitMigration;
      expect(migration.from.appliedIndex).toBe(0n);

      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V2Tag);
      expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('a dust wallet starting on a chain that has not forked', () => {
  it('syncs on the V1 variant and stays there', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, v8Version);

      // Everything the chain has, read by the ledger version that produced it — from a seed, which is the only key
      // material that answers for a variant the wallet's own API does not speak.
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(balanceAt(synced.state, chain.syncTime)).toBeGreaterThan(0n);
      expect(synced.state.protocolVersion).toBeLessThan(forkVersion);

      expect(yield* wallet.activeTag).toBe(V1Tag);
      expect(yield* wallet.migration).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise));

  it.each([
    'createDustGenerationTransaction',
    'addDustGenerationSignature',
    'addDustRegistrationSignature',
    'calculateFee',
    'estimateFee',
    'balanceTransactions',
  ])('answers %s while it is still on ledger-v8, with the ledger version the chain is on', async (operation) =>
    Effect.gen(function* () {
      const wallet = yield* syncedV1Wallet;

      const call = transactionBuildingCalls(wallet).find(([name]) => name === operation)!;
      const answer = yield* Effect.promise(call[1]);

      // It answered rather than refusing. Where the answer is a transaction it is stamped with the version that built
      // it — a ledger-v8 one — so everything that routes on the version afterwards has what it needs; where it is a
      // number (a fee), the answer is the number ledger-v8's own cost model gives.
      if (WalletTransaction.is(answer)) {
        expect(answer.protocolVersion).toBeLessThan(forkVersion);
      } else {
        expect(answer).toBeDefined();
      }
      expect(yield* wallet.activeTag).toBe(V1Tag);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('attaches a registration on the V1 variant, which is what raises when there is nowhere to attach it', async () =>
    Effect.gen(function* () {
      // The only intent `attachDustRegistration` can act on is one the *unshielded* wallet built, which this suite has
      // no way to produce — so what is asserted here is the thing the refusal it replaced hid: the call reaches the
      // V1 variant's own transacting and is answered by it. The error is that capability's own, about the state
      // of the intent, and is neither a refusal to transact ledger-v8 nor a version mismatch.
      const wallet = yield* syncedV1Wallet;
      const ttl = new Date(Date.now() + 3_600_000);
      const verifyingKey = ledgerV9.signatureVerifyingKey(signingKey());
      const base = yield* Effect.promise(() => registrationTransaction(wallet, ttl, verifyingKey, true));

      const failure = Option.getOrThrow(
        yield* failureOf(wallet.dust.attachDustRegistration(base, new Date(), verifyingKey, undefined, 0n)),
      );

      expect(failure).not.toBeInstanceOf(ProtocolVersionMismatchError);
      expect(String(failure)).toContain('already has a dust registration attached');
    }).pipe(Effect.scoped, Effect.runPromise));

  it('pays a fee out of the dust it actually holds', async () =>
    Effect.gen(function* () {
      // The refusal these replaced could be satisfied by any wallet at all; this cannot. Balancing selects dust the
      // V1 variant synchronized, with the V1 variant's own key, and prices it against a ledger-v8 block.
      const wallet = yield* syncedV1Wallet;

      const { transaction, blockData } = yield* Effect.promise(() =>
        wallet.dust.balanceTransactions([v8Transaction()], new Date(Date.now() + 3_600_000)),
      );

      expect(transaction.protocolVersion).toBeLessThan(forkVersion);
      expect(blockData.ledgerParameters).toBeInstanceOf(V8LedgerParameters);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('refuses a transaction built on the other side of the boundary, naming both versions', async () =>
    Effect.gen(function* () {
      const wallet = yield* syncedV1Wallet;

      const failure = Option.getOrThrow(yield* failureOf(wallet.dust.calculateFee([v9Transaction()])));

      expect(failure).toBeInstanceOf(ProtocolVersionMismatchError);
      expect(failure).toMatchObject({ authoredFor: forkVersion });
    }).pipe(Effect.scoped, Effect.runPromise));

  it('refuses a signature of a scheme ledger-v8 does not have', async () =>
    Effect.gen(function* () {
      // The one scalar that genuinely changed shape at the fork. An ecdsa signature has no ledger-v8 encoding at all,
      // so it is refused by name rather than lowered into bytes that ledger version would misread.
      const wallet = yield* syncedV1Wallet;

      const failure = Option.getOrThrow(
        yield* failureOf(
          wallet.dust.addDustRegistrationSignature(v8Transaction(), { tag: 'ecdsa', value: '00'.repeat(64) }),
        ),
      );

      expect(failure).toMatchObject({ kind: 'ecdsa' });
    }).pipe(Effect.scoped, Effect.runPromise));

  it('reverts a transaction of the other epoch by doing nothing to its state', async () =>
    Effect.gen(function* () {
      // Reverting releases dust a transaction booked, and a transaction of the other ledger version cannot have
      // booked any of this variant's. So this resolves, changes nothing, and is deliberately not a version mismatch:
      // the facade reverts all three wallets together when a submission fails in a way that proves no block holds the
      // transaction, and a refusal here would strand that whole path.
      const wallet = yield* syncedV1Wallet;

      yield* Effect.promise(() => wallet.dust.revertTransaction(v9Transaction()));

      const after = yield* wallet.currentState;
      expect(dustCount(after.state)).toBe(DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V1Tag);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('still splits Night UTxOs for a registration, which needs no proving at all', async () =>
    Effect.gen(function* () {
      // Plain arithmetic over plain data — no ledger object crosses it — so the V1 variant answers it exactly as
      // the ledger-v9 one does. Gating it would break fee estimation on a chain that has not forked yet, for no reason.
      const wallet = yield* syncedV1Wallet;

      const split = yield* Effect.promise(() => wallet.dust.splitNightUtxosForDustRegistration(new Date(), [], true));

      expect(split.guaranteedUtxos).toEqual([]);
      expect(split.fallibleUtxos).toEqual([]);
      expect(yield* wallet.activeTag).toBe(V1Tag);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/**
 * Whether a first-time registration can pay its own fee, asked of whichever variant is running.
 *
 * @remarks
 *   The check is the one failure of the wallet's promise surface that reaches callers as the error itself rather than the
 *   fiber wrapper around it: a registration flow reads the shortfall and the estimate off it to decide how long to
 *   wait, so the fields must survive the promise boundary on both sides of the fork.
 */
describe('a dust wallet checking whether a registration can pay its own fee', () => {
  const onChainAt = [
    { variant: 'V1', version: v8Version, tag: V1Tag },
    { variant: 'V2', version: v9Version, tag: V2Tag },
  ] as const;

  const syncedWalletAt = (version: ProtocolVersion.ProtocolVersion) =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const wallet = yield* walletOnChainAt(chain, version, chainReporting(version));
      yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      return wallet;
    });

  it.each(onChainAt)(
    'rejects on the $variant variant with the typed error, not a wrapper around it',
    async ({ version, tag }) =>
      Effect.gen(function* () {
        const wallet = yield* syncedWalletAt(version);
        expect(yield* wallet.activeTag).toBe(tag);
        const now = new Date();
        // Created this instant, so it has generated nothing yet but will.
        const fresh = { ...nightUtxo(ledgerV9.signatureVerifyingKey(signingKey())), ctime: now };
        const fee = 1_000_000n;

        const rejection = yield* Effect.promise(() =>
          wallet.dust.ensureFeeCoverage(now, [fresh], 0n, fee).then(
            () => undefined,
            (error: unknown) => error,
          ),
        );

        expect(rejection).toBeInstanceOf(Error);
        expect(Runtime.isFiberFailure(rejection)).toBe(false);
        expect(rejection).toMatchObject({
          _tag: 'Wallet.InsufficientDustForFee',
          claimableFeePayment: 0n,
          fee,
          shortfall: fee,
          estimate: { _tag: 'Reachable' },
        });
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each(onChainAt)('resolves on the $variant variant when the fee is already covered', async ({ version, tag }) =>
    Effect.gen(function* () {
      const wallet = yield* syncedWalletAt(version);
      expect(yield* wallet.activeTag).toBe(tag);
      const now = new Date();
      // An hour old, so it has generated far more than a one-Speck fee.
      const aged = {
        ...nightUtxo(ledgerV9.signatureVerifyingKey(signingKey())),
        ctime: new Date(now.getTime() - 3_600_000),
      };

      const outcome = yield* failureOf(wallet.dust.ensureFeeCoverage(now, [aged], 1n, 1n));

      expect(outcome).toStrictEqual(Option.none());
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each(onChainAt)(
    'judges the fee payment the transaction carries, not a fresh reading, on the $variant variant',
    async ({ version, tag }) =>
      Effect.gen(function* () {
        // The state says an aged UTxO covers a one-Speck fee, but the transaction was built with no fee payment at
        // all: what reaches the chain is the payment attached, so that is what must cover the fee.
        const wallet = yield* syncedWalletAt(version);
        expect(yield* wallet.activeTag).toBe(tag);
        const now = new Date();
        const aged = {
          ...nightUtxo(ledgerV9.signatureVerifyingKey(signingKey())),
          ctime: new Date(now.getTime() - 3_600_000),
        };

        const rejection = yield* Effect.promise(() =>
          wallet.dust.ensureFeeCoverage(now, [aged], 0n, 1n).then(
            () => undefined,
            (error: unknown) => error,
          ),
        );

        expect(rejection).toMatchObject({
          _tag: 'Wallet.InsufficientDustForFee',
          claimableFeePayment: 0n,
          fee: 1n,
          shortfall: 1n,
        });
      }).pipe(Effect.scoped, Effect.runPromise),
  );
});

/**
 * A dust wallet on a chain past the boundary that has shown it nothing.
 *
 * @remarks
 *   The hazard the probe closes, and the reason it is a correctness item rather than an optimization. A wallet learns the
 *   chain's version from the events it observes, so one that has observed none holds the only version it can assume:
 *   the bottom of the timeline. That is not a transient state on a chain whose dust timeline contains nothing addressed
 *   to this wallet — it is where the wallet stays, for as long as it runs. And since transacting works on either side
 *   of the boundary, the wallet does not refuse: it prices and builds with the wrong ledger version, against a chain
 *   that will reject the result.
 *
 *   Modelled by a wire that never emits, which is exactly the observable position of a wallet whose source has nothing to
 *   deliver. What is asserted is the epoch the wallet believes it is in, read through a call that enforces it.
 */
describe('a dust wallet on a chain that has shown it no events', () => {
  const walletOnSilentChain = (chainVersionProbe?: ChainVersionProbe): Effect.Effect<ForkWallet, never, Scope.Scope> =>
    Effect.gen(function* () {
      const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
      const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

      const wallet = yield* makeForkWallet({
        v8: Stream.fromQueue(wire),
        replayed: Deferred.await(replayed),
        networkId,
        forkVersion,
        seed: dustSeed(),
        dustParameters,
        syncTime: new Date(),
        ...(chainVersionProbe !== undefined ? { chainVersionProbe } : {}),
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      return wallet;
    });

  it('believes it is on ledger-v8, and refuses the chain’s own transactions, when it never asked', async () =>
    Effect.gen(function* () {
      const wallet = yield* walletOnSilentChain();

      const failure = Option.getOrThrow(yield* failureOf(wallet.dust.calculateFee([v9Transaction()])));

      // A transaction of the ledger version this chain actually runs, refused by a wallet sitting on the same chain.
      expect(failure).toBeInstanceOf(ProtocolVersionMismatchError);
      expect(yield* wallet.activeTag).toBe(V1Tag);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('is in the epoch the chain is in, having asked it', async () =>
    Effect.gen(function* () {
      const wallet = yield* walletOnSilentChain(chainReporting(v9Version));

      // Same wallet, same silent chain, one question asked: the transaction is now one this wallet can price, and the
      // variant holding it is the one the chain is on.
      expect(yield* failureOf(wallet.dust.calculateFee([v9Transaction()]))).toStrictEqual(Option.none());
      expect(yield* wallet.activeTag).toBe(V2Tag);
      // With nothing synchronized to learn from, the answer is the only source of the version it reports.
      expect((yield* wallet.currentState).version).toBe(v9Version);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('projections fast-sync and the two-variant wallet', () => {
  it('is a ledger-v9 capability the V1 variant does not have and never will', () => {
    // The fact the next test rests on, asserted rather than stated in prose: the projections path exists only on the V2
    // variant. It needs `DustLocalState` APIs no published ledger-v8 has, so this is permanent rather than a gap to be
    // closed — the V1 variant syncs by event replay, full stop.
    expect(V2Sync.makeEventLessSyncService).toBeDefined();
    expect(V2Sync.makeEventLessSyncCapability).toBeDefined();
    expect('makeEventLessSyncService' in V1Sync).toBe(false);
    expect('makeEventLessSyncCapability' in V1Sync).toBe(false);
  });

  it('runs only from the boundary in a two-variant wallet, which is on its V1 variant wherever the chain has not forked', async () =>
    Effect.gen(function* () {
      // Projections are a V2 capability, so a two-variant wallet whose V2 variant syncs by projections — the composition
      // `docs-snippets`' `dust-fast-sync.ts` builds with `CustomForkingDustWallet` — runs them exactly while it is on that
      // variant, and replays events below the boundary. Which variant that is follows the chain, and the start probe only
      // changes where a wallet begins, not what each variant syncs with: on a chain past the boundary the probed wallet
      // starts on V2, and on one that has not forked it is on V1.
      const chain = yield* Effect.promise(() => buildDustChain());

      const probed = yield* walletOnChainAt(chain, v9Version, chainReporting(v9Version));
      expect(yield* probed.activeTag).toBe(V2Tag);

      // The same class, the same registration, a chain that has not forked: the events variant, and no way for it to
      // be anything else.
      const belowBoundary = yield* walletOnChainAt(chain, v8Version, chainReporting(v8Version));
      expect(yield* belowBoundary.activeTag).toBe(V1Tag);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/**
 * The escape hatch for a caller that will not part with a seed, put to the test it exists for.
 *
 * @remarks
 *   `startWithKeys` is documented as fork-safe — that is the whole reason it demands both sides rather than the one key
 *   an application holds — and every other proof in this package reaches its fork from a seed. So the claim that the
 *   two dust keys are as good as the seed they would have been derived from is the one thing about this start worth
 *   stating, and it is stated by making it cross: the V1 variant reads the ledger-v8 timeline with the ledger-v8 key,
 *   and the V2 variant re-discovers the same dust from the replay.
 */
describe('a dust wallet built from both ledger versions’ dust keys rather than a seed', () => {
  it('syncs the timeline below the boundary and crosses it, re-discovering the same dust', async () =>
    Effect.gen(function* () {
      const chain = yield* Effect.promise(() => buildDustChain());
      const history = numberedFrom(chain.eventBytes, 1, Number(v8Version));
      const replay = numberedFrom(chain.eventBytes, DUST_EVENT_COUNT + 1, Number(forkVersion));
      const wire = yield* Queue.unbounded<readonly TimelineEvent[]>();
      const replayed = yield* Deferred.make<readonly TimelineEvent[]>();

      const wallet = yield* makeForkWallet({
        v8: Stream.fromQueue(wire),
        replayed: Deferred.await(replayed),
        networkId,
        forkVersion,
        seed: dustSeed(),
        // The one difference from every other start in this file: two key objects, and no seed retained anywhere.
        startFrom: 'keys',
        dustParameters,
        syncTime: chain.syncTime,
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;

      // Read below the boundary, by the ledger version that framed those events — which is the half a wallet holding
      // only the ledger-v9 key could not do.
      yield* Queue.offer(wire, history);
      const synced = yield* wallet.awaitState((state) => dustCount(state.state) === DUST_EVENT_COUNT);
      expect(yield* wallet.activeTag).toBe(V1Tag);
      const v8Balance = balanceAt(synced.state, chain.syncTime);
      expect(v8Balance).toBeGreaterThan(0n);

      // And across: the boundary event reaches the still-open ledger-v8 subscription, and the replay answers.
      yield* Queue.offer(wire, [replay[0]]);
      yield* Deferred.succeed(replayed, replay);

      const migration = yield* wallet.awaitMigration;
      expect(migration.to.dustCount).toBe(0);

      const crossed = yield* wallet.awaitState(
        (state) => state.version >= forkVersion && dustCount(state.state) === DUST_EVENT_COUNT,
      );
      expect(yield* wallet.activeTag).toBe(V2Tag);
      expect(balanceAt(crossed.state, chain.syncTime)).toBe(v8Balance);
    }).pipe(Effect.scoped, Effect.runPromise));
});
