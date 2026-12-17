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
 * Proving on ledger-v10.
 *
 * @remarks
 *   The ledger-v10 twin of `v9ProvingService.ts`, built on the version-neutral contracts in `provingService.ts`: obtain a
 *   proving provider, drive the transaction's own `prove` with ledger-v10's cost model, report failures as a
 *   {@link ProvingError}.
 */
import * as ledger from '@midnightntwrk/ledger-v10';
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

/** A ledger-v10 transaction that has not been proved yet. */
export type V10UnprovenTransaction = ledger.UnprovenTransaction;

/** A ledger-v10 transaction that has been proved but not yet bound. */
export type V10UnboundTransaction = ledger.Transaction<ledger.SignatureEnabled, ledger.Proof, ledger.PreBinding>;

/** A proving backend written against ledger-v10. */
export type V10ProvingServiceEffect = ProvingServiceEffect<V10UnboundTransaction, V10UnprovenTransaction>;

/** The promise-facing surface of a {@link V10ProvingServiceEffect}. */
export type V10ProvingService = ProvingService<V10UnboundTransaction, V10UnprovenTransaction>;

const wrapEffectService = <TProven, TUnproven>(
  effectService: ProvingServiceEffect<TProven, TUnproven>,
): ProvingService<TProven, TUnproven> => ({
  prove: (transaction) => Effect.runPromise(effectService.prove(transaction)),
});

/**
 * Drives a ledger-v10 transaction's proving with a low-level proving provider.
 *
 * @param provider The proving provider, or the reason one could not be built.
 * @returns A backend that proves ledger-v10 transactions.
 */
export const fromV10ProvingProviderEffect = (
  provider: Effect.Effect<
    ledger.ProvingProvider,
    InvalidProtocolSchemeError | HttpProverClient.InvalidMaxConcurrentRequestsError
  >,
): V10ProvingServiceEffect => {
  return {
    prove(transaction: V10UnprovenTransaction): Effect.Effect<V10UnboundTransaction, ProvingFailure> {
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
        Effect.catchAll((error) =>
          Effect.fail(
            new ProvingError({
              message: error.message,
              cause: error,
            }),
          ),
        ),
      );
    },
  };
};

/**
 * Drives a ledger-v10 transaction's proving with a low-level proving provider.
 *
 * @param provider The proving provider.
 * @returns A backend that proves ledger-v10 transactions.
 */
export const fromV10ProvingProvider = (provider: ledger.ProvingProvider): V10ProvingServiceEffect => {
  return fromV10ProvingProviderEffect(Effect.succeed(provider));
};

/**
 * Proves ledger-v10 transactions at a proof server.
 *
 * @remarks
 *   One client serves everything the backend proves, made at its first proof and kept. The client's cap on requests in
 *   flight is a cap on what this backend has waiting at its proof server, and that only holds while every transaction
 *   it proves goes through the same client.
 * @example
 *   ```typescript
 *   const proving = makeV10ServerProvingServiceEffect({ provingServerUrl: new URL('http://localhost:6300') });
 *   const unbound = yield* proving.prove(unprovenTransaction);
 *   ```;
 *
 * @param configuration The proof server to send ledger-v10 proving requests to.
 * @returns A backend that proves ledger-v10 transactions over HTTP.
 */
export const makeV10ServerProvingServiceEffect = (
  configuration: ServerProvingConfiguration,
): V10ProvingServiceEffect => {
  return pipe(
    HttpProverClient.create({
      url: configuration.provingServerUrl,
      ...(configuration.maxConcurrentRequests === undefined
        ? {}
        : { maxConcurrentRequests: configuration.maxConcurrentRequests }),
    }),
    Effect.map((client) => client.asV10ProvingProvider()),
    Effect.cached,
    Effect.runSync,
    fromV10ProvingProviderEffect,
  );
};

/**
 * Proves ledger-v10 transactions in this process.
 *
 * @remarks
 *   The ledger-v10 twin of `makeV9WasmProvingServiceEffect`: the same bundled prover, with ledger-v10's key material —
 *   circuit generation 11 ({@link WasmProver.makeV10KeyMaterialProvider}) — unless it is given key material of its own.
 * @param configuration Optional key material override.
 * @returns A backend that proves ledger-v10 transactions in-process.
 */
export const makeV10WasmProvingServiceEffect = (configuration?: WasmProvingConfiguration): V10ProvingServiceEffect => {
  return pipe(
    WasmProver.create({
      keyMaterialProvider: configuration?.keyMaterialProvider ?? WasmProver.makeV10KeyMaterialProvider(),
    }),
    Effect.map((prover) => prover.asV10ProvingProvider()),
    fromV10ProvingProviderEffect,
  );
};

/**
 * Erases the proofs of ledger-v10 transactions instead of proving them, for the in-memory simulator.
 *
 * @example
 *   ```typescript
 *   const proving = makeV10SimulatorProvingServiceEffect();
 *   const proofErased = yield* proving.prove(unprovenTransaction);
 *   yield* simulator.submitTransaction(proofErased);
 *   ```;
 *
 * @returns A backend that hands back each ledger-v10 transaction proof-erased, which the simulator accepts.
 */
export const makeV10SimulatorProvingServiceEffect = (): ProvingServiceEffect<
  ledger.ProofErasedTransaction,
  V10UnprovenTransaction
> => {
  return {
    prove(transaction: V10UnprovenTransaction): Effect.Effect<ledger.ProofErasedTransaction, ProvingError> {
      return Effect.succeed(transaction.eraseProofs());
    },
  };
};

/**
 * The promise-facing surface of {@link makeV10ServerProvingServiceEffect}.
 *
 * @example
 *   ```typescript
 *   const proving = makeV10ServerProvingService({ provingServerUrl: new URL('http://localhost:6300') });
 *   const unbound = await proving.prove(unprovenTransaction);
 *   ```;
 *
 * @param configuration The proof server to send ledger-v10 proving requests to.
 * @returns A backend that proves ledger-v10 transactions over HTTP.
 */
export const makeV10ServerProvingService = (configuration: ServerProvingConfiguration): V10ProvingService =>
  wrapEffectService(makeV10ServerProvingServiceEffect(configuration));

/**
 * The promise-facing surface of {@link makeV10WasmProvingServiceEffect}.
 *
 * @example
 *   ```typescript
 *   const proving = makeV10WasmProvingService();
 *   const unbound = await proving.prove(unprovenTransaction);
 *   ```;
 *
 * @param configuration Optional key material override.
 * @returns A backend that proves ledger-v10 transactions in-process.
 */
export const makeV10WasmProvingService = (configuration?: WasmProvingConfiguration): V10ProvingService =>
  wrapEffectService(makeV10WasmProvingServiceEffect(configuration));

/**
 * The promise-facing surface of {@link makeV10SimulatorProvingServiceEffect}.
 *
 * @example
 *   ```typescript
 *   const proving = makeV10SimulatorProvingService();
 *   const proofErased = await proving.prove(unprovenTransaction);
 *   ```;
 *
 * @returns A backend that hands back each ledger-v10 transaction proof-erased, which the simulator accepts.
 */
export const makeV10SimulatorProvingService = (): ProvingService<
  ledger.ProofErasedTransaction,
  V10UnprovenTransaction
> => wrapEffectService(makeV10SimulatorProvingServiceEffect());
