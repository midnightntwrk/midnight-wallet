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
import { type Error, FileSystem } from '@effect/platform';
import * as ledger from '@midnightntwrk/ledger-v10';
import { SerializedTransaction } from '@midnightntwrk/wallet-sdk-abstractions';
import { HttpProverClient, ProverClient } from '@midnightntwrk/wallet-sdk-prover-client/effect';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { TestContainers } from '@midnightntwrk/wallet-sdk-utilities/testing';
import { Duration, Effect, Encoding, DateTime, ParseResult, pipe, Random, Schema, Stream, Option } from 'effect';
import { type Scope } from 'effect/Scope';
import { type StartedNetwork, type StartedTestContainer, Wait } from 'testcontainers';
import { normalizeTxs } from './normalize-txs.js';
import * as tar from 'tar-stream';
import * as path from 'node:path';

export type Paths = {
  readonly outputPath: string;
  readonly fileName: string;
  readonly fullPath: string;
};
const Paths = {
  make: (outputPath: string, fileName: string): Paths => {
    return {
      outputPath,
      fileName,
      fullPath: path.resolve(outputPath, fileName),
    };
  },
};
export const defaultPaths = pipe(
  path.dirname(new URL(import.meta.url).pathname),
  (currentDir) => path.resolve(currentDir, '..', '..', 'temp-resources'),
  (outputPath) => Paths.make(outputPath, 'test-txs.json'),
);

export type FinalizedTransaction = ledger.Transaction<ledger.SignatureEnabled, ledger.Proof, ledger.Binding>;

const TxSchema = Schema.declare(
  (input: unknown): input is FinalizedTransaction => input instanceof ledger.Transaction,
).annotations({
  identifier: 'ledger.Transaction',
});
const Uint8ArraySchema = Schema.declare(
  (input: unknown): input is Uint8Array => input instanceof Uint8Array,
).annotations({
  identifier: 'Uint8Array',
});

const TxFromUint8Array: Schema.Schema<FinalizedTransaction, Uint8Array> = Schema.asSchema(
  Schema.transformOrFail(Uint8ArraySchema, TxSchema, {
    encode: (tx) => Effect.sync(() => tx.serialize()),
    decode: (bytes) =>
      Effect.try({
        try: () => ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes),

        catch: (err) => new ParseResult.Unexpected(err, 'Could not deserialize transaction'),
      }),
  }),
);

const HexedTx: Schema.Schema<FinalizedTransaction, string> = pipe(
  Schema.Uint8ArrayFromHex,
  Schema.compose(TxFromUint8Array),
);
type TxSchema = Schema.Schema.Type<typeof HexedTx>;

const TestTransactionsSchema = Schema.Struct({
  initial_tx: HexedTx,
  unbalanced_tx: HexedTx,
  batches: Schema.Array(HexedTx),
});
export type TestTransactions = Schema.Schema.Type<typeof TestTransactionsSchema>;

export const load: (
  file: string,
) => Effect.Effect<TestTransactions, ParseResult.ParseError | Error.PlatformError, FileSystem.FileSystem> = (file) =>
  pipe(
    FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.readFileString(file))),
    Effect.map((str) => JSON.parse(str) as unknown),
    Effect.andThen(Schema.decodeUnknown(TestTransactionsSchema, { errors: 'all' })),
    Effect.cached,
    Effect.flatten,
  );

export const streamAllValid = (txs: TestTransactions): Stream.Stream<FinalizedTransaction> => {
  const initial = Stream.succeed(txs.initial_tx);
  const batches = Stream.fromIterable(txs.batches);

  return Stream.concat(initial, batches);
};

export const getTTL = (txs: TestTransactions): Effect.Effect<Option.Option<DateTime.Utc>, never, never> => {
  return streamAllValid(txs).pipe(
    Stream.mapConcat((tx) => tx.intents ?? []),
    Stream.map(([_, intent]) => intent.ttl),
    Stream.mapConcat((ttl) => pipe(ttl, DateTime.make, Option.toArray)),
    Stream.runFold(Option.none<DateTime.Utc>(), (acc, ttl) =>
      Option.match(acc, {
        onNone: () => Option.some(ttl),
        onSome: (accValue) => Option.some(DateTime.min(accValue, ttl)),
      }),
    ),
  );
};

export const genUnbalancedTx = (): Effect.Effect<
  SerializedTransaction.SerializedTransaction,
  ClientError | ServerError,
  ProverClient.ProverClient
> =>
  Effect.Do.pipe(
    Effect.bind('value', () => Random.nextIntBetween(1, 100_000_000).pipe(Effect.map((nr) => BigInt(nr)))),
    Effect.bind('shieldedTokenType', () => Effect.succeed(ledger.shieldedToken())),
    Effect.let('unprovenTx', ({ value, shieldedTokenType }) => {
      const recipient = ledger.ZswapSecretKeys.fromSeed(new Uint8Array(32).fill(0));
      const coin = ledger.createShieldedCoinInfo(shieldedTokenType.raw, value);
      const unprovenOutput = ledger.ZswapOutput.new(coin, 0, recipient.coinPublicKey, recipient.encryptionPublicKey);
      const unprovenOffer = ledger.ZswapOffer.fromOutput(unprovenOutput, shieldedTokenType.raw, value);
      return ledger.Transaction.fromParts('undeployed', unprovenOffer);
    }),
    Effect.flatMap(({ unprovenTx }) =>
      Effect.gen(function* () {
        const proverClient = yield* ProverClient.ProverClient;
        // Framed with ledger-v10, which built the transaction: the proof server the test containers start proves
        // nothing else.
        const provenTx = yield* Effect.tryPromise({
          try: () => unprovenTx.prove(proverClient.asV10ProvingProvider(), ledger.CostModel.initialCostModel()),
          catch: (error) =>
            error instanceof ClientError || error instanceof ServerError
              ? error
              : new ClientError({ message: 'Failed to prove transaction', cause: error }),
        });

        return SerializedTransaction.from(provenTx.bind());
      }),
    ),
  );

const normalizeAndSaveUnbalancedTx = (txsPath: string, tx: Uint8Array) => {
  /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any */
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const outputFileData: any = yield* fs.readFileString(txsPath, 'utf8').pipe(Effect.map((str) => normalizeTxs(str)));

    const augmentedOutput = {
      ...outputFileData,
      unbalanced_tx: Encoding.encodeHex(tx),
    };
    yield* fs.writeFileString(txsPath, JSON.stringify(augmentedOutput));
  });
  /* eslint-enable */
};

const generateUnbalancedTransaction = (proofServerUrl: string) => {
  // Originally written with `Effect.gen`, but rewritten to Do notation to debug some typing issue
  // It seems to be a somewhat regular issue
  return Effect.Do.pipe(
    Effect.bind('tx', () => genUnbalancedTx()),
    Effect.map(({ tx }) => tx),
    Effect.provide(
      HttpProverClient.layer({
        url: new URL(proofServerUrl),
      }),
    ),
  );
};

type TestTransactionsEnvironment = {
  nodeContainer: StartedTestContainer;
  hostProofServerContainer: StartedTestContainer;
  networkProofServerContainer: StartedTestContainer;
  network: StartedNetwork;
};

export const generateTestTransactions = (
  environment: TestTransactionsEnvironment,
  paths: Paths,
): Effect.Effect<void, Error | Error.PlatformError, FileSystem.FileSystem | Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const [startedContainer, unbalancedTx] = yield* Effect.all(
      [
        TestContainers.runTxGenerator(
          {
            nodeUrl: `ws://${environment.nodeContainer.getHostname()}:9944`,
            proofServerUrl: `http://${environment.networkProofServerContainer.getHostname()}:6300`,
            destPath: paths.outputPath,
            fileName: paths.fileName,
            txsPerBatch: 1,
            batches: 1,
          },
          (c) => c.withNetwork(environment.network).withWaitStrategy(Wait.forLogMessage('generated transactions')),
        ),
        generateUnbalancedTransaction(`http://localhost:${environment.hostProofServerContainer.getMappedPort(6300)}`),
      ],
      { concurrency: 'unbounded' },
    );

    yield* Effect.sleep(Duration.seconds(1));

    const stoppedContainer = yield* Effect.promise(() => startedContainer.stop({ remove: false }));

    yield* Effect.log('copying archive from container');

    yield* Effect.promise(() => stoppedContainer.copyArchiveFromContainer(`/tmp/${paths.fileName}`)).pipe(
      Effect.flatMap((stream) =>
        pipe(
          stream,
          (s) => s.pipe(tar.extract()),
          (s) => Stream.fromAsyncIterable(s, (error) => error as Error),
          Stream.tapBoth({
            onSuccess: (entry) => Effect.log('entry after extract', entry),
            onFailure: (error) => Effect.log(error),
          }),
          Stream.tapBoth({
            onSuccess: (entry) => Effect.log('entry', entry),
            onFailure: (error) => Effect.log(error),
          }),
          Stream.mapEffect((entry) =>
            Stream.fromAsyncIterable(entry, (error) => error as Error).pipe(
              Stream.mapEffect(Schema.decodeUnknown(Uint8ArraySchema)),
              Stream.tapBoth({
                onSuccess: (chunk) => Effect.log('chunk', chunk),
                onFailure: (error) => Effect.log(error),
              }),
              Stream.run(fs.sink(paths.fullPath)),
            ),
          ),
          Stream.runDrain,
          Effect.andThen(Effect.log('done')),
        ),
      ),
    );

    yield* normalizeAndSaveUnbalancedTx(paths.fullPath, unbalancedTx);
  });
