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
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Ref, TestClock, TestContext } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  makeDefaultTransactionHistoryService,
  makeSimulatorTransactionHistoryService,
  ShieldedTransactionHistoryEntrySchema,
  type DefaultTransactionHistoryConfiguration,
  type ShieldedHistoryStorage,
} from '../TransactionHistory.js';
import {
  BlocklessFinalizedEntryError,
  TransactionHistoryError,
  TransactionLookupRefusedError,
} from '../WalletError.js';

const hash = 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204';

const emptyResponse: TransactionHistoryDetailQuery = { transactions: [] };

const populatedResponse: TransactionHistoryDetailQuery = {
  transactions: [
    {
      __typename: 'RegularTransaction',
      identifiers: ['identifier-1'],
      hash,
      fees: { paidFees: '0' },
      transactionResult: { status: 'SUCCESS' },
      block: { hash: 'block-hash', height: 42, timestamp: 1_700_000_000 },
    },
  ],
};

const config: DefaultTransactionHistoryConfiguration = {
  txHistoryStorage: new InMemoryTransactionHistoryStorage(ShieldedTransactionHistoryEntrySchema),
  indexerClientConnection: { indexerHttpUrl: 'http://localhost:9999/graphql' },
  // Keep the retry window short so the TestClock only has to advance a few seconds; the behaviour under test
  // (retry-then-succeed vs. exhaust-then-typed-fail) is independent of the production default (2 minutes).
  transactionDetailsRetryWindow: Duration.seconds(5),
};

/**
 * Fork the effect, fast-forward the TestClock past the whole retry window, then await the result. Retries in
 * `getTransactionDetails` sleep on the (test) clock, so advancing it releases each attempt without real waiting.
 */
const runToExit = <A, E>(
  effect: Effect.Effect<A, E>,
  adjustBy: Duration.DurationInput = Duration.seconds(60),
): Promise<Exit.Exit<A, E>> =>
  Effect.gen(function* () {
    const fiber = yield* Effect.fork(effect);
    yield* TestClock.adjust(adjustBy);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

describe('makeDefaultTransactionHistoryService.getTransactionDetails', () => {
  it('retries an empty indexer response and eventually returns the populated details', async () => {
    const service = makeDefaultTransactionHistoryService(config, () => undefined);

    const program = Effect.gen(function* () {
      // First call: the indexer has delivered the WS event but not yet ingested the tx over HTTP.
      // Second call: the tx is now indexed.
      const callCount = yield* Ref.make(0);
      const fakeQuery = () =>
        Ref.getAndUpdate(callCount, (n) => n + 1).pipe(
          Effect.map((n) => (n === 0 ? emptyResponse : populatedResponse)),
        );

      return yield* service
        .getTransactionDetails(hash)
        .pipe(Effect.provideService(TransactionHistoryDetail.tag, fakeQuery));
    });

    const exit = await runToExit(program);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.hash).toBe(hash);
      expect(exit.value.status).toBe('SUCCESS');
      expect(exit.value.identifiers).toEqual(['identifier-1']);
      expect(exit.value.block).toEqual({ hash: 'block-hash', height: 42, timestamp: 1_700_000_000 });
    }
  });

  it('fails fast on a client error (4xx or GraphQL), as a refused lookup, instead of retrying through the window', async () => {
    const service = makeDefaultTransactionHistoryService(config, () => undefined);
    // A permanent failure (bad URL, 4xx, schema mismatch): waiting cannot turn it into a success, so the
    // retry-for-indexer-lag schedule must not engage for it.
    const clientError = new ClientError({ message: 'HTTP 400: Bad Request' });

    const program = Effect.gen(function* () {
      const callCount = yield* Ref.make(0);
      const fakeQuery = () => Ref.update(callCount, (n) => n + 1).pipe(Effect.andThen(Effect.fail(clientError)));
      const exit = yield* service
        .getTransactionDetails(hash)
        .pipe(Effect.provideService(TransactionHistoryDetail.tag, fakeQuery), Effect.exit);
      const calls = yield* Ref.get(callCount);
      return { exit, calls };
    });

    const result = await runToExit(program);

    expect(Exit.isSuccess(result)).toBe(true);
    if (Exit.isSuccess(result)) {
      const { exit, calls } = result.value;
      // Exactly one query: a failure that can never succeed must not burn the retry window
      // (holding a fan-out slot for its full duration) before surfacing.
      expect(calls).toBe(1);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.failureOption(exit.cause);
        expect(Option.isSome(failure)).toBe(true);
        if (Option.isSome(failure)) {
          // Its own tag, so a caller's retry policy cannot mistake it for a failure that clears by waiting.
          expect(failure.value).toBeInstanceOf(TransactionLookupRefusedError);
          // The very error the query failed with, so whoever reads the log sees what the indexer said.
          expect(failure.value instanceof TransactionLookupRefusedError ? failure.value.cause : undefined).toBe(
            clientError,
          );
        }
      }
    }
  });

  it('retries a server error (indexer down, unreachable or 5xx) within the window, since it can clear by waiting', async () => {
    const service = makeDefaultTransactionHistoryService(config, () => undefined);
    // A transient failure: the indexer is briefly down. Waiting can turn it into a success, so the retry schedule
    // must engage for it exactly as it does for a transaction the indexer has not yet ingested.
    const serverError = new ServerError({ message: 'HTTP 503: Service Unavailable' });

    const program = Effect.gen(function* () {
      const callCount = yield* Ref.make(0);
      const fakeQuery = () =>
        Ref.getAndUpdate(callCount, (n) => n + 1).pipe(
          Effect.flatMap((n) => (n < 2 ? Effect.fail(serverError) : Effect.succeed(populatedResponse))),
        );
      const exit = yield* service
        .getTransactionDetails(hash)
        .pipe(Effect.provideService(TransactionHistoryDetail.tag, fakeQuery), Effect.exit);
      const calls = yield* Ref.get(callCount);
      return { exit, calls };
    });

    const result = await runToExit(program);

    expect(Exit.isSuccess(result)).toBe(true);
    if (Exit.isSuccess(result)) {
      const { exit, calls } = result.value;
      // Two failed queries while the indexer is down, then the one that succeeds once it is back.
      expect(calls).toBe(3);
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.hash).toBe(hash);
        expect(exit.value.block).toEqual({ hash: 'block-hash', height: 42, timestamp: 1_700_000_000 });
      }
    }
  });

  it('keeps probing at most ~10s apart late in the window, so a late indexer recovery is seen promptly', async () => {
    // With uncapped exponential doubling the probes land at ~1, 3, 7, 15, 31, 63, 127s: an indexer recovering at
    // t=70s would not be queried again until ~127s (>=101s with jitter) — a minute-long dead gap, overshooting the
    // window. With the delay capped at 10s, the probe after the last pre-recovery one arrives within one capped,
    // jittered delay: no later than 70s + 10s * 1.2.
    const recoveryMillis = 70_000;
    const service = makeDefaultTransactionHistoryService(
      { ...config, transactionDetailsRetryWindow: Duration.minutes(2) },
      () => undefined,
    );

    const program = Effect.gen(function* () {
      const fakeQuery = () =>
        Effect.map(Clock.currentTimeMillis, (now) => (now >= recoveryMillis ? populatedResponse : emptyResponse));
      yield* service.getTransactionDetails(hash).pipe(Effect.provideService(TransactionHistoryDetail.tag, fakeQuery));
      return yield* Clock.currentTimeMillis;
    });

    const exit = await runToExit(program, Duration.minutes(5));

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toBeGreaterThanOrEqual(recoveryMillis);
      expect(exit.value).toBeLessThanOrEqual(recoveryMillis + 12_000);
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

  it('fails with a TransactionHistoryError when a server error outlasts the window, so the caller tries again later', async () => {
    const service = makeDefaultTransactionHistoryService(config, () => undefined);
    const serverError = new ServerError({ message: 'HTTP 503: Service Unavailable' });

    const program = service
      .getTransactionDetails(hash)
      // The indexer stays down for longer than the retry window.
      .pipe(Effect.provideService(TransactionHistoryDetail.tag, () => Effect.fail(serverError)));

    const exit = await runToExit(program);

    const failure = failureOf(exit);
    expect(failure).toBeInstanceOf(TransactionHistoryError);
    expect(failure).toMatchObject({ cause: serverError });
  });

  it('should refuse the lookup when the indexer URL is invalid, because waiting cannot fix it', async () => {
    const service = makeDefaultTransactionHistoryService(
      { ...config, indexerClientConnection: { indexerHttpUrl: 'ftp://x' } },
      () => undefined,
    );

    const program = Effect.gen(function* () {
      const callCount = yield* Ref.make(0);
      const fakeQuery = () => Ref.update(callCount, (n) => n + 1).pipe(Effect.as(populatedResponse));
      const exit = yield* service
        .getTransactionDetails(hash)
        .pipe(Effect.provideService(TransactionHistoryDetail.tag, fakeQuery), Effect.exit);
      const calls = yield* Ref.get(callCount);
      return { exit, calls };
    });

    const result = await runToExit(program);

    expect(Exit.isSuccess(result)).toBe(true);
    if (Exit.isSuccess(result)) {
      const { exit, calls } = result.value;
      // No query can be sent to a URL the client cannot use.
      expect(calls).toBe(0);
      const failure = failureOf(exit);
      // Its own tag, so no caller tries again a lookup that can never succeed.
      expect(failure).toBeInstanceOf(TransactionLookupRefusedError);
      expect(failure).toMatchObject({ cause: { _tag: 'InvalidProtocolSchemeError' } });
    }
  });

  it('should keep looking a transaction up for the default two minutes while the indexer has not ingested it, and then fail so the caller tries again later', async () => {
    const service = makeDefaultTransactionHistoryService(
      { txHistoryStorage: config.txHistoryStorage, indexerClientConnection: config.indexerClientConnection },
      () => undefined,
    );

    const polled = await Effect.gen(function* () {
      const fiber = yield* (
        service
          .getTransactionDetails(hash)
          // The indexer never ingests the transaction.
          .pipe(
            Effect.provideService(TransactionHistoryDetail.tag, () => Effect.succeed(emptyResponse)),
            Effect.fork,
          )
      );
      yield* TestClock.adjust(Duration.seconds(110));
      const at110s = yield* Fiber.poll(fiber);
      // The last probe of a two-minute window lands at most one capped, jittered delay (10 s * 1.2) after it closes.
      yield* TestClock.adjust(Duration.seconds(25));
      const at135s = yield* Fiber.poll(fiber);
      yield* Fiber.interrupt(fiber);
      return { at110s, at135s };
    }).pipe(Effect.provide(TestContext.TestContext), Effect.runPromise);

    expect(Option.isNone(polled.at110s)).toBe(true);
    expect(Option.isSome(polled.at135s)).toBe(true);
    if (Option.isSome(polled.at135s)) {
      expect(failureOf(polled.at135s.value)).toBeInstanceOf(TransactionHistoryError);
    }
  });
});

/**
 * Read-only storage stub. The simulator service reads through `get` only, so the writer side is never reached; a
 * rejected promise there turns an unexpected write into a visible test failure.
 */
const storageReturning = (
  entry: TransactionHistoryStorage.TransactionHistoryEntryWithHash | undefined,
): ShieldedHistoryStorage => ({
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
): Promise<
  Exit.Exit<
    { readonly hash: string },
    TransactionHistoryError | TransactionLookupRefusedError | BlocklessFinalizedEntryError
  >
> =>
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

describe('makeSimulatorTransactionHistoryService.getTransactionDetails', () => {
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
    expect(failureOf(await simulatorDetails(undefined))).toBeInstanceOf(TransactionLookupRefusedError);
    expect(failureOf(await simulatorDetails(blocklessFinalizedEntry))).toBeInstanceOf(BlocklessFinalizedEntryError);
    expect(failureOf(await simulatorDetails(blocklessFinalizedEntry))).toMatchObject({ hash });
  });

  it('refuses the lookup of a transaction missing from storage, since storage is the only source and waiting cannot add it', async () => {
    const missing = failureOf(await simulatorDetails(undefined));

    expect(missing).toBeInstanceOf(TransactionLookupRefusedError);
  });

  it('returns the details when the finalized entry does record a block', async () => {
    const exit = await simulatorDetails(blockFinalizedEntry);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.hash).toBe(hash);
    }
  });
});
