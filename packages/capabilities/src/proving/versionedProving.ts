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
 * Proving for an SDK that spans a protocol boundary: one backend per ledger version, chosen by the version a
 * transaction was built for.
 *
 * @remarks
 *   The routing already existed and the backends already existed; what this module supplies is the only thing neither
 *   could: the registration that says which range of protocol versions each backend answers for, taken from the same
 *   fork schedule the wallets are built with. Written the same way validation's `versionedValidation.ts` is, because it
 *   is the same problem.
 */
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Effect, Either, Option } from 'effect';
import {
  makeV10ServerProvingServiceEffect,
  makeV10WasmProvingServiceEffect,
  type V10UnboundTransaction,
  type V10UnprovenTransaction,
} from './v10ProvingService.js';
import {
  makeV8ServerProvingServiceEffect,
  makeV8WasmProvingServiceEffect,
  type V8UnboundTransaction,
  type V8UnprovenTransaction,
} from './v8ProvingService.js';
import {
  makeVersionedProvingServiceEffect,
  ProvingEpochMismatchError,
  resolveProvingBackends,
  wrapVersionedEffectService,
  type DefaultProvingConfiguration,
  type ProvingBackend,
  type ProvingConfigurationError,
  type ProvingServiceEffect,
  type ProvingServices,
  type ServerProvingConfiguration,
  type VersionedProvingService,
  type VersionedProvingServiceEffect,
  type WasmProvingConfiguration,
} from './provingService.js';
import {
  makeV9ServerProvingServiceEffect,
  makeV9WasmProvingServiceEffect,
  type V9UnboundTransaction,
  type V9UnprovenTransaction,
} from './v9ProvingService.js';

/**
 * Every unproven transaction any ledger version can be asked to prove.
 *
 * @remarks
 *   A genuine union: the ledger versions' transaction types are nominally distinct, so a caller holding one of them is
 *   holding something another version's backend provably cannot read.
 */
export type AnyVersionUnprovenTransaction = V10UnprovenTransaction | V9UnprovenTransaction | V8UnprovenTransaction;

/** Every proved-but-unbound transaction any ledger version can hand back. */
export type AnyVersionUnboundTransaction = V10UnboundTransaction | V9UnboundTransaction | V8UnboundTransaction;

/** A backend registered in a version registry, whichever ledger version it was written against. */
export type VersionProvingServiceEffect = ProvingServiceEffect<
  AnyVersionUnboundTransaction,
  AnyVersionUnprovenTransaction
>;

/**
 * Narrows a backend written against one ledger version to the union the registry is keyed by.
 *
 * @remarks
 *   The router has already chosen this backend by the version stamped on the transaction, so the check is a restatement
 *   of that choice rather than a second one — but it is where a transaction that does not belong is refused rather than
 *   handed to a ledger that cannot read it. What comes back from a wasm-bindgen boundary handed a foreign object is not
 *   an error anyone can act on; this is.
 * @param service The backend, written against one ledger version.
 * @param isOwn Whether a transaction is that ledger version's.
 * @param epoch The range of protocol versions this backend answers for.
 * @returns The same backend, in terms of the union.
 */
const onlyFrom = <TUnproven extends AnyVersionUnprovenTransaction, TUnbound extends AnyVersionUnboundTransaction>(
  service: ProvingServiceEffect<TUnbound, TUnproven>,
  isOwn: (transaction: AnyVersionUnprovenTransaction) => transaction is TUnproven,
  epoch: ProtocolVersion.ProtocolVersion.Range,
): VersionProvingServiceEffect => ({
  prove: (transaction) =>
    isOwn(transaction)
      ? service.prove(transaction)
      : Effect.fail(
          new ProvingEpochMismatchError({
            message: `The proving backend registered for protocol versions [${epoch[0]}, ${epoch[1]}) was handed a transaction built by another ledger version.`,
            epoch,
          }),
        ),
});

const isV8Transaction = (transaction: AnyVersionUnprovenTransaction): transaction is V8UnprovenTransaction =>
  transaction instanceof ledgerV8.Transaction;

const isV9Transaction = (transaction: AnyVersionUnprovenTransaction): transaction is V9UnprovenTransaction =>
  transaction instanceof ledgerV9.Transaction;

const isV10Transaction = (transaction: AnyVersionUnprovenTransaction): transaction is V10UnprovenTransaction =>
  transaction instanceof ledgerV10.Transaction;

/** The in-process backend's configuration, with a key material override only when one was named. */
const wasmConfigurationOf = (backend: Extract<ProvingBackend, { kind: 'wasm' }>): WasmProvingConfiguration =>
  backend.keyMaterialProvider === undefined ? {} : { keyMaterialProvider: backend.keyMaterialProvider };

/** The proof server backend's configuration, with a cap on its requests only when one was named. */
const serverConfigurationOf = (backend: Extract<ProvingBackend, { kind: 'server' }>): ServerProvingConfiguration =>
  backend.maxConcurrentRequests === undefined
    ? { provingServerUrl: backend.url }
    : { provingServerUrl: backend.url, maxConcurrentRequests: backend.maxConcurrentRequests };

/** Builds the backend a description names, driven by ledger-v8, for the epoch below `forks.v9`. */
const makeV8Backend = (
  backend: ProvingBackend,
  epoch: ProtocolVersion.ProtocolVersion.Range,
): VersionProvingServiceEffect =>
  onlyFrom(
    backend.kind === 'server'
      ? makeV8ServerProvingServiceEffect(serverConfigurationOf(backend))
      : makeV8WasmProvingServiceEffect(wasmConfigurationOf(backend)),
    isV8Transaction,
    epoch,
  );

/** Builds the backend a description names, driven by ledger-v9, for the epoch from `forks.v9` up to `forks.v10`. */
const makeV9Backend = (
  backend: ProvingBackend,
  epoch: ProtocolVersion.ProtocolVersion.Range,
): VersionProvingServiceEffect =>
  onlyFrom(
    backend.kind === 'server'
      ? makeV9ServerProvingServiceEffect(serverConfigurationOf(backend))
      : makeV9WasmProvingServiceEffect(wasmConfigurationOf(backend)),
    isV9Transaction,
    epoch,
  );

/** Builds the backend a description names, driven by ledger-v10, for the epoch from `forks.v10`. */
const makeV10Backend = (
  backend: ProvingBackend,
  epoch: ProtocolVersion.ProtocolVersion.Range,
): VersionProvingServiceEffect =>
  onlyFrom(
    backend.kind === 'server'
      ? makeV10ServerProvingServiceEffect(serverConfigurationOf(backend))
      : makeV10WasmProvingServiceEffect(wasmConfigurationOf(backend)),
    isV10Transaction,
    epoch,
  );

/**
 * Registers the in-process WASM prover, driven by ledger-v9, from a given protocol version upwards.
 *
 * @remarks
 *   Every entry here is ledger-v9's backend, so `sinceVersion` should not be below a protocol boundary: what a version
 *   below it needs is the ledger-v8 driver, which {@link makeDefaultProvingServices} registers for the epoch the fork
 *   schedule it is given places below `forks.v9`. A ledger-v8 transaction the router hands this backend anyway is
 *   refused with {@link ProvingEpochMismatchError}, naming the range it was registered for, rather than passed to a
 *   ledger that cannot read it.
 * @example
 *   ```typescript
 *   const proving = makeVersionedProvingServiceEffect(makeV9WasmProvingServices(forks.v9));
 *   const unbound = yield* proving.prove(unprovenTransaction, protocolVersion);
 *   ```;
 *
 * @param sinceVersion The first protocol version to register the bundled prover for.
 * @param configuration Optional key material override.
 * @returns The proving backends, keyed by version.
 */
export const makeV9WasmProvingServices = (
  sinceVersion: ProtocolVersion.ProtocolVersion,
  configuration?: WasmProvingConfiguration,
): ProvingServices<AnyVersionUnboundTransaction, AnyVersionUnprovenTransaction> => {
  const range = ProtocolVersion.makeRange(sinceVersion, ProtocolVersion.MaxSupportedVersion);
  return {
    entries: [{ range, value: onlyFrom(makeV9WasmProvingServiceEffect(configuration), isV9Transaction, range) }],
  };
};

/**
 * The range of protocol versions each ledger version reads on a chain, from where the chain says each hand-over is.
 *
 * @remarks
 *   An epoch that begins where the next one does is empty: ledger-v8 reads nothing of a chain whose `forks.v9` is at or
 *   below the minimum supported version, and ledger-v9 nothing of one whose `forks.v10` is at `forks.v9`, so their
 *   backends have nothing to serve there.
 */
const epochsOf = (forks: ProtocolVersion.ForkSchedule) => ({
  v8:
    forks.v9 > ProtocolVersion.MinSupportedVersion
      ? Option.some(ProtocolVersion.epochIn(ProtocolVersion.MinSupportedVersion, forks))
      : Option.none(),
  v9: forks.v10 > forks.v9 ? Option.some(ProtocolVersion.epochIn(forks.v9, forks)) : Option.none(),
  v10: ProtocolVersion.epochIn(forks.v10, forks),
});

/** The entry registering a backend for its epoch, when the configuration names one and the chain has that epoch. */
const entryOf = (
  backend: ProvingBackend | undefined,
  epoch: Option.Option<ProtocolVersion.ProtocolVersion.Range>,
  makeBackend: (backend: ProvingBackend, epoch: ProtocolVersion.ProtocolVersion.Range) => VersionProvingServiceEffect,
): Option.Option<{ range: ProtocolVersion.ProtocolVersion.Range; value: VersionProvingServiceEffect }> =>
  Option.all([Option.fromNullable(backend), epoch]).pipe(
    Option.map(([named, range]) => ({ range, value: makeBackend(named, range) })),
  );

/**
 * Registers a proving backend for each epoch of the chain.
 *
 * @remarks
 *   The configuration names a backend per ledger version and the fork schedule says where each ledger version begins; the
 *   range a backend serves is the meeting of the two, computed here and nowhere else, so the wallets and their provers
 *   cannot place the boundary differently.
 * @param configuration The proving configuration.
 * @param forks Where each ledger version begins on the chain.
 * @returns The backends and the version ranges they serve, or the reason the configuration names none.
 */
export const makeDefaultProvingServices = (
  configuration: DefaultProvingConfiguration,
  forks: ProtocolVersion.ForkSchedule,
): Either.Either<
  ProvingServices<AnyVersionUnboundTransaction, AnyVersionUnprovenTransaction>,
  ProvingConfigurationError
> =>
  resolveProvingBackends(configuration).pipe(
    Either.map((backends) => {
      const epochs = epochsOf(forks);
      return {
        entries: [
          ...Option.toArray(entryOf(backends.v8, epochs.v8, makeV8Backend)),
          ...Option.toArray(entryOf(backends.v9, epochs.v9, makeV9Backend)),
          { range: epochs.v10, value: makeV10Backend(backends.v10, epochs.v10) },
        ],
      };
    }),
  );

/**
 * Builds the version-routed proving service an SDK spanning a protocol boundary proves with.
 *
 * @param configuration The proving configuration.
 * @param forks Where each ledger version begins on the chain.
 * @returns A proving service that routes on the version a transaction was built for, or the reason the configuration
 *   names no backend.
 */
export const makeDefaultVersionedProvingServiceEffect = (
  configuration: DefaultProvingConfiguration,
  forks: ProtocolVersion.ForkSchedule,
): Either.Either<
  VersionedProvingServiceEffect<AnyVersionUnboundTransaction, AnyVersionUnprovenTransaction>,
  ProvingConfigurationError
> => makeDefaultProvingServices(configuration, forks).pipe(Either.map(makeVersionedProvingServiceEffect));

/** The promise-facing surface of {@link makeDefaultVersionedProvingServiceEffect}, for the facade to expose. */
export const makeDefaultVersionedProvingService = (
  configuration: DefaultProvingConfiguration,
  forks: ProtocolVersion.ForkSchedule,
): Either.Either<
  VersionedProvingService<AnyVersionUnboundTransaction, AnyVersionUnprovenTransaction>,
  ProvingConfigurationError
> => makeDefaultVersionedProvingServiceEffect(configuration, forks).pipe(Either.map(wrapVersionedEffectService));
