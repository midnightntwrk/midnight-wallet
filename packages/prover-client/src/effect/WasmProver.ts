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
import NodeWorker from 'web-worker';
import { type Context, Effect, Layer, Schema, pipe } from 'effect';
import { type InvalidProtocolSchemeError, ClientError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import type * as ledger from '@midnightntwrk/ledger-v9';
import { type KeyMaterialProvider, type ProvingKeyMaterial } from '@midnightntwrk/zkir-v2';
import { DefaultKeyMaterialSource, makeKeyMaterialProvider, V8KeyMaterial, V9KeyMaterial } from './KeyMaterial.js';
import { ProverClient } from './ProverClient.js';
import {
  CheckOperationSchema,
  GetParamsOperationResultSchema,
  GetParamsRequestSchema,
  LookupKeyOperationResultSchema,
  LookupKeyRequestSchema,
  ProveOperationSchema,
  ResponseFromWorkerSchema,
  WorkerFailureSchema,
  WorkerReadySchema,
} from '../proof-worker-messages.js';

export {
  CheckOperationSchema,
  GetParamsOperationResultSchema,
  GetParamsRequestSchema,
  LookupKeyOperationResultSchema,
  LookupKeyRequestSchema,
  ProveOperationSchema,
  ResponseFromWorkerSchema,
} from '../proof-worker-messages.js';

/**
 * Creates a layer for a {@link ProverClient} that sends requests to a Wasm Prover.
 *
 * @param config The Key Material Provider to use when configuring the prover's elements of the layer.
 * @returns A `Layer` for {@link ProverClient} that sends requests to a configured Wasm Prover.
 */
export const layer: (config: ProverClient.WasmConfig) => Layer.Layer<ProverClient, InvalidProtocolSchemeError> = (
  config,
) => Layer.effect(ProverClient, Effect.succeed(new WasmProverImpl(config)));

export const create = (
  config: ProverClient.WasmConfig,
): Effect.Effect<ProverClient.Service, InvalidProtocolSchemeError> => {
  return Effect.succeed(new WasmProverImpl(config));
};

const MAX_TIME_TO_PROCESS = 10 * 60 * 1000;

const MessageDataSchema = Schema.Union(
  WorkerReadySchema,
  LookupKeyRequestSchema,
  GetParamsRequestSchema,
  ResponseFromWorkerSchema,
  WorkerFailureSchema,
);

/** The ZKIR version a circuit was compiled to, which decides the runtime that can read it. */
type ZkirVersion = Parameters<ProverClient.StartWorker>[0];

/** The header a serialized ZKIR v3 circuit begins with; a ZKIR v2 circuit's header names `ir-source[v2]` instead. */
const zkirV3Header = new TextEncoder().encode('midnight:ir-source[v3-generic]:');

/**
 * Reads which ZKIR version a circuit was compiled to from the header of its serialization. Anything that is not a ZKIR
 * v3 circuit, including no circuit at all, goes to the ZKIR v2 runtime, whose refusal names what it was given.
 */
const zkirVersionOf = (keyMaterial: ProvingKeyMaterial | undefined): ZkirVersion =>
  keyMaterial !== undefined &&
  keyMaterial.ir.length >= zkirV3Header.length &&
  zkirV3Header.every((byte, index) => keyMaterial.ir[index] === byte)
    ? 'v3'
    : 'v2';

type CallProverWorker = {
  startWorker: ProverClient.StartWorker;
  kmProvider: KeyMaterialProvider;
  zkir: ZkirVersion;
  /** When the operation times out, in milliseconds since the epoch. */
  deadline: number;
} & (ProveOperationSchema | CheckOperationSchema);

/** Settles as `promise` does, unless `deadline` passes first; then it is refused as an operation that timed out. */
const beforeDeadline = <A>(promise: Promise<A>, deadline: number, op: CallProverWorker['op']): Promise<A> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${op} action timed out`)), Math.max(0, deadline - Date.now()));
    void promise.finally(() => clearTimeout(timer)).then(resolve, reject);
  });

/** The worker script for each ZKIR version. */
const installedWorkers: Readonly<Record<ZkirVersion, string>> = {
  v2: 'proof-worker.js',
  v3: 'proof-worker-zkir-v3.js',
};

/**
 * Starts the worker scripts that lie next to this module, as in Node.
 *
 * @remarks
 *   `import.meta.url` is named through a variable so that bundlers leave these workers alone. They would otherwise build
 *   both for every app, whether or not it proves in process.
 */
const startInstalledWorker: ProverClient.StartWorker = (zkir) => {
  const currentFile = import.meta.url;
  return new NodeWorker(new URL(`../../dist/${installedWorkers[zkir]}`, currentFile), { type: 'module' });
};

/** The failure of a worker that never ran, which a browser reports without saying why. */
const workerDidNotStart = (options?: ErrorOptions): Error =>
  new Error(
    "The proof worker could not be started, because its script did not load. An app built with a bundler has to set `startWorker` to `startProofWorker` from '@midnightntwrk/wallet-sdk-prover-client/browser'.",
    options,
  );

const started = (startWorker: ProverClient.StartWorker, zkir: ZkirVersion): ProverClient.ProofWorker => {
  try {
    return startWorker(zkir);
  } catch (cause) {
    throw workerDidNotStart({ cause });
  }
};

const callProverWorker = <RResponse>({
  startWorker,
  kmProvider,
  zkir,
  deadline,
  op,
  args,
}: CallProverWorker): Promise<RResponse> => {
  return new Promise((resolve, reject) => {
    const worker = started(startWorker, zkir);
    const request =
      op === 'check'
        ? Schema.encodeSync(CheckOperationSchema)({ op, args: [args[0]] })
        : Schema.encodeSync(ProveOperationSchema)({ op, args: [args[0], args[1]] });

    // a message from the worker
    worker.addEventListener('message', ({ data }) => {
      const decoded = Schema.decodeUnknownSync(MessageDataSchema)(data);
      const { op } = decoded;
      if (op === 'ready') {
        worker.postMessage(request);
      } else if (op === 'lookupKey') {
        const { keyLocation } = decoded;
        kmProvider
          .lookupKey(keyLocation)
          .then((result) => {
            worker.postMessage(Schema.encodeSync(LookupKeyOperationResultSchema)({ op, keyLocation, result }));
          })
          .catch((e: Error) => {
            worker.terminate();
            reject(e);
          });
      } else if (op === 'getParams') {
        const { k } = decoded;
        kmProvider
          .getParams(k)
          .then((result) => {
            worker.postMessage(Schema.encodeSync(GetParamsOperationResultSchema)({ op, k, result }));
          })
          .catch((e: Error) => {
            worker.terminate();
            reject(e);
          });
      } else if (op === 'result') {
        const { value } = decoded;
        worker.terminate();
        resolve(value as RResponse);
      } else if (op === 'failure') {
        worker.terminate();
        reject(new Error(decoded.message));
      }
    });
    worker.addEventListener('error', ({ message }) => {
      worker.terminate();
      reject(message === undefined || message === '' ? workerDidNotStart() : new Error(message));
    });
    setTimeout(
      () => {
        worker.terminate();
        reject(new Error(`${op} action timed out`));
      },
      Math.max(0, deadline - Date.now()),
    );
  });
};

/** The turn that every prover on a page shares. */
const pageTurn = Effect.unsafeMakeSemaphore(1);

/**
 * Runs `operation` straight away in Node, and in a browser once the operations before it have settled.
 *
 * @remarks
 *   In a browser every worker draws on the memory of its page, and a shielded transfer typically needs four proofs.
 *   Started together, they take more than Chrome allows a tab, and the tab crashes.
 */
const inTurn = <A>(operation: () => Promise<A>): Promise<A> => {
  if (typeof Worker === 'undefined') return operation();
  const untilSettled = Effect.promise(async () => {
    const running = operation();
    await Promise.allSettled([running]);
    return { running };
  });
  return Effect.runPromise(pageTurn.withPermits(1)(untilSettled)).then(({ running }) => running);
};

/**
 * Looks up the circuit to learn its ZKIR version, then takes a turn to run `run`, which gets the key material already
 * read. The lookup comes before the turn so that a slow one does not hold up other operations, and `run`'s deadline
 * starts with its turn so that waiting does not count.
 */
const withCircuitRuntime = <A>(
  kmProvider: KeyMaterialProvider,
  keyLocation: string,
  op: CallProverWorker['op'],
  run: (kmProvider: KeyMaterialProvider, zkir: ZkirVersion, deadline: number) => Promise<A>,
): Promise<A> =>
  beforeDeadline(kmProvider.lookupKey(keyLocation), Date.now() + MAX_TIME_TO_PROCESS, op).then((keyMaterial) =>
    inTurn(() =>
      run(
        {
          // async, so that a provider that throws refuses the proof instead of holding its turn until the deadline
          lookupKey: async (location) => (location === keyLocation ? keyMaterial : kmProvider.lookupKey(location)),
          getParams: async (k) => kmProvider.getParams(k),
        },
        zkirVersionOf(keyMaterial),
        Date.now() + MAX_TIME_TO_PROCESS,
      ),
    ),
  );

class WasmProverImpl implements Context.Tag.Service<ProverClient> {
  constructor({ keyMaterialProvider, startWorker = startInstalledWorker }: ProverClient.WasmConfig) {
    this.keyMaterialProvider = keyMaterialProvider;
    this.startWorker = startWorker;
  }

  protected readonly keyMaterialProvider: KeyMaterialProvider;
  protected readonly startWorker: ProverClient.StartWorker;

  private wasmProverProvider = (keyMaterialProvider?: KeyMaterialProvider): ledger.ProvingProvider => ({
    check: async (serializedPreimage: Uint8Array, keyLocation: string): Promise<(bigint | undefined)[]> =>
      withCircuitRuntime(
        keyMaterialProvider ?? this.keyMaterialProvider,
        keyLocation,
        'check',
        (kmProvider, zkir, deadline) =>
          callProverWorker<Array<bigint | undefined>>({
            startWorker: this.startWorker,
            kmProvider,
            zkir,
            deadline,
            op: 'check',
            args: [serializedPreimage],
          }),
      ),
    prove: async (
      serializedPreimage: Uint8Array,
      keyLocation: string,
      overwriteBindingInput?: bigint,
    ): Promise<Uint8Array> =>
      withCircuitRuntime(
        keyMaterialProvider ?? this.keyMaterialProvider,
        keyLocation,
        'prove',
        (kmProvider, zkir, deadline) =>
          callProverWorker<Uint8Array>({
            startWorker: this.startWorker,
            kmProvider,
            zkir,
            deadline,
            op: 'prove',
            args: [serializedPreimage, overwriteBindingInput],
          }),
      ),
    lookupKey: (keyLocation: string): Promise<ProvingKeyMaterial | undefined> =>
      (keyMaterialProvider ?? this.keyMaterialProvider).lookupKey(keyLocation),
  });

  proveTransaction<S extends ledger.Signaturish, B extends ledger.Bindingish>(
    transaction: ledger.Transaction<S, ledger.PreProof, B>,
    costModel: ledger.CostModel,
    keyMaterialProvider?: KeyMaterialProvider,
  ): Effect.Effect<ledger.Transaction<S, ledger.Proof, B>, ClientError> {
    return pipe(
      Effect.succeed(this.wasmProverProvider(keyMaterialProvider)),
      Effect.flatMap((provider) =>
        Effect.tryPromise({
          try: () => transaction.prove(provider, costModel),
          catch: (error) =>
            error instanceof ClientError
              ? error
              : new ClientError({ message: 'Failed to prove transaction', cause: error }),
        }),
      ),
    );
  }

  asProvingProvider() {
    return this.wasmProverProvider();
  }

  /**
   * The same provider {@link asProvingProvider} returns.
   *
   * @remarks
   *   The in-process prover drives a zkir runtime over bytes and never looks at a ledger version, so the provider is the
   *   same under both names — but the key material it proves with is not interchangeable. Each ledger version's
   *   circuits were generated as their own generation, and a node rejects a proof made with another's, so a prover
   *   proves for the ledger version whose key material it was created with: {@link makeV9KeyMaterialProvider} for
   *   ledger-v9, {@link makeV8KeyMaterialProvider} for ledger-v8.
   */
  asV9ProvingProvider() {
    return this.wasmProverProvider();
  }

  asV8ProvingProvider() {
    return this.wasmProverProvider();
  }
}

export {
  DefaultKeyMaterialSource,
  KeyMaterialFetchError,
  KeyMaterialIntegrityError,
  KeyMaterialTransferError,
  UnknownPublicParametersError,
  type KeyMaterialError,
} from './KeyMaterial.js';

/** Where the bundled key material providers read from. */
export type KeyMaterialConfig = {
  /**
   * The host to read key material from, in place of {@link DefaultKeyMaterialSource}.
   *
   * @remarks
   *   For serving the files yourself — a mirror, or the page's own origin in a browser, since the default host sends no
   *   CORS headers. The files are laid out as the default host lays them out (`dust/10/spend.prover`,
   *   `bls_midnight_2p14`, …), and a path is kept: `https://example.com/keys` reads `https://example.com/keys/dust/…`.
   *   Whatever the host, every file is checked against the hash its ledger release declares.
   */
  readonly source?: URL | string;
};

/**
 * The key material ledger-v9's circuits were generated with: circuit generation 10.
 *
 * @remarks
 *   Every file is read from the host the ledger's own data provider reads (or from `config.source`) and checked against
 *   the SHA-256 the ledger release declares before it is handed back; a file that does not match is refused with
 *   {@link KeyMaterialIntegrityError}, since a proof made with it would be rejected by a node. Each circuit and each
 *   parameter size is read once per provider. Checking needs Web Crypto (`crypto.subtle`): Node 19 or later, or a
 *   browser page served from a secure context.
 * @example
 *   ```typescript
 *   const prover = yield* WasmProver.create({ keyMaterialProvider: WasmProver.makeV9KeyMaterialProvider() });
 *   const proven = yield* prover.proveTransaction(unprovenV9Transaction, ledger.CostModel.initialCostModel());
 *   ```;
 *
 * @param config Where to read from; the default host when left out.
 * @returns A provider for {@link create} whose prover proves ledger-v9 transactions.
 * @throws TypeError if `config.source` is not a URL.
 */
export const makeV9KeyMaterialProvider = (config?: KeyMaterialConfig): KeyMaterialProvider =>
  makeKeyMaterialProvider(V9KeyMaterial, { source: config?.source ?? DefaultKeyMaterialSource });

/**
 * The key material ledger-v8's circuits were generated with: circuit generation 9.
 *
 * @remarks
 *   The ledger-v8 twin of {@link makeV9KeyMaterialProvider}, read and checked the same way. A prover created with it
 *   proves ledger-v8 transactions, through `asV8ProvingProvider()`; ledger-v9's Dust spend circuit is a different
 *   generation, and a node rejects a Dust spend proved with the other version's key material.
 * @example
 *   ```typescript
 *   const prover = yield* WasmProver.create({ keyMaterialProvider: WasmProver.makeV8KeyMaterialProvider() });
 *   const proven = yield* Effect.promise(() =>
 *     unprovenV8Transaction.prove(prover.asV8ProvingProvider(), ledgerV8.CostModel.initialCostModel()),
 *   );
 *   ```;
 *
 * @param config Where to read from; the default host when left out.
 * @returns A provider for {@link create} whose prover proves ledger-v8 transactions.
 * @throws TypeError if `config.source` is not a URL.
 */
export const makeV8KeyMaterialProvider = (config?: KeyMaterialConfig): KeyMaterialProvider =>
  makeKeyMaterialProvider(V8KeyMaterial, { source: config?.source ?? DefaultKeyMaterialSource });

/**
 * The same provider as {@link makeV9KeyMaterialProvider}.
 *
 * @remarks
 *   Ledger-v9's, because ledger-v9 is what this prover's own surface — `proveTransaction`, `asProvingProvider` — is typed
 *   with. A prover that proves ledger-v8 transactions wants {@link makeV8KeyMaterialProvider} instead.
 * @example
 *   ```typescript
 *   const prover = yield* WasmProver.create({ keyMaterialProvider: WasmProver.makeDefaultKeyMaterialProvider() });
 *   ```;
 *
 * @param config Where to read from; the default host when left out.
 * @returns A provider for {@link create} whose prover proves ledger-v9 transactions.
 * @throws TypeError if `config.source` is not a URL.
 */
export const makeDefaultKeyMaterialProvider = (config?: KeyMaterialConfig): KeyMaterialProvider =>
  makeV9KeyMaterialProvider(config);
