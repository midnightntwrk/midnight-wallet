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
 * Well-formedness for an SDK that spans protocol boundaries: one validator per ledger version, chosen by the version a
 * transaction was authored for.
 *
 * @remarks
 *   The validators already exist and are each written against one ledger version. What this module supplies is the only
 *   thing none of them can: the registration that says which range of protocol versions each one answers for, taken
 *   from the same fork schedule the wallets are built with.
 */
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Either, Option } from 'effect';
import { ledgerEpochsOf } from '../ledgerEpochs.js';
import { makeV10ValidationServiceEffect, type AnyV10ValidatableTransaction } from './v10ValidationService.js';
import { makeV8ValidationServiceEffect, type AnyV8ValidatableTransaction } from './v8ValidationService.js';
import { makeV9ValidationServiceEffect, type AnyV9ValidatableTransaction } from './v9ValidationService.js';
import {
  makeVersionedValidationServiceEffect,
  wrapVersionedValidationService,
  type AnyLedgerParameters,
  type ValidationServiceDependencies,
  type ValidationServiceEffect,
  type ValidationServices,
  type VersionedValidationService,
  type VersionedValidationServiceEffect,
} from './validationService.js';

/**
 * Every transaction shape any of the ledger versions can be asked about.
 *
 * @remarks
 *   A genuine union, unlike {@link AnyLedgerParameters}: the ledger versions' transaction types are nominally distinct, so
 *   a caller holding one of them is holding something another version's validator provably cannot read.
 */
export type AnyVersionValidatableTransaction =
  AnyV10ValidatableTransaction | AnyV9ValidatableTransaction | AnyV8ValidatableTransaction;

/** A validator registered in the versioned registry, whichever ledger version it was written against. */
export type VersionValidationServiceEffect = ValidationServiceEffect<
  AnyVersionValidatableTransaction,
  AnyLedgerParameters
>;

/**
 * Registers a validator for each epoch of the chain.
 *
 * @remarks
 *   Every validator is handed the same block-data fetcher, and that is correct rather than a shortcut: the fetcher
 *   decodes a block's parameters with the codec registered for the version the block itself was reported under, so it
 *   already yields the ledger version whose validator will be chosen for a transaction authored in the same epoch. A
 *   transaction authored in another epoch than the chain's latest block is the case none can serve: its validator
 *   refuses the fetched parameters with a `LedgerParametersMismatchError` rather than checking against them, and only
 *   `blockData` from the transaction's own epoch gets it checked. An epoch the schedule leaves empty gets no
 *   validator.
 * @example
 *   ```typescript
 *   const validators = makeDefaultValidationServices(deps, ProtocolVersion.NativeForkSchedule);
 *   ProtocolVersion.select(validators, ProtocolVersion.V10NativeForkVersion); // Some(the ledger-v10 validator)
 *   ```;
 *
 * @param deps The network, clock, and the block-data fetcher shared by every validator.
 * @param forks Where each ledger version begins on the chain.
 * @returns The validators and the version ranges they serve.
 */
export const makeDefaultValidationServices = (
  deps: ValidationServiceDependencies<AnyLedgerParameters>,
  forks: ProtocolVersion.ForkSchedule,
): ValidationServices<AnyVersionValidatableTransaction, AnyLedgerParameters> => {
  const epochs = ledgerEpochsOf(forks);
  return Either.getOrThrow(
    ProtocolVersion.makeRegistry<VersionValidationServiceEffect>([
      ...Option.toArray(Option.map(epochs.v8, (range) => ({ range, value: makeV8ValidationServiceEffect(deps) }))),
      ...Option.toArray(Option.map(epochs.v9, (range) => ({ range, value: makeV9ValidationServiceEffect(deps) }))),
      { range: epochs.v10, value: makeV10ValidationServiceEffect(deps) },
    ]),
  );
};

/**
 * Builds the version-routed validator an SDK spanning protocol boundaries checks with.
 *
 * @example
 *   ```typescript
 *   const validator = makeDefaultVersionedValidationServiceEffect(deps, configuration.forks);
 *   yield* validator.validateTx(transaction, protocolVersion, { flags });
 *   ```;
 *
 * @param deps The network, clock, and the block-data fetcher shared by every validator.
 * @param forks Where each ledger version begins on the chain.
 * @returns A validator that routes on the version a transaction was authored for.
 */
export const makeDefaultVersionedValidationServiceEffect = (
  deps: ValidationServiceDependencies<AnyLedgerParameters>,
  forks: ProtocolVersion.ForkSchedule,
): VersionedValidationServiceEffect<AnyVersionValidatableTransaction, AnyLedgerParameters> =>
  makeVersionedValidationServiceEffect(makeDefaultValidationServices(deps, forks));

/**
 * The promise-facing surface of {@link makeDefaultVersionedValidationServiceEffect}, for the facade to expose.
 *
 * @example
 *   ```typescript
 *   const validator = makeDefaultVersionedValidationService(deps, configuration.forks);
 *   await validator.validateTx(transaction, protocolVersion, { flags });
 *   ```;
 *
 * @param deps The network, clock, and the block-data fetcher shared by every validator.
 * @param forks Where each ledger version begins on the chain.
 * @returns A validator that routes on the version a transaction was authored for, rejecting with its typed failure.
 */
export const makeDefaultVersionedValidationService = (
  deps: ValidationServiceDependencies<AnyLedgerParameters>,
  forks: ProtocolVersion.ForkSchedule,
): VersionedValidationService<AnyVersionValidatableTransaction, AnyLedgerParameters> =>
  wrapVersionedValidationService(makeDefaultVersionedValidationServiceEffect(deps, forks));
