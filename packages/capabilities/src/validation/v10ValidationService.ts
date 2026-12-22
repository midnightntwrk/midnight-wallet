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
import * as ledger from '@midnightntwrk/ledger-v10';
import { Either } from 'effect';
import type { V10UnboundTransaction, V10UnprovenTransaction } from '../proving/v10ProvingService.js';
import { runPromiseThrowingFailure } from './promiseBoundary.js';
import {
  LedgerParametersMismatchError,
  makeValidationServiceEffect,
  type AnyLedgerParameters,
  type LedgerParametersReader,
  type ValidationService,
  type ValidationServiceDependencies,
  type ValidationServiceEffect,
  type WellFormedCheck,
  type WellFormedStrictnessFlags,
} from './validationService.js';

/**
 * Every ledger-v10 transaction shape well-formedness can be asked about — the ledger-v10 counterpart of
 * `AnyV9ValidatableTransaction`, and a genuinely different type from it: these are another ledger version's classes,
 * and neither ledger can read the other's.
 */
export type AnyV10ValidatableTransaction = ledger.FinalizedTransaction | V10UnboundTransaction | V10UnprovenTransaction;

const buildStrictness = (flags: WellFormedStrictnessFlags): ledger.WellFormedStrictness => {
  const strictness = new ledger.WellFormedStrictness();
  strictness.enforceBalancing = flags.enforceBalancing;
  strictness.verifySignatures = flags.verifySignatures;
  strictness.enforceLimits = flags.enforceLimits;
  return strictness;
};

const buildBlankLedgerState = (networkId: string, parameters: ledger.LedgerParameters): ledger.LedgerState => {
  const state = ledger.LedgerState.blank(networkId);
  state.parameters = parameters;
  return state;
};

/** The ledger-v10's well-formedness check. */
export const v10WellFormedCheck: WellFormedCheck<AnyV10ValidatableTransaction, ledger.LedgerParameters> = (
  tx,
  { networkId, ledgerParameters, flags, now },
) => {
  tx.wellFormed(buildBlankLedgerState(networkId, ledgerParameters), buildStrictness(flags), now);
};

const v10LedgerParameters: LedgerParametersReader<AnyLedgerParameters, ledger.LedgerParameters> = (parameters) =>
  parameters instanceof ledger.LedgerParameters
    ? Either.right(parameters)
    : Either.left(
        new LedgerParametersMismatchError({
          message:
            "ledger-v10's validator was handed another ledger version's parameters; it checks transactions only against ledger-v10's.",
        }),
      );

/**
 * Builds the validator for ledger-v10 transactions.
 *
 * @remarks
 *   Registered from `forks.v10` by `makeDefaultValidationServices`, against a block-data fetcher whose codec registry is
 *   split at the same schedule — so a block reported from `forks.v10` reaches this validator as ledger-v10 parameters,
 *   which is the only kind its ledger version can build a state from. While the chain's latest block is below
 *   `forks.v10`, the fetcher yields an earlier ledger version's instead, and this validator refuses them.
 * @param deps The network, clock, and the block-data fetcher, which decodes each block at the version it reports.
 * @returns A validator to register in a `ValidationServices` registry for the version range from the v10 fork.
 */
export const makeV10ValidationServiceEffect = (
  deps: ValidationServiceDependencies<AnyLedgerParameters>,
): ValidationServiceEffect<AnyV10ValidatableTransaction, AnyLedgerParameters> =>
  makeValidationServiceEffect(v10WellFormedCheck, v10LedgerParameters, deps);

/**
 * The promise-facing surface of {@link makeV10ValidationServiceEffect}, rejecting with the typed failure itself.
 *
 * @param deps The network, clock, and the block-data fetcher, which decodes each block at the version it reports.
 * @returns A validator for ledger-v10 transactions.
 */
export const makeV10ValidationService = (
  deps: ValidationServiceDependencies<AnyLedgerParameters>,
): ValidationService<AnyV10ValidatableTransaction, AnyLedgerParameters> => {
  const effectService = makeV10ValidationServiceEffect(deps);
  return {
    validateTx: (tx, options) => runPromiseThrowingFailure(effectService.validateTx(tx, options)),
  };
};
