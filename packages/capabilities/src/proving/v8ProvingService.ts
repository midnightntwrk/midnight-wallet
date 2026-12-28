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
 * Proving on ledger-v8.
 *
 * @remarks
 *   The ledger-v8 twin of `v9ProvingService.ts`: structurally the same three steps — obtain a proving provider, drive the
 *   transaction's own `prove` with that ledger version's cost model, report failures as a {@link ProvingError} — against
 *   a different ledger version's classes. It is the classes that make this a separate module: a ledger-v8 transaction
 *   handed ledger-v9's cost model fails at the wasm-bindgen boundary, and a proof-server request framed by ledger-v9 is
 *   not the request ledger-v8 would have sent.
 */
import * as ledger from '@midnightntwrk/ledger-v8';
import { HttpProverClient, WasmProver } from '@midnightntwrk/wallet-sdk-prover-client/effect';
import {
  ClientError,
  type InvalidProtocolSchemeError,
  ServerError,
} from '@midnightntwrk/wallet-sdk-utilities/networking';
import { Effect, pipe } from 'effect';
import {
  ProvingError,
  type ProvingFailure,
  type ProvingService,
  type ProvingServiceEffect,
  type ServerProvingConfiguration,
  type WasmProvingConfiguration,
} from './provingService.js';

/** A ledger-v8 transaction that has not been proved yet. */
export type V8UnprovenTransaction = ledger.UnprovenTransaction;

/** A ledger-v8 transaction that has been proved but not yet bound. */
export type V8UnboundTransaction = ledger.Transaction<ledger.SignatureEnabled, ledger.Proof, ledger.PreBinding>;

/** A proving backend written against ledger-v8. */
export type V8ProvingServiceEffect = ProvingServiceEffect<V8UnboundTransaction, V8UnprovenTransaction>;

/** The promise-facing surface of a {@link V8ProvingServiceEffect}. */
export type V8ProvingService = ProvingService<V8UnboundTransaction, V8UnprovenTransaction>;

/**
 * Drives a ledger-v8 transaction's proving with a low-level proving provider.
 *
 * @param provider The proving provider, or the reason one could not be built.
 * @returns A backend that proves ledger-v8 transactions.
 */
export const fromV8ProvingProviderEffect = (
  provider: Effect.Effect<
    ledger.ProvingProvider,
    InvalidProtocolSchemeError | HttpProverClient.InvalidMaxConcurrentRequestsError
  >,
): V8ProvingServiceEffect => ({
  prove(transaction: V8UnprovenTransaction): Effect.Effect<V8UnboundTransaction, ProvingFailure> {
    return pipe(
      provider,
      Effect.flatMap((provider) =>
        Effect.tryPromise({
          try: () => transaction.prove(provider, ledger.CostModel.initialCostModel()),
          catch: (error) =>
            error instanceof ClientError || error instanceof ServerError
              ? error
              : new ClientError({ message: 'Failed to prove transaction', cause: error }),
        }),
      ),
      Effect.catchAll((error) => Effect.fail(new ProvingError({ message: error.message, cause: error }))),
    );
  },
});

/**
 * Drives a ledger-v8 transaction's proving with a low-level proving provider.
 *
 * @param provider The proving provider.
 * @returns A backend that proves ledger-v8 transactions.
 */
export const fromV8ProvingProvider = (provider: ledger.ProvingProvider): V8ProvingServiceEffect =>
  fromV8ProvingProviderEffect(Effect.succeed(provider));

/**
 * Proves ledger-v8 transactions at a proof server.
 *
 * @remarks
 *   One client serves everything the backend proves, made at its first proof and kept. The client's cap on requests in
 *   flight is a cap on what this backend has waiting at its proof server, and that only holds while every transaction
 *   it proves goes through the same client.
 * @param configuration The proof server to send ledger-v8 proving requests to.
 * @returns A backend that proves ledger-v8 transactions over HTTP.
 */
export const makeV8ServerProvingServiceEffect = (configuration: ServerProvingConfiguration): V8ProvingServiceEffect =>
  pipe(
    HttpProverClient.create({
      url: configuration.provingServerUrl,
      ...(configuration.maxConcurrentRequests === undefined
        ? {}
        : { maxConcurrentRequests: configuration.maxConcurrentRequests }),
    }),
    Effect.map((client) => client.asV8ProvingProvider()),
    Effect.cached,
    Effect.runSync,
    fromV8ProvingProviderEffect,
  );

/**
 * Proves ledger-v8 transactions in this process.
 *
 * @remarks
 *   The zkir runtime the bundled prover drives is shared by both ledger versions, so there is nothing version-specific
 *   about the proving loop — but there is about the key material. Ledger-v8's circuits are generation 9 and ledger-v9's
 *   generation 10, and a node rejects a Dust spend proved with the other version's, so this backend reads ledger-v8's
 *   own ({@link WasmProver.makeV8KeyMaterialProvider}) unless it is given key material of its own.
 * @param configuration Optional overrides of the key material and of how proof workers are started.
 * @returns A backend that proves ledger-v8 transactions in-process.
 */
export const makeV8WasmProvingServiceEffect = (configuration?: WasmProvingConfiguration): V8ProvingServiceEffect =>
  pipe(
    WasmProver.create({
      ...configuration,
      keyMaterialProvider: configuration?.keyMaterialProvider ?? WasmProver.makeV8KeyMaterialProvider(),
    }),
    Effect.map((prover) => prover.asProvingProvider()),
    fromV8ProvingProviderEffect,
  );

/**
 * Erases the proofs of ledger-v8 transactions instead of proving them, for the in-memory simulator.
 *
 * @example
 *   ```typescript
 *   const proving = makeV8SimulatorProvingServiceEffect();
 *   const proofErased = yield* proving.prove(unprovenTransaction);
 *   yield* simulator.submitTransaction(proofErased);
 *   ```;
 *
 * @returns A backend that hands back each ledger-v8 transaction proof-erased, which the simulator accepts.
 */
export const makeV8SimulatorProvingServiceEffect = (): ProvingServiceEffect<
  ledger.ProofErasedTransaction,
  V8UnprovenTransaction
> => ({
  prove: (transaction) => Effect.succeed(transaction.eraseProofs()),
});

/**
 * The promise-facing surface of {@link makeV8SimulatorProvingServiceEffect}.
 *
 * @example
 *   ```typescript
 *   const proving = makeV8SimulatorProvingService();
 *   const proofErased = await proving.prove(unprovenTransaction);
 *   ```;
 *
 * @returns A backend that hands back each ledger-v8 transaction proof-erased, which the simulator accepts.
 */
export const makeV8SimulatorProvingService = (): ProvingService<
  ledger.ProofErasedTransaction,
  V8UnprovenTransaction
> => {
  const effectService = makeV8SimulatorProvingServiceEffect();
  return { prove: (transaction) => Effect.runPromise(effectService.prove(transaction)) };
};
