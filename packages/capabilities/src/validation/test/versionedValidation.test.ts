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
 * Which validator answers for a transaction, on an SDK that runs a ledger version in each epoch of a fork schedule.
 *
 * @remarks
 *   Observed through real ledgers rather than labels, because the fact under test is that they cannot read each other: a
 *   ledger-v8 transaction handed to ledger-v9's `wellFormed` fails, and so does a ledger-v9 one handed to ledger-v10's.
 *   A pass therefore proves the routing as surely as a failure does — nothing but the right validator can produce one.
 */
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Cause, Effect, Either, Exit, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { blockDataFrom, defaultLedgerParametersCodecs } from '../blockData.js';
import {
  UnsupportedValidationVersionError,
  WellFormedError,
  type AnyLedgerParameters,
  type BlockData,
} from '../validationService.js';
import { makeDefaultVersionedValidationServiceEffect } from '../versionedValidation.js';

const NETWORK_ID = NetworkId.NetworkId.Undeployed;
const NOW = new Date(1_752_487_200_000);

const FORK = ProtocolVersion.ProtocolVersion(2_000_000n);
const V10_FORK = ProtocolVersion.ProtocolVersion(3_000_000n);
const FORKS: ProtocolVersion.ForkSchedule = { v9: FORK, v10: V10_FORK };
const V8_VERSION = ProtocolVersion.ProtocolVersion(1n);

const NO_STRICTNESS = { enforceBalancing: false, verifySignatures: false, enforceLimits: false } as const;

/** A block as the indexer serves it, at `protocolVersion`, carrying the parameters of the matching ledger version. */
const blockAt = (protocolVersion: bigint, hex: string) => ({
  hash: '00'.repeat(32),
  height: 7,
  protocolVersion: Number(protocolVersion),
  ledgerParameters: hex,
  timestamp: NOW.getTime(),
});

const v8Hex = () => Buffer.from(ledgerV8.LedgerParameters.initialParameters().serialize()).toString('hex');
const v9Hex = () => Buffer.from(ledgerV9.LedgerParameters.initialParameters().serialize()).toString('hex');
const v10Hex = () => Buffer.from(ledgerV10.LedgerParameters.initialParameters().serialize()).toString('hex');

/** Reads a block the way the SDK's own fetcher does: with the codecs split at the same fork schedule. */
const blockDataAt = (protocolVersion: bigint, hex: string): BlockData<AnyLedgerParameters> =>
  Either.getOrThrow(blockDataFrom(defaultLedgerParametersCodecs(FORKS), blockAt(protocolVersion, hex)));

const validatorOn = (forks: ProtocolVersion.ForkSchedule, blockData: BlockData<AnyLedgerParameters>) =>
  makeDefaultVersionedValidationServiceEffect(
    {
      fetchBlockData: () => Promise.resolve(blockData),
      networkId: NETWORK_ID,
      clock: { now: () => NOW },
    },
    forks,
  );

const validator = (blockData: BlockData<AnyLedgerParameters>) => validatorOn(FORKS, blockData);

const failureOf = async <A, E>(effect: Effect.Effect<A, E>): Promise<E> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) throw new Error('expected the effect to fail');
  return Option.getOrThrow(Cause.failureOption(exit.cause));
};

describe('Validating at the version a transaction was authored for, in every epoch', () => {
  it('checks a transaction authored before the v9 fork with the ledger-v8', async () => {
    const routed = validator(blockDataAt(1n, v8Hex()));

    await expect(
      Effect.runPromise(
        routed.validateTx(ledgerV8.Transaction.fromParts(NETWORK_ID), V8_VERSION, { flags: NO_STRICTNESS }),
      ),
    ).resolves.toBeUndefined();
  });

  it('checks a transaction authored from the v9 fork with the ledger-v9', async () => {
    const routed = validator(blockDataAt(FORK, v9Hex()));

    await expect(
      Effect.runPromise(routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), FORK, { flags: NO_STRICTNESS })),
    ).resolves.toBeUndefined();
  });

  it('checks a transaction authored from the v10 fork with the ledger-v10', async () => {
    const routed = validator(blockDataAt(V10_FORK, v10Hex()));

    await expect(
      Effect.runPromise(
        routed.validateTx(ledgerV10.Transaction.fromParts(NETWORK_ID), V10_FORK, { flags: NO_STRICTNESS }),
      ),
    ).resolves.toBeUndefined();
  });

  it('refuses a ledger-v9 transaction offered at a ledger-v10 version, rather than checking it with the wrong ledger', async () => {
    const routed = validator(blockDataAt(V10_FORK, v10Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), V10_FORK, { flags: NO_STRICTNESS }),
    );

    expect(error).toBeInstanceOf(WellFormedError);
  });

  it('refuses a ledger-v10 transaction offered at a ledger-v9 version, symmetrically', async () => {
    const routed = validator(blockDataAt(FORK, v9Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV10.Transaction.fromParts(NETWORK_ID), FORK, { flags: NO_STRICTNESS }),
    );

    expect(error).toBeInstanceOf(WellFormedError);
  });

  it('refuses a ledger-v8 transaction offered at a ledger-v9 version, rather than checking it with the wrong ledger', async () => {
    // The routing is on the transaction's own stamp, so this is a caller claiming the wrong epoch for its bytes. The
    // ledger-v9's `wellFormed` cannot read them, and says so.
    const routed = validator(blockDataAt(FORK, v9Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV8.Transaction.fromParts(NETWORK_ID), FORK, { flags: NO_STRICTNESS }),
    );

    expect(error).toBeInstanceOf(WellFormedError);
  });

  it('refuses a ledger-v9 transaction offered at a ledger-v8 version, symmetrically', async () => {
    const routed = validator(blockDataAt(1n, v8Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), V8_VERSION, { flags: NO_STRICTNESS }),
    );

    expect(error).toBeInstanceOf(WellFormedError);
  });

  it('registers no ledger-v8 epoch when the chain has none below forks.v9', async () => {
    // With forks.v9 at the minimum supported version there is no ledger-v8 range at all, so ledger-v9 answers from the
    // start, and a ledger-v9 transaction stamped there is checked rather than refused.
    const routed = validatorOn({ v9: ProtocolVersion.MinSupportedVersion, v10: V10_FORK }, blockDataAt(FORK, v9Hex()));

    await expect(
      Effect.runPromise(
        routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), V8_VERSION, { flags: NO_STRICTNESS }),
      ),
    ).resolves.toBeUndefined();
  });

  it('registers no ledger-v9 epoch for a chain that hands over from ledger-v8 straight to ledger-v10', async () => {
    const routed = validatorOn({ v9: V10_FORK, v10: V10_FORK }, blockDataAt(V10_FORK, v10Hex()));

    await expect(
      Effect.runPromise(
        routed.validateTx(ledgerV10.Transaction.fromParts(NETWORK_ID), V10_FORK, { flags: NO_STRICTNESS }),
      ),
    ).resolves.toBeUndefined();
  });

  it('registers only ledger-v10 for a chain that runs ledger-v10 from the minimum supported version', async () => {
    const routed = validatorOn(
      { v9: ProtocolVersion.MinSupportedVersion, v10: ProtocolVersion.MinSupportedVersion },
      blockDataAt(V10_FORK, v10Hex()),
    );

    await expect(
      Effect.runPromise(
        routed.validateTx(ledgerV10.Transaction.fromParts(NETWORK_ID), V8_VERSION, { flags: NO_STRICTNESS }),
      ),
    ).resolves.toBeUndefined();
  });

  it('names the version when nothing is registered for it at all', async () => {
    const routed = validator(blockDataAt(FORK, v9Hex()));

    const belowMinimum = ProtocolVersion.ProtocolVersion(-1n);
    const error = await failureOf(
      routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), belowMinimum, { flags: NO_STRICTNESS }),
    );

    expect(error).toBeInstanceOf(UnsupportedValidationVersionError);
  });
});

describe("Refusing block data another ledger version's parameters were decoded at", () => {
  // Both ledger versions declare `LedgerParameters` identically, so nothing in the types keeps one version's out of the
  // other's validator. The validator has to look, and say which ledger version it was handed, rather than let the
  // parameters reach a ledger state that cannot hold them and report the transaction as malformed.
  const MISMATCH = '@midnightntwrk/wallet-sdk-capabilities/validation/validationService/LedgerParametersMismatchError';

  it("refuses ledger-v8's parameters for a transaction ledger-v9 checks", async () => {
    const routed = validator(blockDataAt(FORK, v9Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), FORK, {
        flags: NO_STRICTNESS,
        blockData: blockDataAt(1n, v8Hex()),
      }),
    );

    expect(error).toMatchObject({ _tag: MISMATCH });
    // The caller chose this block, so the refusal neither blames the chain's latest one nor advises passing one.
    expect(error.message).not.toContain("the chain's latest block");
    expect(error.message).not.toContain('pass `blockData`');
  });

  it("refuses ledger-v9's parameters for a transaction ledger-v10 checks", async () => {
    // The two encode their parameters identically, so only the class the codec chose tells them apart.
    const routed = validator(blockDataAt(V10_FORK, v10Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV10.Transaction.fromParts(NETWORK_ID), V10_FORK, {
        flags: NO_STRICTNESS,
        blockData: blockDataAt(FORK, v9Hex()),
      }),
    );

    expect(error).toMatchObject({ _tag: MISMATCH });
  });

  it("refuses ledger-v10's parameters for a transaction ledger-v9 checks, symmetrically", async () => {
    const routed = validator(blockDataAt(FORK, v9Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), FORK, {
        flags: NO_STRICTNESS,
        blockData: blockDataAt(V10_FORK, v10Hex()),
      }),
    );

    expect(error).toMatchObject({ _tag: MISMATCH });
  });

  it("refuses ledger-v9's parameters for a transaction ledger-v8 checks, symmetrically", async () => {
    const routed = validator(blockDataAt(1n, v8Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV8.Transaction.fromParts(NETWORK_ID), V8_VERSION, {
        flags: NO_STRICTNESS,
        blockData: blockDataAt(FORK, v9Hex()),
      }),
    );

    expect(error).toMatchObject({ _tag: MISMATCH });
    expect(error.message).not.toContain("the chain's latest block");
    expect(error.message).not.toContain('pass `blockData`');
  });

  it("refuses a ledger-v8 transaction once the chain's latest block is ledger-v9's, saying the block was fetched rather than given", async () => {
    // With no `blockData` the validator fetches the chain's latest block. Past the boundary its parameters are
    // ledger-v9's, while the transaction is still routed by its own stamp to ledger-v8's validator, which cannot check
    // against them. The caller handed it nothing, so the refusal has to say where the parameters came from.
    const routed = validator(blockDataAt(FORK, v9Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV8.Transaction.fromParts(NETWORK_ID), V8_VERSION, { flags: NO_STRICTNESS }),
    );

    expect(error).toMatchObject({ _tag: MISMATCH });
    expect(error.message).toContain("the chain's latest block");
    expect(error.message).toContain('pass `blockData`');
  });

  it("refuses a ledger-v9 transaction while the chain's latest block is ledger-v8's, symmetrically", async () => {
    const routed = validator(blockDataAt(1n, v8Hex()));

    const error = await failureOf(
      routed.validateTx(ledgerV9.Transaction.fromParts(NETWORK_ID), FORK, { flags: NO_STRICTNESS }),
    );

    expect(error).toMatchObject({ _tag: MISMATCH });
    expect(error.message).toContain("the chain's latest block");
    expect(error.message).toContain('pass `blockData`');
  });
});
