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
import type * as ledgerV10 from '@midnightntwrk/ledger-v10';
import type * as ledgerV8 from '@midnightntwrk/ledger-v8';
import type * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { EitherOps, type Clock } from '@midnightntwrk/wallet-sdk-utilities';
import { Data, Effect, type Either, Option, pipe } from 'effect';
import { runPromiseThrowingFailure } from './promiseBoundary.js';

/**
 * Ledger parameters as any ledger version reads them: what a block-data fetch spanning protocol boundaries yields.
 *
 * @remarks
 *   The ledger versions' `LedgerParameters` are structurally identical, so this union carries no information the compiler
 *   can act on — it names, at the one place a block's parameters cross into validation, that which ledger version
 *   produced them is a run-time fact settled by the block's reported protocol version. Each ledger's `LedgerState`
 *   still insists on its own class, so each ledger version's validator looks at the object it is handed and refuses
 *   another's with a {@link LedgerParametersMismatchError}.
 */
export type AnyLedgerParameters = ledgerV8.LedgerParameters | ledgerV9.LedgerParameters | ledgerV10.LedgerParameters;

/**
 * Snapshot of chain state required for transaction validation. Structurally identical to the dust-wallet's `BlockData`
 * — a separate declaration here keeps the validation service decoupled from dust-wallet. The two can be passed
 * interchangeably via structural typing.
 *
 * @typeParam TParameters The `LedgerParameters` type of the ledger version the parameters were decoded at. It has no
 *   default: the ledger versions' parameters are indistinguishable to the compiler, so a default would label any ledger
 *   version's as ledger-v9's without a word of complaint.
 */
export interface BlockData<TParameters> {
  hash: string;
  height: number;
  /** The protocol version the indexer reported this block under, and so the ledger version its parameters are in. */
  protocolVersion: number;
  ledgerParameters: TParameters;
  timestamp: Date;
}

/**
 * Configurable subset of {@link ledgerV9.WellFormedStrictness}. Proof-verification flags (`verifyNativeProofs`,
 * `verifyContractProofs`) are intentionally omitted — proof verification requires the complete ledger state and will be
 * addressed in a future task.
 */
export type WellFormedStrictnessFlags = Pick<
  ledgerV9.WellFormedStrictness,
  'enforceBalancing' | 'verifySignatures' | 'enforceLimits'
>;

/**
 * @typeParam TParameters The `LedgerParameters` type of the ledger version `blockData` was decoded at — necessarily the
 *   version the validator being called speaks, since well-formedness is checked against a state built from them.
 */
export type ValidateTxOptions<TParameters> = {
  flags: WellFormedStrictnessFlags;
  blockData?: BlockData<TParameters> | undefined;
};

/** Thrown when a transaction fails the structural well-formedness check. */
export class WellFormedError extends Data.TaggedError(
  '@midnightntwrk/wallet-sdk-capabilities/validation/validationService/WellFormedError',
)<{
  cause: unknown;
}> {}

/** Thrown when validation cannot complete because the block-data fetch failed. */
export class ValidationFetchError extends Data.TaggedError(
  '@midnightntwrk/wallet-sdk-capabilities/validation/validationService/ValidationFetchError',
)<{
  cause: unknown;
}> {}

/**
 * Raised when a validator gets block data whose parameters another ledger version decoded: the `blockData` it was
 * given, or, with none given, the chain's latest block it fetched.
 *
 * @remarks
 *   Every ledger version declares `LedgerParameters` identically, so nothing in the types keeps one version's out of
 *   another's validator, and each validator looks for itself. A transaction checked against another ledger version's
 *   parameters is not malformed, which is why this is not a {@link WellFormedError}: the block data is from another
 *   epoch of the fork schedule. Without `blockData` that is every transaction authored in an epoch the chain's latest
 *   block is not in, and the message then says the block was fetched.
 */
export class LedgerParametersMismatchError extends Data.TaggedError(
  '@midnightntwrk/wallet-sdk-capabilities/validation/validationService/LedgerParametersMismatchError',
)<{
  readonly message: string;
}> {}

/** Everything a validator written against one ledger version can fail with. */
export type ValidationFailure = WellFormedError | ValidationFetchError | LedgerParametersMismatchError;

/**
 * Checks a transaction for well-formedness.
 *
 * @typeParam TTransaction The transactions this validator accepts, and so the one ledger version it is written against.
 *   Choosing between validators for different ledger versions is {@link VersionedValidationServiceEffect}'s job, not
 *   this interface's.
 * @typeParam TParameters The `LedgerParameters` type of that same ledger version. Neither has a default: a validator
 *   that left them out would be ledger-v9's without saying so.
 */
export interface ValidationServiceEffect<TTransaction, TParameters> {
  validateTx(tx: TTransaction, options: ValidateTxOptions<TParameters>): Effect.Effect<void, ValidationFailure>;
}

export interface ValidationService<TTransaction, TParameters> {
  validateTx(tx: TTransaction, options: ValidateTxOptions<TParameters>): Promise<void>;
}

/** Raised when no validator is registered for the protocol version a transaction was authored for. */
export class UnsupportedValidationVersionError extends Data.TaggedError(
  '@midnightntwrk/wallet-sdk-capabilities/validation/validationService/UnsupportedValidationVersionError',
)<{
  readonly message: string;
  /** The version the transaction was authored for, which no registered validator serves. */
  readonly protocolVersion: ProtocolVersion.ProtocolVersion;
}> {}

/**
 * Checks a transaction with the validator registered for the protocol version it was authored for.
 *
 * @remarks
 *   The version is the transaction's own stamp, taken when it was authored, and never the version the chain has reached
 *   by the time it is validated. Well-formedness asks whether the ledger that produced these bytes would accept them; a
 *   fork landing between authoring and validation does not rewrite the bytes, so it cannot change the answer or who
 *   gives it.
 */
export interface VersionedValidationServiceEffect<TTransaction, TParameters> {
  validateTx(
    tx: TTransaction,
    protocolVersion: ProtocolVersion.ProtocolVersion,
    options: ValidateTxOptions<TParameters>,
  ): Effect.Effect<void, ValidationFailure | UnsupportedValidationVersionError>;
}

export interface VersionedValidationService<TTransaction, TParameters> {
  validateTx(
    tx: TTransaction,
    protocolVersion: ProtocolVersion.ProtocolVersion,
    options: ValidateTxOptions<TParameters>,
  ): Promise<void>;
}

/**
 * The validators a caller is willing to check with, keyed by the protocol version range each one serves.
 *
 * @remarks
 *   Registration is per caller, not global, and a caller registers only the ledger versions its own types are written
 *   against — the same rule the ledger-parameters codecs follow, and for the same reason: a `LedgerState` belongs to
 *   one ledger version, so a validator that speaks two would have nothing to build. A version outside every registered
 *   range therefore means "this transaction belongs to a different variant", and the router says so with
 *   {@link UnsupportedValidationVersionError} instead of handing the bytes to a checker that could only reject them.
 */
export type ValidationServices<TTransaction, TParameters> = ProtocolVersion.Registry<
  ValidationServiceEffect<TTransaction, TParameters>
>;

/**
 * Builds a validation service that routes on the version a transaction was authored for.
 *
 * @param services The validators and the version ranges they serve.
 * @returns A validation service that fails with {@link UnsupportedValidationVersionError} for a version nothing serves.
 */
export const makeVersionedValidationServiceEffect = <TTransaction, TParameters>(
  services: ValidationServices<TTransaction, TParameters>,
): VersionedValidationServiceEffect<TTransaction, TParameters> => ({
  validateTx: (tx, protocolVersion, options) =>
    Option.match(ProtocolVersion.select(services, protocolVersion), {
      onNone: () =>
        Effect.fail(
          new UnsupportedValidationVersionError({
            message: `No validator is registered for protocol version ${protocolVersion}.`,
            protocolVersion,
          }),
        ),
      onSome: (service) => service.validateTx(tx, options),
    }),
});

/**
 * Lets one validator answer for every protocol version.
 *
 * @remarks
 *   Says out loud what an unversioned validation service was implicitly claiming: that it can judge anything, whatever
 *   version authored it. True for a wallet on one side of a fork, and a lie the moment it crosses — so it has to be
 *   written down rather than assumed.
 * @param service The validator to use for every version.
 * @returns The same validator, addressed by version.
 */
export const singleVersionValidationServiceEffect = <TTransaction, TParameters>(
  service: ValidationServiceEffect<TTransaction, TParameters>,
): VersionedValidationServiceEffect<TTransaction, TParameters> => ({
  validateTx: (tx, _protocolVersion, options) => service.validateTx(tx, options),
});

export type DefaultValidationConfiguration = {
  networkId: string;
};

/**
 * @typeParam TParameters The `LedgerParameters` type of the ledger version this validator speaks, and so the version
 *   its `fetchBlockData` must decode at.
 */
export type ValidationServiceDependencies<TParameters> = {
  fetchBlockData: () => Promise<BlockData<TParameters>>;
  networkId: string;
  clock: Clock.Clock;
};

/**
 * The one thing a ledger version has to supply for its transactions to be checked: run its own well-formedness check
 * against a blank state carrying the block's parameters, throwing whatever that ledger throws.
 *
 * @remarks
 *   Deliberately allowed to throw, exactly like a {@link LedgerParametersCodec}: it wraps a WASM call whose failure mode
 *   is an exception. {@link makeValidationServiceEffect} is the only way to reach one, and it turns that into a typed
 *   {@link WellFormedError}.
 */
export type WellFormedCheck<TTransaction, TParameters> = (
  transaction: TTransaction,
  context: Readonly<{
    networkId: string;
    ledgerParameters: TParameters;
    flags: WellFormedStrictnessFlags;
    now: Date;
  }>,
) => void;

/**
 * Reads block data's parameters as the ones a ledger version's well-formedness check takes, refusing another ledger
 * version's: the two declare `LedgerParameters` identically, so only the object itself can say which made it.
 */
export type LedgerParametersReader<TParameters, TOwnParameters> = (
  parameters: TParameters,
) => Either.Either<TOwnParameters, LedgerParametersMismatchError>;

/** Names the block a refusal was about when the caller passed none: the chain's latest, which the validator fetched. */
const fetchedFromLatestBlock = (error: LedgerParametersMismatchError): LedgerParametersMismatchError =>
  new LedgerParametersMismatchError({
    message: `${error.message} The parameters came from the chain's latest block, fetched because no \`blockData\` was passed; to check this transaction, pass \`blockData\` from a block of its own ledger version.`,
  });

/**
 * Builds a validation service for one ledger version from that version's well-formedness check.
 *
 * @param check The ledger version's well-formedness check.
 * @param readParameters Reads block data's parameters as that ledger version's, refusing another's.
 * @param deps The network, clock, and the block-data fetcher that decodes at the same ledger version.
 * @returns A validator for that ledger version, ready to register in {@link ValidationServices}.
 */
export const makeValidationServiceEffect = <TTransaction, TParameters, TOwnParameters>(
  check: WellFormedCheck<TTransaction, TOwnParameters>,
  readParameters: LedgerParametersReader<TParameters, TOwnParameters>,
  deps: ValidationServiceDependencies<TParameters>,
): ValidationServiceEffect<TTransaction, TParameters> => ({
  validateTx(tx, options) {
    const parametersOf = (blockData: BlockData<TParameters>) =>
      EitherOps.toEffect(readParameters(blockData.ledgerParameters));
    const parameters: Effect.Effect<TOwnParameters, ValidationFetchError | LedgerParametersMismatchError> =
      options.blockData
        ? parametersOf(options.blockData)
        : pipe(
            Effect.tryPromise({
              try: () => deps.fetchBlockData(),
              catch: (cause) => new ValidationFetchError({ cause }),
            }),
            Effect.flatMap((blockData) => Effect.mapError(parametersOf(blockData), fetchedFromLatestBlock)),
          );

    return pipe(
      parameters,
      Effect.flatMap((ledgerParameters) =>
        Effect.try({
          try: () =>
            check(tx, {
              networkId: deps.networkId,
              ledgerParameters,
              flags: options.flags,
              now: deps.clock.now(),
            }),
          catch: (cause) => new WellFormedError({ cause }),
        }),
      ),
    );
  },
});

/** Adapts a version-routed validation service to the promise-facing surface the facade exposes. */
export const wrapVersionedValidationService = <TTransaction, TParameters>(
  effectService: VersionedValidationServiceEffect<TTransaction, TParameters>,
): VersionedValidationService<TTransaction, TParameters> => ({
  validateTx: (tx, protocolVersion, options) =>
    runPromiseThrowingFailure(effectService.validateTx(tx, protocolVersion, options)),
});
