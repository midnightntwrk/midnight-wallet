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
import * as ledger from '@midnightntwrk/ledger-v8';
import { InMemoryTransactionHistoryStorage, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Match,
  Ref,
  Scope,
  Stream,
  SubscriptionRef,
  TestClock,
  TestContext,
} from 'effect';
import { describe, expect, it } from 'vitest';
import { makeDefaultCoinsAndBalancesCapability } from '../CoinsAndBalances.js';
import { CoreWallet, type HistoryBacklogItem } from '../CoreWallet.js';
import { makeDefaultKeysCapability } from '../Keys.js';
import { RunningV1Variant } from '../RunningV1Variant.js';
import { makeDefaultV1SerializationCapability } from '../Serialization.js';
import { type ChangesResult, type SyncCapability, type SyncService } from '../Sync.js';
import { makeDefaultTransactingCapability } from '../Transacting.js';
import {
  makeDefaultTransactionHistoryService,
  type ShieldedHistoryStorage,
  ShieldedTransactionHistoryEntrySchema,
  type TransactionDetails,
  type TransactionHistoryService,
} from '../TransactionHistory.js';
import {
  BlocklessFinalizedEntryError,
  TransactionHistoryError,
  TransactionLookupRefusedError,
} from '../WalletError.js';

const networkId = NetworkId.NetworkId.Undeployed;

/** A sync update is the batch of tx hashes it carries; each becomes a state change whose `source` is that hash. */
type FakeSyncUpdate = readonly string[];

const changeOf = (source: string): ledger.ZswapStateChanges => ({ source, receivedCoins: [], spentCoins: [] });

const emptySection = { receivedCoins: [], spentCoins: [] };

const block = { hash: 'block-hash', height: 7, timestamp: 1_700_000_000 };

const detailsOf = (hash: string): TransactionDetails => ({
  hash,
  block,
  status: 'SUCCESS',
  identifiers: ['id-1'],
});

type Storage = InMemoryTransactionHistoryStorage<
  typeof ShieldedTransactionHistoryEntrySchema.Type,
  typeof ShieldedTransactionHistoryEntrySchema.Encoded
>;

type Entry = Awaited<ReturnType<Storage['getAll']>>[number];

/** What the indexer does when asked for a transaction's details. */
type IndexerAnswer = 'answers' | 'not yet indexed' | 'refuses' | 'blockless';

/** How the indexer answers for `hash` at `nowMillis` on the (test) clock, after `earlierLookups` lookups of it. */
type Indexer = (hash: string, nowMillis: number, earlierLookups: number) => IndexerAnswer;

/** An indexer that cannot answer for any transaction until `from`, and answers for every one from then on. */
const answersFrom =
  (from: Duration.Duration): Indexer =>
  (_hash, nowMillis) =>
    nowMillis >= Duration.toMillis(from) ? 'answers' : 'not yet indexed';

/** An indexer that only ever answers for `hashes`. */
const answersOnly =
  (hashes: readonly string[]): Indexer =>
  (hash) =>
    hashes.includes(hash) ? 'answers' : 'not yet indexed';

/** An indexer that refuses every query outright, as it does a 4xx or GraphQL error: waiting cannot change that. */
const refusesAll: Indexer = () => 'refuses';

/** A source that holds a finalized entry with no block for every transaction: waiting cannot add the block. */
const blocklessAll: Indexer = () => 'blockless';

/** An indexer that answers the first lookup of each transaction, and cannot answer any later one yet. */
const answersFirstLookupOnly: Indexer = (_hash, _nowMillis, earlierLookups) =>
  earlierLookups === 0 ? 'answers' : 'not yet indexed';

/** One indexer lookup: which transaction, and when on the (test) clock. */
type Lookup = { readonly hash: string; readonly atMillis: number };

/**
 * The default history service writing to `storage`, with its indexer lookup replaced by `indexer`; every lookup is
 * recorded in `lookups`.
 */
const historyServiceOf = (
  storage: ShieldedHistoryStorage,
  indexer: Indexer,
  lookups: Ref.Ref<readonly Lookup[]>,
): TransactionHistoryService => ({
  ...makeDefaultTransactionHistoryService(
    { txHistoryStorage: storage, indexerClientConnection: { indexerHttpUrl: 'http://localhost:9999/graphql' } },
    () => undefined,
  ),
  getTransactionDetails: (hash) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((atMillis) =>
        Ref.modify(lookups, (all) => [
          indexer(hash, atMillis, all.filter((lookup) => lookup.hash === hash).length),
          [...all, { hash, atMillis }],
        ]),
      ),
      Effect.flatMap((answer) =>
        Match.value(answer).pipe(
          Match.when('answers', () => Effect.succeed(detailsOf(hash))),
          Match.when('not yet indexed', () =>
            Effect.fail(new TransactionHistoryError({ message: `Indexer has not yet indexed transaction ${hash}` })),
          ),
          Match.when('refuses', () =>
            Effect.fail(
              new TransactionLookupRefusedError({ message: `The transaction metadata query for ${hash} was refused` }),
            ),
          ),
          Match.when('blockless', () =>
            Effect.fail(new BlocklessFinalizedEntryError({ message: `The entry for ${hash} records no block`, hash })),
          ),
          Match.exhaustive,
        ),
      ),
    ),
});

/** `storage` seen through `overrides`: what a storage with those methods replaced would do. */
const storageWith = (storage: Storage, overrides: Partial<ShieldedHistoryStorage>): ShieldedHistoryStorage => ({
  getAll: () => storage.getAll(),
  get: (hash) => storage.get(hash),
  serialize: () => storage.serialize(),
  gotPending: (entry) => storage.gotPending(entry),
  gotFinalized: (entry) => storage.gotFinalized(entry),
  gotRejected: (entry) => storage.gotRejected(entry),
  ...overrides,
});

const backlogOf = (wallet: CoreWallet): readonly HistoryBacklogItem[] => wallet.historyBacklog ?? [];

const backlogHashesOf = (wallet: CoreWallet): readonly string[] => backlogOf(wallet).map(({ hash }) => hash);

/**
 * A V1 variant syncing `batches` from a wallet whose snapshot carried `backlog`, its history going through `service`.
 * Each applied update yields a new state object.
 */
const makeVariant = (
  scope: Scope.Scope,
  batches: readonly FakeSyncUpdate[],
  service: TransactionHistoryService,
  changeFor: (source: string) => ledger.ZswapStateChanges = changeOf,
  backlog: readonly HistoryBacklogItem[] = [],
) =>
  Effect.gen(function* () {
    const syncService: SyncService<CoreWallet, null, FakeSyncUpdate> = { updates: () => Stream.fromIterable(batches) };
    const syncCapability: SyncCapability<CoreWallet, FakeSyncUpdate, ChangesResult> = {
      applyUpdate: (state, sources) => [{ ...state }, { changes: sources.map(changeFor), protocolVersion: 1 }],
    };
    const coinsAndBalancesCapability = makeDefaultCoinsAndBalancesCapability();
    const keysCapability = makeDefaultKeysCapability();
    const coinSelection = () => undefined;
    const secretKeys = ledger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 1));
    const initial = CoreWallet.init(new ledger.ZswapLocalState(), secretKeys, networkId);
    const stateRef = yield* SubscriptionRef.make<CoreWallet>(
      backlog.length === 0 ? initial : { ...initial, historyBacklog: backlog },
    );
    const variant = new RunningV1Variant(
      scope,
      {
        stateRef,
        activationRange: ProtocolVersion.makeRange(
          ProtocolVersion.MinSupportedVersion,
          ProtocolVersion.MaxSupportedVersion,
        ),
      },
      {
        serializationCapability: makeDefaultV1SerializationCapability(),
        syncService,
        syncCapability,
        transactingCapability: makeDefaultTransactingCapability({ networkId }, () => ({
          coinSelection,
          coinsAndBalancesCapability,
          keysCapability,
        })),
        coinsAndBalancesCapability,
        keysCapability,
        coinSelection,
        transactionHistoryService: service,
      },
    );
    return { variant, stateRef };
  });

type Run = {
  /** The history the test seeds and inspects. */
  readonly storage: Storage;
  readonly batches?: readonly FakeSyncUpdate[];
  /** The backlog the wallet's snapshot carried when it was restored. */
  readonly backlog?: readonly HistoryBacklogItem[];
  readonly indexer: Indexer;
  /** How long to let pass on the test clock once the sync has started. */
  readonly settleFor: Duration.Duration;
  /** How many times the sync is started, one after the other. */
  readonly syncRuns?: number;
  /** The change each hash in a batch stands for; one with no coins unless a test gives it some. */
  readonly changeFor?: (source: string) => ledger.ZswapStateChanges;
  /** The storage the wallet writes through; `storage` itself unless a test fails some of its calls. */
  readonly storageSeenByWallet?: (storage: Storage) => ShieldedHistoryStorage;
};

/** What a snapshot taken at one state change would be saved with, beside the hashes the history held then. */
type Moment = { readonly backlog: readonly string[]; readonly history: readonly string[] };

type LogLine = { readonly level: string; readonly message: string };

/**
 * Runs a V1 variant over `batches` against `storage`, recording the backlog and the history at each state change, every
 * indexer lookup and every log line, and lets `settleFor` pass on the test clock.
 */
const runVariant = ({
  storage,
  batches = [],
  backlog = [],
  indexer,
  settleFor,
  syncRuns = 1,
  changeFor,
  storageSeenByWallet,
}: Run) => {
  // Test setup: the logger is called synchronously, so its lines are collected outside the Effect.
  const logs: LogLine[] = [];
  const recordingLogger = Logger.make(({ logLevel, message }) => {
    logs.push({
      level: logLevel.label,
      message: (Array.isArray(message) ? message : [message]).filter((m) => typeof m === 'string').join(' '),
    });
  });

  return Effect.gen(function* () {
    const lookups = yield* Ref.make<readonly Lookup[]>([]);
    const scope = yield* Scope.make();
    const { variant, stateRef } = yield* makeVariant(
      scope,
      batches,
      historyServiceOf(storageSeenByWallet?.(storage) ?? storage, indexer, lookups),
      changeFor,
      backlog,
    );

    // The history is read after the state change is seen, so it can only hold more than it did at that moment.
    const moments = yield* Ref.make<readonly Moment[]>([]);
    const watching = yield* Deferred.make<void>();
    const watcher = yield* stateRef.changes.pipe(
      Stream.runForEach((state) =>
        Effect.promise(() => storage.getAll()).pipe(
          Effect.flatMap((entries) =>
            Ref.update(moments, (all) => [
              ...all,
              { backlog: backlogHashesOf(state), history: entries.map((e) => e.hash) },
            ]),
          ),
          Effect.zipRight(Deferred.succeed(watching, undefined)),
        ),
      ),
      Effect.fork,
    );
    // Sync only once the watcher has seen the starting state, so it observes every state the sync moves to.
    yield* Deferred.await(watching);

    // Forked, so a sync that keeps failing and retrying cannot hold the test up; the clock is moved on regardless.
    const syncing = yield* variant
      .startSync(null)
      .pipe(Stream.runDrain, Effect.provideService(Scope.Scope, scope), Effect.repeatN(syncRuns - 1), Effect.fork);
    yield* TestClock.adjust(settleFor);
    const observed = {
      moments: yield* Ref.get(moments),
      entries: yield* Effect.promise(() => storage.getAll()),
      backlog: backlogOf(yield* SubscriptionRef.get(stateRef)),
      lookups: yield* Ref.get(lookups),
    };

    yield* Fiber.interrupt(syncing);
    yield* Fiber.interrupt(watcher);
    yield* Scope.close(scope, Exit.void);
    return { ...observed, logs: [...logs] };
  }).pipe(
    Effect.provide(Layer.merge(TestContext.TestContext, Logger.replace(Logger.defaultLogger, recordingLogger))),
    Effect.runPromise,
  );
};

const entryOf = (entries: readonly Entry[], hash: string): Entry | undefined =>
  entries.find((entry) => entry.hash === hash);

/** The log lines at `level` that name the transaction `hash`. */
const logsNaming = (logs: readonly LogLine[], level: string, hash: string): readonly LogLine[] =>
  logs.filter((line) => line.level === level && line.message.includes(hash));

const emptyStorage = (): Storage => new InMemoryTransactionHistoryStorage(ShieldedTransactionHistoryEntrySchema);

const backlogItem = (hash: string, section: HistoryBacklogItem['section'] = emptySection): HistoryBacklogItem => ({
  hash,
  protocolVersion: 1,
  section,
});

const finalizedLifecycle = {
  status: 'finalized',
  finalizedBlock: { hash: block.hash, height: block.height, timestamp: new Date(block.timestamp) },
};

/** Nine hashes: one more than the wallet's eight concurrent indexer lookups. */
const nineHashes = Array.from({ length: 9 }, (_, i) => `tx-${i + 1}`);

const coinOf = (value: bigint, mtIndex: bigint) => ({ type: '00'.repeat(32), nonce: '01'.repeat(32), value, mtIndex });

describe('RunningV1Variant history backlog', () => {
  it('should add each applied change to the backlog in the update that applies it, so no snapshot is ahead of its history', async () => {
    // The indexer never answers within the test, so the backlog is the only record of `tx`.
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [['tx']],
      indexer: answersFrom(Duration.days(1)),
      settleFor: Duration.millis(1),
    });

    // The first moment is the state before the batch; every later one is a state that has moved past `tx`.
    expect(result.moments.length).toBeGreaterThan(1);
    expect(result.moments.slice(1).every(({ backlog }) => backlog.includes('tx'))).toBe(true);
    expect(result.backlog).toEqual([backlogItem('tx')]);
  });

  it('should keep every applied change in the backlog or the history at every state, dropping it from the backlog only once its entry is written', async () => {
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [['tx-1', 'tx-2'], ['tx-3']],
      indexer: answersFrom(Duration.minutes(10)),
      settleFor: Duration.hours(1),
    });

    const applied = ['tx-1', 'tx-2', 'tx-3'];
    // Once a state carries a change, every later state must account for it.
    const firstSeen = (hash: string) => result.moments.findIndex(({ backlog }) => backlog.includes(hash));
    applied.forEach((hash) => {
      expect(firstSeen(hash)).toBeGreaterThan(0);
      result.moments
        .slice(firstSeen(hash))
        .forEach(({ backlog, history }) => expect(backlog.includes(hash) || history.includes(hash)).toBe(true));
    });
    expect(result.backlog).toEqual([]);
  });

  it('should write the entry with its details and drop it from the backlog once the indexer answers', async () => {
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [['tx']],
      indexer: answersFrom(Duration.minutes(10)),
      settleFor: Duration.hours(1),
    });

    const entry = entryOf(result.entries, 'tx');
    expect(entry?.lifecycle).toEqual(finalizedLifecycle);
    expect(entry?.status).toBe('SUCCESS');
    expect(entry?.identifiers).toEqual(['id-1']);
    expect(entry?.shielded).toEqual(emptySection);
    expect(result.backlog).toEqual([]);
  });

  it('should carry the coins the change received and spent in its backlog item, and write them into the entry', async () => {
    const changeFor = (source: string): ledger.ZswapStateChanges => ({
      source,
      receivedCoins: [{ type: '00'.repeat(32), nonce: '01'.repeat(32), value: 10n, mt_index: 3n }],
      spentCoins: [{ type: '00'.repeat(32), nonce: '01'.repeat(32), value: 4n, mt_index: 1n }],
    });
    const section = { receivedCoins: [coinOf(10n, 3n)], spentCoins: [coinOf(4n, 1n)] };

    const waiting = await runVariant({
      storage: emptyStorage(),
      batches: [['tx']],
      indexer: answersFrom(Duration.days(1)),
      settleFor: Duration.millis(1),
      changeFor,
    });
    const written = await runVariant({
      storage: emptyStorage(),
      batches: [['tx']],
      indexer: answersFrom(Duration.zero),
      settleFor: Duration.hours(1),
      changeFor,
    });

    expect(waiting.backlog).toEqual([backlogItem('tx', section)]);
    expect(entryOf(written.entries, 'tx')?.shielded).toEqual(section);
  });

  it('should write and drop a backlog item the snapshot carried when the wallet starts, without any new sync update', async () => {
    const section = { receivedCoins: [coinOf(10n, 3n)], spentCoins: [] };
    const result = await runVariant({
      storage: emptyStorage(),
      backlog: [backlogItem('tx', section)],
      indexer: answersFrom(Duration.zero),
      settleFor: Duration.hours(1),
    });

    const entry = entryOf(result.entries, 'tx');
    expect(entry?.lifecycle).toEqual(finalizedLifecycle);
    expect(entry?.shielded).toEqual(section);
    expect(entry?.protocolVersion).toBe(1);
    expect(result.backlog).toEqual([]);
  });

  it('should look a carried backlog item up once per wallet, however often its sync is started', async () => {
    const result = await runVariant({
      storage: emptyStorage(),
      backlog: [backlogItem('tx')],
      indexer: answersFrom(Duration.zero),
      settleFor: Duration.hours(1),
      syncRuns: 2,
    });

    expect(result.lookups.filter(({ hash }) => hash === 'tx')).toHaveLength(1);
  });

  it('should look each transaction up once when the snapshot carried one and a new batch applies another', async () => {
    const result = await runVariant({
      storage: emptyStorage(),
      backlog: [backlogItem('tx-carried')],
      batches: [['tx-new']],
      indexer: answersFrom(Duration.zero),
      settleFor: Duration.hours(1),
    });

    expect(result.lookups.map(({ hash }) => hash).sort()).toEqual(['tx-carried', 'tx-new']);
    expect(result.backlog).toEqual([]);
  });

  it('should leave the history as one write leaves it when the wallet stopped between writing an entry and dropping it from the backlog', async () => {
    const writtenOnce = emptyStorage();
    await runVariant({
      storage: writtenOnce,
      batches: [['tx']],
      indexer: answersFrom(Duration.zero),
      settleFor: Duration.hours(1),
    });
    // The entry is in the history and the snapshot still carries it, as a stop between the two updates leaves them.
    const written = InMemoryTransactionHistoryStorage.restore(
      await writtenOnce.serialize(),
      ShieldedTransactionHistoryEntrySchema,
    );
    const before = await written.getAll();
    expect(entryOf(before, 'tx')?.lifecycle).toEqual(finalizedLifecycle);

    const twice = await runVariant({
      storage: written,
      backlog: [backlogItem('tx')],
      indexer: answersFrom(Duration.zero),
      settleFor: Duration.hours(1),
    });

    expect(twice.lookups.filter(({ hash }) => hash === 'tx')).toHaveLength(1);
    expect(twice.entries).toEqual(before);
    expect(twice.backlog).toEqual([]);
  });

  it('should try a lookup the indexer cannot answer yet again about a minute later, keeping the change on the backlog meanwhile', async () => {
    const tx = 'cc'.repeat(32);
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [[tx]],
      indexer: answersFrom(Duration.days(1)),
      // A minute with jitter is 48 to 72 seconds.
      settleFor: Duration.seconds(73),
    });

    const times = result.lookups.filter(({ hash }) => hash === tx).map(({ atMillis }) => atMillis);
    expect(times).toHaveLength(2);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(47_000);
    expect(result.backlog).toEqual([backlogItem(tx)]);
    // Each failed lookup is logged as a warning naming its transaction, so a backlog that does not empty can be traced.
    const retryWarnings = result.logs.filter(
      ({ level, message }) => level === 'WARN' && message.includes(tx) && message.includes('trying again'),
    );
    expect(retryWarnings).toHaveLength(times.length);
  });

  it('should look a transaction up once when its lookup is refused, and keep it on the backlog for the next start', async () => {
    const tx = 'aa'.repeat(32);
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [[tx]],
      indexer: refusesAll,
      settleFor: Duration.hours(1),
    });

    expect(result.lookups.filter(({ hash }) => hash === tx)).toHaveLength(1);
    expect(result.backlog).toEqual([backlogItem(tx)]);
    expect(entryOf(result.entries, tx)).toBeUndefined();
    // Logged once as an error naming its transaction, since nothing tries it again before the wallet next starts or the
    // V2 variant takes over.
    expect(logsNaming(result.logs, 'ERROR', tx)).toHaveLength(1);
    // Never as a warning: a warning says the lookup will be tried again, and a refused one is not.
    expect(logsNaming(result.logs, 'WARN', tx)).toHaveLength(0);
  });

  it('should look a transaction up once when its only source holds an entry with no block, and keep it on the backlog for the next start', async () => {
    const tx = 'bb'.repeat(32);
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [[tx]],
      indexer: blocklessAll,
      settleFor: Duration.hours(1),
    });

    // Waiting cannot add the block, so an hour brings no second lookup.
    expect(result.lookups.filter(({ hash }) => hash === tx)).toHaveLength(1);
    expect(result.backlog).toEqual([backlogItem(tx)]);
    expect(entryOf(result.entries, tx)).toBeUndefined();
    // Logged once as an error naming its transaction, and never as a warning, which would promise another try.
    expect(logsNaming(result.logs, 'ERROR', tx)).toHaveLength(1);
    expect(logsNaming(result.logs, 'WARN', tx)).toHaveLength(0);
  });

  it('should keep a second backlog item for the same transaction until its own entry is written, so a transaction split across two updates loses no section', async () => {
    // One transaction whose changes arrive in two updates: the first carries what it received, the second what it spent.
    const received = { receivedCoins: [coinOf(10n, 3n)], spentCoins: [] };
    const spent = { receivedCoins: [], spentCoins: [coinOf(4n, 1n)] };
    const changeFor = (source: string): ledger.ZswapStateChanges =>
      source === 'tx received'
        ? {
            source: 'tx',
            receivedCoins: [{ type: '00'.repeat(32), nonce: '01'.repeat(32), value: 10n, mt_index: 3n }],
            spentCoins: [],
          }
        : {
            source: 'tx',
            receivedCoins: [],
            spentCoins: [{ type: '00'.repeat(32), nonce: '01'.repeat(32), value: 4n, mt_index: 1n }],
          };

    const result = await runVariant({
      storage: emptyStorage(),
      batches: [['tx received'], ['tx spent']],
      // The first lookup answers; the second waits on an indexer that cannot answer it yet.
      indexer: answersFirstLookupOnly,
      // Short of the minute after which the waiting lookup is tried again.
      settleFor: Duration.seconds(10),
      changeFor,
    });

    expect(result.lookups.map(({ hash }) => hash)).toEqual(['tx', 'tx']);
    expect(entryOf(result.entries, 'tx')?.shielded).toEqual(received);
    // The section still owed an entry stays on the backlog, so the next start writes it.
    expect(result.backlog).toEqual([backlogItem('tx', spent)]);
  });

  it('should keep a change on the backlog while its entry cannot be written, and drop it once a write succeeds', async () => {
    // Test setup: the storage is promise-based, so its failed writes are counted outside the Effect.
    const failedWrites: string[] = [];
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [['tx']],
      indexer: answersFrom(Duration.zero),
      settleFor: Duration.minutes(10),
      storageSeenByWallet: (storage) =>
        storageWith(storage, {
          gotFinalized: (entry) => {
            if (failedWrites.length < 2) {
              failedWrites.push(entry.hash);
              return Promise.reject(new Error('storage quota exceeded'));
            }
            return storage.gotFinalized(entry);
          },
        }),
    });

    expect(failedWrites).toEqual(['tx', 'tx']);
    // The first moment is the state before the batch, the last the one that drops `tx`; every one between carries it.
    expect(result.moments.length).toBeGreaterThan(2);
    expect(result.moments.slice(1, -1).every(({ backlog }) => backlog.includes('tx'))).toBe(true);
    expect(entryOf(result.entries, 'tx')?.lifecycle).toEqual(finalizedLifecycle);
    expect(result.backlog).toEqual([]);
  });

  it('should write an applied change the indexer can answer for, however many others in its batch it cannot answer for yet', async () => {
    const result = await runVariant({
      storage: emptyStorage(),
      batches: [nineHashes],
      indexer: answersOnly(['tx-9']),
      settleFor: Duration.minutes(2),
    });

    expect(entryOf(result.entries, 'tx-9')?.lifecycle).toEqual(finalizedLifecycle);
    expect(result.backlog.map(({ hash }) => hash)).toEqual(nineHashes.slice(0, 8));
  });

  it('should write a carried backlog item the indexer can answer for, however many others it cannot answer for yet', async () => {
    const result = await runVariant({
      storage: emptyStorage(),
      backlog: nineHashes.map((hash) => backlogItem(hash)),
      indexer: answersOnly(['tx-9']),
      settleFor: Duration.minutes(2),
    });

    expect(entryOf(result.entries, 'tx-9')?.lifecycle).toEqual(finalizedLifecycle);
    expect(result.backlog.map(({ hash }) => hash)).toEqual(nineHashes.slice(0, 8));
  });

  it("should stop a variant's lookups when its scope closes, and let a variant started from its state write the entry", async () => {
    const storage = emptyStorage();
    const result = await Effect.gen(function* () {
      const firstLookups = yield* Ref.make<readonly Lookup[]>([]);
      const firstScope = yield* Scope.make();
      const { variant: first, stateRef: firstState } = yield* makeVariant(
        firstScope,
        [['tx']],
        historyServiceOf(storage, answersFrom(Duration.days(1)), firstLookups),
      );
      yield* first.startSync(null).pipe(Stream.runDrain, Effect.provideService(Scope.Scope, firstScope));
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Scope.close(firstScope, Exit.void);
      const handedOver = backlogOf(yield* SubscriptionRef.get(firstState));
      const firstLookupsAtHandOver = (yield* Ref.get(firstLookups)).length;

      const secondLookups = yield* Ref.make<readonly Lookup[]>([]);
      const secondScope = yield* Scope.make();
      const { variant: second, stateRef: secondState } = yield* makeVariant(
        secondScope,
        [],
        historyServiceOf(storage, answersFrom(Duration.zero), secondLookups),
        changeOf,
        handedOver,
      );
      yield* second.startSync(null).pipe(Stream.runDrain, Effect.provideService(Scope.Scope, secondScope));
      yield* TestClock.adjust(Duration.hours(1));
      const observed = {
        handedOver,
        firstLookupsAtHandOver,
        firstLookupsAfter: (yield* Ref.get(firstLookups)).length,
        entry: yield* Effect.promise(() => storage.get('tx')),
        backlogAfter: backlogOf(yield* SubscriptionRef.get(secondState)),
      };
      yield* Scope.close(secondScope, Exit.void);
      return observed;
    }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

    expect(result.handedOver).toEqual([backlogItem('tx')]);
    expect(result.firstLookupsAtHandOver).toBe(1);
    // An hour on the shared clock would have brought the first variant's retry back about sixty times.
    expect(result.firstLookupsAfter).toBe(1);
    expect(result.entry?.lifecycle).toEqual(finalizedLifecycle);
    expect(result.backlogAfter).toEqual([]);
  });
});

describe('CoreWallet.dropFromHistoryBacklog', () => {
  const walletWithBacklog = (backlog: readonly HistoryBacklogItem[]): CoreWallet => ({
    ...CoreWallet.init(new ledger.ZswapLocalState(), ledger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 1)), networkId),
    historyBacklog: backlog,
  });

  it('should drop only the item whose protocol version matches, because the same change under another version is a different entry still owed', () => {
    const atVersion1 = backlogItem('tx');
    const atVersion2 = { ...backlogItem('tx'), protocolVersion: 2 };

    const dropped = CoreWallet.dropFromHistoryBacklog(walletWithBacklog([atVersion1, atVersion2]), atVersion2);

    expect(backlogOf(dropped)).toEqual([atVersion1]);
  });

  it('should drop only the item whose section matches, because another section of the same transaction is an entry still owed', () => {
    const received = backlogItem('tx', { receivedCoins: [coinOf(10n, 3n)], spentCoins: [] });
    const spent = backlogItem('tx', { receivedCoins: [], spentCoins: [coinOf(4n, 1n)] });

    const dropped = CoreWallet.dropFromHistoryBacklog(walletWithBacklog([received, spent]), spent);

    expect(backlogOf(dropped)).toEqual([received]);
  });

  it('should drop exactly one of two identical items, because each stands for an entry written once', () => {
    const item = backlogItem('tx');

    const dropped = CoreWallet.dropFromHistoryBacklog(walletWithBacklog([item, item]), item);

    expect(backlogOf(dropped)).toEqual([item]);
  });

  it('should return the wallet unchanged when the written item is not on its backlog, so a write never drops another change', () => {
    const wallet = walletWithBacklog([backlogItem('tx-owed')]);

    expect(CoreWallet.dropFromHistoryBacklog(wallet, backlogItem('tx-other'))).toBe(wallet);
  });
});
