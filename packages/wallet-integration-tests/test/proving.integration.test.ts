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
  type V9ProvingServiceEffect,
  makeV8ServerProvingServiceEffect,
  makeV10ServerProvingServiceEffect,
  makeV9WasmProvingServiceEffect,
  fromV9ProvingProvider,
  makeV9ServerProvingServiceEffect,
  ProvingError,
} from '@midnightntwrk/wallet-sdk-capabilities/proving';
import { HttpProverClient, WasmProver } from '@midnightntwrk/wallet-sdk-prover-client/effect';
import { NetworkId } from '@midnightntwrk/wallet-sdk-abstractions';
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { Effect, Either, Schedule, Duration, type Scope, pipe } from 'effect';
import { GenericContainer, Wait } from 'testcontainers';
import { describe, expect, it, vi } from 'vitest';
import { getNonDustImbalance } from './utils.js';

/** The proof server from `forks.v9` up to `forks.v10`, which every ledger-v9 case here proves at. */
const V9_PROOF_SERVER_IMAGE: string = 'ghcr.io/midnight-ntwrk/proof-server:9.0.2';
/** The proof server below `forks.v9`: no image serves both sides, so the ledger-v8 case needs its own. */
const V8_PROOF_SERVER_IMAGE: string = 'ghcr.io/midnight-ntwrk/proof-server:8.1.0';
/**
 * The proof server from `forks.v10`. It reads only ledger-v10's framing of a preimage, which ledger-v9's proof server
 * refuses in turn, so the ledger-v10 case needs its own too.
 */
const V10_PROOF_SERVER_IMAGE: string = 'ghcr.io/midnight-ntwrk/proof-server:10.0.0-rc.1';
const PROOF_SERVER_PORT: number = 6300;

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const shieldedTokenType = ledgerV9.shieldedToken().raw;

const makeTransaction = () => {
  const seed = Buffer.alloc(32, 0);
  const recipient = ledgerV9.ZswapSecretKeys.fromSeed(seed);
  const amount = 42n;
  const coin = ledgerV9.createShieldedCoinInfo(shieldedTokenType, amount);
  const output = ledgerV9.ZswapOutput.new(coin, 0, recipient.coinPublicKey, recipient.encryptionPublicKey);
  const offer = ledgerV9.ZswapOffer.fromOutput(output, shieldedTokenType, amount);
  return ledgerV9.Transaction.fromParts(NetworkId.NetworkId.Undeployed, offer);
};

const proofServerContainerResource = Effect.acquireRelease(
  Effect.tryPromise({
    try: async () => {
      return await new GenericContainer(V9_PROOF_SERVER_IMAGE)
        .withExposedPorts(PROOF_SERVER_PORT)
        .withWaitStrategy(Wait.forListeningPorts())
        .withStartupTimeout(120_000)
        .withReuse()
        .start();
    },
    catch: (error) => Effect.fail(error),
  }),
  (container) => Effect.promise(async () => await container.stop()),
).pipe(
  Effect.map((proofServerContainer) => {
    const proofServerPort = proofServerContainer.getMappedPort(PROOF_SERVER_PORT);
    return new URL(`http://localhost:${proofServerPort}`);
  }),
  Effect.retry(Schedule.spaced(Duration.millis(10))),
);

function runInterfaceTests<T extends V9ProvingServiceEffect>(
  implName: string,
  makeService: () => Effect.Effect<T, unknown, Scope.Scope>,
) {
  describe(`${implName} implementation of ProvingServiceEffect`, () => {
    const testUnprovenTx = makeTransaction();

    it('does transform unproven transaction into final, proven transaction', async () => {
      const finalTx = await Effect.gen(function* () {
        const service = yield* makeService();
        const provenTx = yield* service.prove(testUnprovenTx);
        return provenTx.bind();
      }).pipe(Effect.scoped, Effect.runPromise);

      expect(finalTx).toBeInstanceOf(ledgerV9.Transaction);
      expect(getNonDustImbalance(finalTx.imbalances(0), shieldedTokenType)).toEqual(-42n);
    });
  });
}

runInterfaceTests('Wasm Proving', () => Effect.succeed(makeV9WasmProvingServiceEffect()));

runInterfaceTests('Custom Wasm Prover', () =>
  pipe(
    WasmProver.create({ keyMaterialProvider: WasmProver.makeDefaultKeyMaterialProvider() }),
    Effect.map((service) => service.asProvingProvider()),
    Effect.map((provider) => fromV9ProvingProvider(provider)),
  ),
);

runInterfaceTests('Server Proving', () =>
  pipe(
    proofServerContainerResource,
    Effect.map((provingServerUrl) =>
      makeV9ServerProvingServiceEffect({
        provingServerUrl,
      }),
    ),
  ),
);

runInterfaceTests('Custom Server Prover', () =>
  pipe(
    proofServerContainerResource,
    Effect.flatMap((provingServerUrl) =>
      HttpProverClient.create({
        url: provingServerUrl,
      }),
    ),
    Effect.map((client) => client.asProvingProvider()),
    Effect.map((provider) => fromV9ProvingProvider(provider)),
  ),
);

describe('Server Proving Service', () => {
  const testUnprovenTx = makeTransaction();

  it('does fail with proving error instance when proving fails (e.g. due to misconfiguration)', async () => {
    const result = await Effect.gen(function* () {
      const misconfiguredService = makeV9ServerProvingServiceEffect({
        provingServerUrl: new URL('http://localhost:12345'), // Invalid URL to simulate misconfiguration
      });
      return yield* misconfiguredService.prove(testUnprovenTx);
    }).pipe(Effect.scoped, Effect.either, Effect.runPromise);

    Either.match(result, {
      onRight: (result) => {
        throw new Error(`Unexpected success: ${result.toString()}`);
      },
      onLeft: (error) => {
        expect(error).toBeInstanceOf(ProvingError);
      },
    });
  });

  it('does fail with proving error instance when proving fails (e.g. due to connection error)', async () => {
    const result = await Effect.gen(function* () {
      const provingServerUrl = yield* proofServerContainerResource.pipe(Effect.scoped); //This makes the container stop immediately
      const misconfiguredService = makeV9ServerProvingServiceEffect({
        provingServerUrl,
      });
      return yield* misconfiguredService.prove(testUnprovenTx);
    }).pipe(Effect.either, Effect.runPromise);

    Either.match(result, {
      onRight: (result) => {
        throw new Error(`Unexpected success: ${result.toString()}`);
      },
      onLeft: (error) => {
        expect(error).toBeInstanceOf(ProvingError);
      },
    });
  });
});

/**
 * Proving a transaction of the epoch before the boundary, at the proof server of that epoch.
 *
 * @remarks
 *   The other end of the routing the SDK already did: the ledger-v8 backend is not a variation on the current one, it is
 *   a different ledger version driving the proof, and no proof server serves both sides. What is checked here is the
 *   only thing that finally settles it — ledger-v8 accepting, under a strictness that verifies native proofs, what the
 *   ledger-v8 prover produced.
 */
describe('Ledger-v8 Server Proving', () => {
  const v8ProofServer = Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new GenericContainer(V8_PROOF_SERVER_IMAGE)
          .withExposedPorts(PROOF_SERVER_PORT)
          .withWaitStrategy(Wait.forListeningPorts())
          .withStartupTimeout(120_000)
          .withReuse()
          .start(),
      catch: (error) => Effect.fail(error),
    }),
    (container) => Effect.promise(() => container.stop()),
  ).pipe(
    Effect.map((container) => new URL(`http://localhost:${container.getMappedPort(PROOF_SERVER_PORT)}`)),
    Effect.retry(Schedule.spaced(Duration.millis(10))),
  );

  const aV8Transaction = (): ledgerV8.UnprovenTransaction => {
    const recipient = ledgerV8.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 0));
    const v8ShieldedTokenType = ledgerV8.shieldedToken().raw;
    const coin = ledgerV8.createShieldedCoinInfo(v8ShieldedTokenType, 42n);
    const output = ledgerV8.ZswapOutput.new(coin, 0, recipient.coinPublicKey, recipient.encryptionPublicKey);
    const offer = ledgerV8.ZswapOffer.fromOutput(output, v8ShieldedTokenType, 42n);
    return ledgerV8.Transaction.fromParts(NetworkId.NetworkId.Undeployed, offer);
  };

  it('proves a ledger-v8 transaction at a ledger-v8 proof server, and ledger-v8 verifies the proof', async () => {
    const proven = await Effect.gen(function* () {
      const provingServerUrl = yield* v8ProofServer;
      return yield* makeV8ServerProvingServiceEffect({ provingServerUrl }).prove(aV8Transaction());
    }).pipe(Effect.scoped, Effect.runPromise);

    expect(proven).toBeInstanceOf(ledgerV8.Transaction);

    const strictness = new ledgerV8.WellFormedStrictness();
    strictness.enforceBalancing = false;
    strictness.verifyNativeProofs = true;
    strictness.verifyContractProofs = false;
    strictness.enforceLimits = false;
    strictness.verifySignatures = false;
    expect(() =>
      proven.wellFormed(ledgerV8.LedgerState.blank(NetworkId.NetworkId.Undeployed), strictness, new Date(0)),
    ).not.toThrow();
  });
});

/**
 * Proving a transaction of the epoch from `forks.v10`, at the proof server of that epoch.
 *
 * @remarks
 *   The ledger-v10 backend frames its requests with ledger-v10, whose preimages carry a tag of their own; a framing the
 *   server did not expect is refused rather than misproved, so the request reaching the prover at all is half of what
 *   this checks. The other half is ledger-v10 accepting, under a strictness that verifies native proofs, what came
 *   back.
 */
describe('Ledger-v10 Server Proving', () => {
  const v10ProofServer = Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new GenericContainer(V10_PROOF_SERVER_IMAGE)
          .withExposedPorts(PROOF_SERVER_PORT)
          .withWaitStrategy(Wait.forListeningPorts())
          .withStartupTimeout(120_000)
          .withReuse()
          .start(),
      catch: (error) => Effect.fail(error),
    }),
    (container) => Effect.promise(() => container.stop()),
  ).pipe(
    Effect.map((container) => new URL(`http://localhost:${container.getMappedPort(PROOF_SERVER_PORT)}`)),
    Effect.retry(Schedule.spaced(Duration.millis(10))),
  );

  const aV10Transaction = (): ledgerV10.UnprovenTransaction => {
    const recipient = ledgerV10.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 0));
    const v10ShieldedTokenType = ledgerV10.shieldedToken().raw;
    const coin = ledgerV10.createShieldedCoinInfo(v10ShieldedTokenType, 42n);
    const output = ledgerV10.ZswapOutput.new(coin, 0, recipient.coinPublicKey, recipient.encryptionPublicKey);
    const offer = ledgerV10.ZswapOffer.fromOutput(output, v10ShieldedTokenType, 42n);
    return ledgerV10.Transaction.fromParts(NetworkId.NetworkId.Undeployed, offer);
  };

  it('proves a ledger-v10 transaction at a ledger-v10 proof server, and ledger-v10 verifies the proof', async () => {
    const proven = await Effect.gen(function* () {
      const provingServerUrl = yield* v10ProofServer;
      return yield* makeV10ServerProvingServiceEffect({ provingServerUrl }).prove(aV10Transaction());
    }).pipe(Effect.scoped, Effect.runPromise);

    expect(proven).toBeInstanceOf(ledgerV10.Transaction);

    const strictness = new ledgerV10.WellFormedStrictness();
    strictness.enforceBalancing = false;
    strictness.verifyNativeProofs = true;
    strictness.verifyContractProofs = false;
    strictness.enforceLimits = false;
    strictness.verifySignatures = false;
    expect(() =>
      proven.wellFormed(ledgerV10.LedgerState.blank(NetworkId.NetworkId.Undeployed), strictness, new Date(0)),
    ).not.toThrow();
  });
});
