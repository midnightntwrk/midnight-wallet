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
import {
  InMemoryTransactionHistoryStorage,
  type TransactionHistoryStorage,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { TransactionHistoryDetail, type TransactionHistoryDetailQuery } from '@midnightntwrk/wallet-sdk-indexer-client';
import * as ledger from '@midnightntwrk/ledger-v8';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { Cause, Duration, Effect, Exit, Fiber, Option, Ref, TestClock, TestContext } from 'effect';
import { afterEach, vi } from 'vitest';
import { isRefusal } from '../HistoryDrain.js';
import { describe, expect, it } from 'vitest';
import {
  makeDefaultTransactionHistoryService,
  makeSimulatorTransactionHistoryService,
  DustTransactionHistoryEntrySchema,
  type DefaultTransactionHistoryConfiguration,
  type DustHistoryStorage,
} from '../TransactionHistory.js';
import { BlocklessFinalizedEntryError, TransactionHistoryError } from '../WalletError.js';

const hash = 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204';

const emptyResponse: TransactionHistoryDetailQuery = { transactions: [] };

const populatedResponse: TransactionHistoryDetailQuery = {
  transactions: [
    {
      __typename: 'RegularTransaction',
      identifiers: ['identifier-1'],
      hash,
      fees: { paidFees: '1234' },
      transactionResult: { status: 'SUCCESS' },
      block: { hash: 'block-hash', height: 42, timestamp: 1_700_000_000 },
    },
  ],
};

const config: DefaultTransactionHistoryConfiguration = {
  txHistoryStorage: new InMemoryTransactionHistoryStorage(DustTransactionHistoryEntrySchema),
  indexerClientConnection: { indexerHttpUrl: 'http://localhost:9999/graphql' },
};

/**
 * Fork the effect, fast-forward the TestClock three minutes, then take its result: anything the lookup scheduled on the
 * clock, such as a retry, has had its chance to run, a two-minute retry window included. A lookup still running by then
 * is a defect, so a test sees it fail instead of waiting on it.
 */
const runToExit = <A, E>(
  effect: Effect.Effect<A, E>,
  adjustBy: Duration.DurationInput = Duration.minutes(3),
): Promise<Exit.Exit<A, E>> =>
  Effect.gen(function* () {
    const fiber = yield* Effect.fork(effect);
    yield* TestClock.adjust(adjustBy);
    const result = yield* Fiber.poll(fiber);
    yield* Fiber.interrupt(fiber);
    return Option.getOrElse(result, () => Exit.die(`still running ${Duration.format(adjustBy)} later`));
  }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

describe('makeDefaultTransactionHistoryService.getTransactionDetails', () => {
  it('should return the details of a transaction the indexer has indexed', async () => {
    const service = makeDefaultTransactionHistoryService(config, () => undefined);

    const exit = await runToExit(
      service
        .getTransactionDetails(hash)
        .pipe(Effect.provideService(TransactionHistoryDetail.tag, () => Effect.succeed(populatedResponse))),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.hash).toBe(hash);
      expect(exit.value.status).toBe('SUCCESS');
      expect(exit.value.identifiers).toEqual(['identifier-1']);
      expect(exit.value.fees).toBe(1234n);
      expect(exit.value.block).toEqual({ hash: 'block-hash', height: 42, timestamp: 1_700_000_000 });
    }
  });

  it('should ask the indexer once per call, and fail as temporary while it has not indexed the transaction, because the wallet retries owed entries itself', async () => {
    const service = makeDefaultTransactionHistoryService(config, () => undefined);

    const result = await runToExit(
      Effect.gen(function* () {
        const queries = yield* Ref.make(0);
        const emptyEachTime = () => Ref.update(queries, (n) => n + 1).pipe(Effect.as(emptyResponse));
        const exit = yield* service
          .getTransactionDetails(hash)
          .pipe(Effect.provideService(TransactionHistoryDetail.tag, emptyEachTime), Effect.exit);
        return { exit, queries: yield* Ref.get(queries) };
      }),
    );

    expect(Exit.isSuccess(result)).toBe(true);
    if (Exit.isSuccess(result)) {
      const failure = failureOf(result.value.exit);
      expect(result.value.queries).toBe(1);
      expect(failure).toBeInstanceOf(TransactionHistoryError);
      expect(failure !== undefined && isRefusal(failure)).toBe(false);
    }
  });

  it('fails with a typed TransactionHistoryError (not a defect) when the indexer never ingests the tx', async () => {
    const service = makeDefaultTransactionHistoryService(config, () => undefined);

    const program = service
      .getTransactionDetails(hash)
      // Indexer never catches up within the retry window.
      .pipe(Effect.provideService(TransactionHistoryDetail.tag, () => Effect.succeed(emptyResponse)));

    const exit = await runToExit(program);

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      // The failure must arrive as a typed Cause.Fail, not a Cause.Die defect.
      expect(Option.isNone(Cause.dieOption(exit.cause))).toBe(true);
      const failure = Cause.failureOption(exit.cause);
      expect(Option.isSome(failure)).toBe(true);
      if (Option.isSome(failure)) {
        expect(failure.value).toBeInstanceOf(TransactionHistoryError);
      }
    }
  });
});

/**
 * Read-only storage stub. The simulator service reads through `get` only, so the writer side is never reached; a
 * rejected promise there turns an unexpected write into a visible test failure.
 */
const storageReturning = (
  entry: TransactionHistoryStorage.TransactionHistoryEntryWithHash | undefined,
): DustHistoryStorage => ({
  get: () => Promise.resolve(entry),
  getAll: () => Promise.resolve(entry === undefined ? [] : [entry]),
  serialize: () => Promise.resolve('[]'),
  gotPending: () => Promise.reject(new Error('the simulator read path must not write')),
  gotFinalized: () => Promise.reject(new Error('the simulator read path must not write')),
  gotRejected: () => Promise.reject(new Error('the simulator read path must not write')),
});

const blocklessFinalizedEntry: TransactionHistoryStorage.TransactionHistoryEntryWithHash = {
  hash,
  identifiers: ['identifier-1'],
  status: 'SUCCESS',
  lifecycle: { status: 'finalized' },
};

const blockFinalizedEntry: TransactionHistoryStorage.TransactionHistoryEntryWithHash = {
  ...blocklessFinalizedEntry,
  lifecycle: {
    status: 'finalized',
    finalizedBlock: { hash: 'block-hash', height: 42, timestamp: new Date(1_700_000_000) },
  },
};

const simulatorDetails = (
  entry: TransactionHistoryStorage.TransactionHistoryEntryWithHash | undefined,
): Promise<Exit.Exit<{ readonly hash: string }, TransactionHistoryError | BlocklessFinalizedEntryError>> =>
  Effect.runPromiseExit(
    makeSimulatorTransactionHistoryService(
      { ...config, txHistoryStorage: storageReturning(entry) },
      () => undefined,
    ).getTransactionDetails(hash),
  );

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.failureOption(exit.cause)) : undefined;

const failureMessageOf = <A>(exit: Exit.Exit<A, { readonly message: string }>): string | undefined =>
  failureOf(exit)?.message;

describe('makeDefaultTransactionHistoryService.getTransactionDetails against the indexer over HTTP', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Answers every request with `status`, counting the requests. */
  const indexerAnswering = (status: number, statusText: string) => {
    const fetchStub = vi.fn(() => Promise.resolve(new Response(null, { status, statusText })));
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  };

  const lookUpOverHttp = () =>
    Effect.runPromiseExit(makeDefaultTransactionHistoryService(config, () => undefined).getTransactionDetails(hash));

  it.each([
    { status: 503, statusText: 'Service Unavailable', requests: 4 },
    { status: 429, statusText: 'Too Many Requests', requests: 1 },
  ])(
    'should fail a $status as temporary after $requests request(s), because the indexer may answer later',
    async ({ status, statusText, requests }) => {
      const fetchStub = indexerAnswering(status, statusText);

      const failure = failureOf(await lookUpOverHttp());

      expect(fetchStub).toHaveBeenCalledTimes(requests);
      expect(failure).toBeInstanceOf(TransactionHistoryError);
      expect(failure?.cause).toBeInstanceOf(ServerError);
      expect(failure !== undefined && isRefusal(failure)).toBe(false);
    },
  );

  it.each([
    { status: 400, statusText: 'Bad Request' },
    { status: 404, statusText: 'Not Found' },
  ])(
    'should fail a $status as refused after one request, because sending it again cannot succeed',
    async ({ status, statusText }) => {
      const fetchStub = indexerAnswering(status, statusText);

      const failure = failureOf(await lookUpOverHttp());

      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(failure).toBeInstanceOf(TransactionHistoryError);
      expect(failure?.cause).toBeInstanceOf(ClientError);
      expect(failure !== undefined && isRefusal(failure)).toBe(true);
    },
  );
});

describe('makeSimulatorTransactionHistoryService.getTransactionDetails', () => {
  it('should count a blockless finalized entry as refused and a missing one as temporary, because only the second can appear later', async () => {
    const missing = failureOf(await simulatorDetails(undefined));
    const blockless = failureOf(await simulatorDetails(blocklessFinalizedEntry));

    expect(missing !== undefined && isRefusal(missing)).toBe(false);
    expect(blockless !== undefined && isRefusal(blockless)).toBe(true);
  });

  it('reports a blockless finalized entry differently from a missing one', async () => {
    const missing = failureMessageOf(await simulatorDetails(undefined));
    const blockless = failureMessageOf(await simulatorDetails(blocklessFinalizedEntry));

    // Two different facts: storage has never heard of the tx, versus storage knows it was finalized but the block it
    // landed in was not recorded. Collapsing them into one message sends a caller looking for the wrong problem.
    expect(missing).toBe(`No transaction found in storage for hash: ${hash}`);
    expect(blockless).toBe(
      `Transaction ${hash} is finalized but its history entry records no block (restored from a pre-lifecycle history)`,
    );
    expect(blockless).not.toBe(missing);

    // And two different tags, so a caller that can fetch the block by hash matches on the tag rather than the text.
    expect(failureOf(await simulatorDetails(undefined))).toBeInstanceOf(TransactionHistoryError);
    expect(failureOf(await simulatorDetails(blocklessFinalizedEntry))).toBeInstanceOf(BlocklessFinalizedEntryError);
    expect(failureOf(await simulatorDetails(blocklessFinalizedEntry))).toMatchObject({ hash });
  });

  it('returns the details when the finalized entry does record a block', async () => {
    const exit = await simulatorDetails(blockFinalizedEntry);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.hash).toBe(hash);
    }
  });
});

describe('writing a section through write rather than the deprecated put', () => {
  const owner = ledger.DustSecretKey.fromSeed(Buffer.alloc(32, 1)).publicKey;
  const utxo = (nonce: bigint, initialValue: bigint, mtIndex: bigint): ledger.QualifiedDustOutput => ({
    initialValue,
    owner,
    nonce,
    seq: 2,
    ctime: new Date('2026-03-01T12:00:00.000Z'),
    backingNight: 'ab'.repeat(32),
    mtIndex,
  });
  const asStored = ({ initialValue, nonce, seq, backingNight, mtIndex }: ledger.QualifiedDustOutput) => ({
    initialValue,
    nonce,
    seq,
    backingNight,
    mtIndex,
  });
  const received = utxo(11n, 100n, 3n);
  const spent = utxo(12n, 40n, 1n);
  const metadata = {
    hash,
    block: { hash: 'block-hash', height: 42, timestamp: 1_700_000_000 },
    status: 'SUCCESS' as const,
    identifiers: ['identifier-1'],
    fees: 1234n,
  };

  const recordedBy = async (
    makeService: typeof makeDefaultTransactionHistoryService,
    record: (service: ReturnType<typeof makeDefaultTransactionHistoryService>) => Effect.Effect<void, unknown>,
  ) => {
    const txHistoryStorage = new InMemoryTransactionHistoryStorage(DustTransactionHistoryEntrySchema);
    await Effect.runPromise(record(makeService({ ...config, txHistoryStorage }, () => undefined)));
    return txHistoryStorage.getAll();
  };

  /** The entry the storage holds once the section is recorded; the simulator also stamps the block's time. */
  const recorded = (extra: Readonly<Record<string, unknown>>) => ({
    hash,
    protocolVersion: 8,
    status: 'SUCCESS',
    identifiers: ['identifier-1'],
    fees: 1234n,
    dust: { receivedUtxos: [asStored(received)], spentUtxos: [asStored(spent)] },
    ...extra,
    lifecycle: {
      status: 'finalized',
      finalizedBlock: { hash: 'block-hash', height: 42, timestamp: new Date(1_700_000_000) },
    },
  });

  it.each([
    { name: 'default', makeService: makeDefaultTransactionHistoryService, extra: {} },
    {
      name: 'simulator',
      makeService: makeSimulatorTransactionHistoryService,
      extra: { timestamp: new Date(1_700_000_000) },
    },
  ])(
    'should record through write exactly what put records for the same section, with the $name service',
    async ({ makeService, extra }) => {
      const throughPut = await recordedBy(makeService, (service) =>
        // ledger-v8 makes no DustStateChanges outside the ledger; a plain object holds every field it declares.
        service.put({ source: hash, receivedUtxos: [received], spentUtxos: [spent] }, metadata, 8),
      );
      const throughWrite = await recordedBy(makeService, (service) =>
        service.write === undefined
          ? Effect.void
          : service.write(
              {
                hash,
                protocolVersion: 8,
                dust: { receivedUtxos: [asStored(received)], spentUtxos: [asStored(spent)] },
              },
              metadata,
            ),
      );

      expect(throughPut).toEqual([recorded(extra)]);
      expect(throughWrite).toEqual(throughPut);
    },
  );
});
