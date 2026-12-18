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
 * The fork harness: one simulated chain that crosses both hard forks, from ledger-v8 through ledger-v9 to ledger-v10.
 *
 * A `ForkSimulator` drives a ledger-v8 chain up to the v9 fork block, stamps that block with the v9 fork's protocol
 * version — the signal a wallet's V1 variant migrates on — and then constructs a ledger-v9 chain whose block numbering
 * continues from that point. The ledger-v9 chain repeats the move at the v10 fork block, handing over to a ledger-v10
 * chain the same way.
 *
 * Each boundary height deliberately exists on both of its chains: the earlier chain's block at the fork height is a
 * block in its own format bearing the next version's tag (which a wallet observes but does not apply), and the next
 * chain's genesis is the same height re-delivered in the next format. That mirrors how a wallet re-fetches the boundary
 * with the new codec.
 *
 * How state crosses each boundary is a seam — that fork's `translator`, which converts the earlier chain's own ledger
 * into the next ledger version's form. A real translation links both ledgers at once behind a WASM boundary, so the
 * seam is stated in serialized bytes and as an `Effect`; these tests supply it themselves, which is what pins the
 * seam's shape independently of the artifact. The real v8-to-v9 translation in that slot is
 * `forkStateTranslation.integration.test.ts`.
 *
 * Every version here is arbitrary and test-supplied: the real fork versions are not final and must never be hardcoded.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Cause, Duration, Effect, Exit, Fiber, Option, pipe, type Array as Arr } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  ForkSimulator,
  LedgerTranslationError,
  V10,
  V8,
  V9,
  translatorFromAsync,
  unavailableTranslator,
  type LedgerStateTranslator,
} from '../index.js';

const networkId = NetworkId.NetworkId.Undeployed;

const v8Version = ProtocolVersion.ProtocolVersion(3n);
const v9ForkVersion = ProtocolVersion.ProtocolVersion(4242n);
const v10ForkVersion = ProtocolVersion.ProtocolVersion(5353n);
const v9ForkBlock = 3n;
const v10ForkBlock = 6n;

const seed = (fill: number): Buffer => Buffer.alloc(32, fill);

const v8Keys = ledgerV8.ZswapSecretKeys.fromSeed(seed(1));
const v8TokenType = ledgerV8.shieldedToken().raw;

/**
 * A translator that ignores its input and yields the given bytes.
 *
 * Stands in for the real WASM translation, which these tests deliberately do not use: it needs a built artifact, and
 * what is under test here is the harness around the seam rather than the translation itself. That lives in
 * `forkStateTranslation.integration.test.ts`.
 */
const translatorYielding =
  (bytes: Uint8Array, observe: (input: Uint8Array) => void = () => {}): LedgerStateTranslator =>
  (input) => {
    observe(input);
    return Effect.succeed(bytes);
  };

/** The ledger-v9 starting state for tests that only care about the harness, not about what crossed. */
const blankV9 = (): LedgerStateTranslator => translatorYielding(ledgerV9.LedgerState.blank(networkId).serialize());

/** The ledger-v10 starting state for tests that only care about the harness, not about what crossed. */
const blankV10 = (): LedgerStateTranslator => translatorYielding(ledgerV10.LedgerState.blank(networkId).serialize());

/** Both forks at their test heights and versions, each with the given translator or a blank one. */
const forksWith = (
  translators: { readonly v9?: LedgerStateTranslator; readonly v10?: LedgerStateTranslator } = {},
) => ({
  v9: { block: v9ForkBlock, version: v9ForkVersion, translator: translators.v9 ?? blankV9() },
  v10: { block: v10ForkBlock, version: v10ForkVersion, translator: translators.v10 ?? blankV10() },
});

/**
 * A ledger state a blank one is not: one shielded mint, read off a throwaway chain of that ledger version.
 *
 * A chain built from a translation already opens on a blank ledger, so only a state that differs from blank shows the
 * translated one was installed rather than discarded.
 */
const mintedV9Ledger = (): Effect.Effect<Uint8Array> =>
  Effect.gen(function* () {
    const chain = yield* V9.Simulator.init({
      networkId,
      genesisMints: [
        {
          type: 'shielded',
          tokenType: ledgerV9.shieldedToken().raw,
          amount: 1_000n,
          recipient: ledgerV9.ZswapSecretKeys.fromSeed(seed(2)),
        },
      ],
    });
    return yield* chain.query((state) => state.ledger.serialize());
  }).pipe(Effect.scoped);

/** The ledger-v10 counterpart of {@link mintedV9Ledger}. */
const mintedV10Ledger = (): Effect.Effect<Uint8Array> =>
  Effect.gen(function* () {
    const chain = yield* V10.Simulator.init({
      networkId,
      genesisMints: [
        {
          type: 'shielded',
          tokenType: ledgerV10.shieldedToken().raw,
          amount: 1_000n,
          recipient: ledgerV10.ZswapSecretKeys.fromSeed(seed(2)),
        },
      ],
    });
    return yield* chain.query((state) => state.ledger.serialize());
  }).pipe(Effect.scoped);

/** Ledger-v8 genesis funding, so the ledger-v8 chain can do real work before the boundary. */
const v8GenesisMints: Arr.NonEmptyArray<V8.GenesisMint> = [
  { type: 'shielded', tokenType: v8TokenType, amount: 1_000_000n, recipient: v8Keys },
];

const v8Transfer = () => {
  const coin = ledgerV8.createShieldedCoinInfo(v8TokenType, 100n);
  const output = ledgerV8.ZswapOutput.new(coin, 0, v8Keys.coinPublicKey, v8Keys.encryptionPublicKey);
  const offer = ledgerV8.ZswapOffer.fromOutput<ledgerV8.PreProof>(output, v8TokenType, 100n);
  return ledgerV8.Transaction.fromParts(networkId, offer).eraseProofs();
};

const baseConfig = {
  networkId,
  v8Version,
  v8GenesisMints: v8GenesisMints,
  v8BlockProducer: V8.immediateBlockProducer(undefined, V8.genesisStrictness),
  v9BlockProducer: V9.immediateBlockProducer(undefined, V9.genesisStrictness),
  v10BlockProducer: V10.immediateBlockProducer(undefined, V10.genesisStrictness),
};

describe('ForkSimulator', () => {
  it('runs the ledger-v8 chain on the ledger-v8 simulator at the ledger-v8 version', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const block = yield* fork.v8.produceEmptyBlock();
      const state = yield* fork.v8.getLatestState();

      expect(block.number).toBe(1n);
      expect(block.protocolVersion).toBe(v8Version);
      expect(state.ledger).toBeInstanceOf(ledgerV8.LedgerState);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('has no ledger-v9 chain before the v9 fork block is reached', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      // Drive the ledger-v8 chain to one block short of the boundary.
      yield* fork.v8.produceEmptyBlock();
      yield* fork.v8.produceEmptyBlock();

      const state = yield* fork.v8.getLatestState();
      expect(V8.getCurrentBlockNumber(state)).toBe(v9ForkBlock - 1n);
      expect(state.blocks.map((block) => block.protocolVersion)).toEqual([v8Version, v8Version, v8Version]);
      expect(Option.isNone(yield* fork.v9())).toBe(true);
      expect(Option.isNone(yield* fork.v10())).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('stamps the v9 fork version on the ledger-v8 chain at the v9 fork block — the migration signal', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      yield* fork.advanceToFork('v9');
      const state = yield* fork.v8.getLatestState();

      expect(V8.getBlockByNumber(state, v9ForkBlock)?.protocolVersion).toBe(v9ForkVersion);
      expect(V8.getBlockByNumber(state, v9ForkBlock - 1n)?.protocolVersion).toBe(v8Version);
      expect(state.protocolVersion).toBe(v9ForkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('constructs the ledger-v9 chain once the ledger-v8 chain reaches the v9 fork block', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const v9Chain = yield* fork.advanceToFork('v9');
      const v9Published = yield* fork.v9();

      expect(Option.isSome(v9Published)).toBe(true);
      expect(Option.getOrThrow(v9Published)).toBe(v9Chain);
      const state = yield* v9Chain.getLatestState();
      expect(state.ledger).toBeInstanceOf(ledgerV9.LedgerState);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('continues ledger-v9 block numbering from the v9 fork block', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const v9Chain = yield* fork.advanceToFork('v9');
      const atFork = yield* v9Chain.getLatestState();
      const next = yield* v9Chain.produceEmptyBlock();

      // The boundary height is re-delivered with ledger-v9 content.
      expect(V9.getCurrentBlockNumber(atFork)).toBe(v9ForkBlock);
      expect(V9.getLastBlock(atFork).protocolVersion).toBe(v9ForkVersion);
      expect(atFork.protocolVersion).toBe(v9ForkVersion);
      expect(next.number).toBe(v9ForkBlock + 1n);
      expect(next.protocolVersion).toBe(v9ForkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it("carries the ledger-v8 chain's own transactions up to the boundary", async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const txBlock = yield* fork.v8.submitTransaction(v8Transfer());
      const v9Chain = yield* fork.advanceToFork('v9');

      expect(txBlock.number).toBe(1n);
      expect(txBlock.protocolVersion).toBe(v8Version);
      expect(txBlock.transactions.length).toBeGreaterThan(0);
      const preState = yield* fork.v8.getLatestState();
      expect(V8.getCurrentBlockNumber(preState)).toBe(v9ForkBlock);
      expect(V9.getCurrentBlockNumber(yield* v9Chain.getLatestState())).toBe(v9ForkBlock);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('resolves awaitV9 when transaction-driven production reaches the v9 fork block', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const waiting = yield* Effect.fork(fork.awaitV9());

      // Every submitted transfer produces one block; three of them reach the boundary.
      yield* fork.v8.submitTransaction(v8Transfer());
      yield* fork.v8.submitTransaction(v8Transfer());
      yield* fork.v8.submitTransaction(v8Transfer());

      const v9Chain = yield* Fiber.join(waiting);
      const state = yield* v9Chain.getLatestState();

      expect(Option.getOrThrow(yield* fork.v9())).toBe(v9Chain);
      expect(V9.getCurrentBlockNumber(state)).toBe(v9ForkBlock);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('has no ledger-v10 chain before the v10 fork block is reached', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const v9Chain = yield* fork.advanceToFork('v9');
      // Drive the ledger-v9 chain to one block short of the v10 boundary.
      yield* v9Chain.produceEmptyBlock();
      yield* v9Chain.produceEmptyBlock();

      const state = yield* v9Chain.getLatestState();
      expect(V9.getCurrentBlockNumber(state)).toBe(v10ForkBlock - 1n);
      expect(state.protocolVersion).toBe(v9ForkVersion);
      expect(Option.isNone(yield* fork.v10())).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('stamps the v10 fork version on the ledger-v9 chain at the v10 fork block — the migration signal', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      yield* fork.advanceToFork('v10');
      const state = yield* Option.getOrThrow(yield* fork.v9()).getLatestState();

      expect(V9.getBlockByNumber(state, v10ForkBlock)?.protocolVersion).toBe(v10ForkVersion);
      expect(V9.getBlockByNumber(state, v10ForkBlock - 1n)?.protocolVersion).toBe(v9ForkVersion);
      expect(state.protocolVersion).toBe(v10ForkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('constructs the ledger-v10 chain once the ledger-v9 chain reaches the v10 fork block', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const v10Chain = yield* fork.advanceToFork('v10');
      const v10Published = yield* fork.v10();

      expect(Option.getOrThrow(v10Published)).toBe(v10Chain);
      const state = yield* v10Chain.getLatestState();
      expect(state.ledger).toBeInstanceOf(ledgerV10.LedgerState);
    }).pipe(Effect.scoped, Effect.runPromise));

  // Advancing to the v10 fork from a fresh chain crosses the v9 fork on the way, so both later chains exist afterwards.
  it('crosses the v9 fork on the way to the v10 fork', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      yield* fork.advanceToFork('v10');

      expect(V8.getCurrentBlockNumber(yield* fork.v8.getLatestState())).toBe(v9ForkBlock);
      expect(V9.getCurrentBlockNumber(yield* Option.getOrThrow(yield* fork.v9()).getLatestState())).toBe(v10ForkBlock);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('continues ledger-v10 block numbering from the v10 fork block', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const v10Chain = yield* fork.advanceToFork('v10');
      const atFork = yield* v10Chain.getLatestState();
      const next = yield* v10Chain.produceEmptyBlock();

      // The boundary height is re-delivered with ledger-v10 content.
      expect(V10.getCurrentBlockNumber(atFork)).toBe(v10ForkBlock);
      expect(V10.getLastBlock(atFork).protocolVersion).toBe(v10ForkVersion);
      expect(atFork.protocolVersion).toBe(v10ForkVersion);
      expect(next.number).toBe(v10ForkBlock + 1n);
      expect(next.protocolVersion).toBe(v10ForkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('resolves awaitV10 however the ledger-v9 chain is driven to the v10 fork block', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const waiting = yield* Effect.fork(fork.awaitV10());
      const v9Chain = yield* fork.advanceToFork('v9');
      yield* v9Chain.produceEmptyBlock();
      yield* v9Chain.produceEmptyBlock();
      yield* v9Chain.produceEmptyBlock();

      const v10Chain = yield* Fiber.join(waiting);

      expect(Option.getOrThrow(yield* fork.v10())).toBe(v10Chain);
      expect(V10.getCurrentBlockNumber(yield* v10Chain.getLatestState())).toBe(v10ForkBlock);
    }).pipe(Effect.scoped, Effect.runPromise));

  it.each([
    [1n, 2n, 3n],
    [7n, 9_999n, 10_000n],
    [0n, 1_234_567n, 2_000_000n],
  ])('plumbs arbitrary versions %s -> %s -> %s through all three chains', async (before, atV9, atV10) =>
    Effect.gen(function* () {
      const v8At = ProtocolVersion.ProtocolVersion(before);
      const v9At = ProtocolVersion.ProtocolVersion(atV9);
      const v10At = ProtocolVersion.ProtocolVersion(atV10);
      const forks = forksWith();
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        v8Version: v8At,
        forks: { v9: { ...forks.v9, version: v9At }, v10: { ...forks.v10, version: v10At } },
      });

      const v10Chain = yield* fork.advanceToFork('v10');
      const v8State = yield* fork.v8.getLatestState();
      const v9State = yield* Option.getOrThrow(yield* fork.v9()).getLatestState();
      const v10State = yield* v10Chain.getLatestState();

      expect(V8.getBlockByNumber(v8State, v9ForkBlock - 1n)?.protocolVersion).toBe(v8At);
      expect(V8.getBlockByNumber(v8State, v9ForkBlock)?.protocolVersion).toBe(v9At);
      expect(V9.getBlockByNumber(v9State, v10ForkBlock - 1n)?.protocolVersion).toBe(v9At);
      expect(V9.getBlockByNumber(v9State, v10ForkBlock)?.protocolVersion).toBe(v10At);
      expect(V10.getLastBlock(v10State).protocolVersion).toBe(v10At);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each([
    ['at', v9ForkBlock],
    ['below', v9ForkBlock - 1n],
  ])(
    'refuses a v10 fork block %s the v9 fork block, since the ledger-v9 chain would never reach it',
    async (_where, block) =>
      Effect.gen(function* () {
        const forks = forksWith();
        const exit = yield* Effect.exit(
          ForkSimulator.init({ ...baseConfig, forks: { ...forks, v10: { ...forks.v10, block } } }),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        const defect = Exit.isFailure(exit) ? Cause.dieOption(exit.cause) : Option.none();
        expect(String(Option.getOrThrow(defect))).toContain('forks.v10.block must be above forks.v9.block');
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  // The ledger-v8 chain opens with its genesis block at height 0, stamped with its own version, so a v9 fork at or below
  // that height could never stamp the migration signal on it.
  it.each([
    ['at', 0n],
    ['below', -1n],
  ])(
    'refuses a v9 fork block %s the ledger-v8 genesis block, which carries no migration signal',
    async (_where, block) =>
      Effect.gen(function* () {
        const forks = forksWith();
        const exit = yield* Effect.exit(
          ForkSimulator.init({ ...baseConfig, forks: { ...forks, v9: { ...forks.v9, block } } }),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        const defect = Exit.isFailure(exit) ? Cause.dieOption(exit.cause) : Option.none();
        expect(String(Option.getOrThrow(defect))).toContain('forks.v9.block must be above 0');
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each(['v9', 'v10'] as const)('surfaces a %s handover that dies, instead of never forking', async (dying) =>
    Effect.gen(function* () {
      // Each handover runs in a background fiber. If a defect there is not propagated to whoever is waiting for the
      // fork, the waiter blocks forever and a broken handover is indistinguishable from a slow one.
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({ [dying]: () => Effect.die(new Error('translator exploded')) }),
      });

      const exit = yield* Effect.exit(fork.advanceToFork(dying));

      expect(Exit.isFailure(exit)).toBe(true);
      const defect = Exit.isFailure(exit) ? Cause.dieOption(exit.cause) : Option.none();
      expect(Option.isSome(defect)).toBe(true);
      expect(Option.isNone(yield* fork.v10())).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('exposes the configured fork points', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      expect(fork.forks).toEqual({
        v9: { block: v9ForkBlock, version: v9ForkVersion },
        v10: { block: v10ForkBlock, version: v10ForkVersion },
      });
    }).pipe(Effect.scoped, Effect.runPromise));
});

/**
 * The state-translation handover: each later chain starts from the earlier chain's _own_ ledger state, converted to the
 * next ledger version's format, rather than from re-minted value.
 *
 * Each converter is a ledger-side state translation tool, reached across a WASM boundary — so the seam is stated in
 * serialized bytes, the only thing that crosses that boundary, and as an `Effect`, so that loading the tool and running
 * it to completion (it translates incrementally, under a cost budget per step) are the translator's business rather
 * than the harness's. Where no tool is wired up, tests supply the translation.
 */
describe('ForkSimulator state-translation handover', () => {
  it('hands the v9 translator the serialized ledger-v8', async () =>
    Effect.gen(function* () {
      const observed: Uint8Array[] = [];
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({
          v9: translatorYielding(ledgerV9.LedgerState.blank(networkId).serialize(), (input) => observed.push(input)),
        }),
      });

      yield* fork.advanceToFork('v9');
      const preState = yield* fork.v8.getLatestState();

      // Exactly the bytes of the ledger-v8 chain's ledger at the boundary — nothing reconstructed or approximated.
      expect(observed).toHaveLength(1);
      expect(observed[0]).toEqual(preState.ledger.serialize());
    }).pipe(Effect.scoped, Effect.runPromise));

  it('hands the v10 translator the serialized ledger-v9 at the v10 fork block', async () =>
    Effect.gen(function* () {
      const observed: Uint8Array[] = [];
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({
          v10: translatorYielding(ledgerV10.LedgerState.blank(networkId).serialize(), (input) => observed.push(input)),
        }),
      });

      yield* fork.advanceToFork('v10');
      const v9State = yield* Option.getOrThrow(yield* fork.v9()).getLatestState();

      expect(observed).toHaveLength(1);
      expect(observed[0]).toEqual(v9State.ledger.serialize());
    }).pipe(Effect.scoped, Effect.runPromise));

  it('starts the ledger-v9 chain from the translated state', async () =>
    Effect.gen(function* () {
      const translated = yield* mintedV9Ledger();
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({ v9: translatorYielding(translated) }),
      });

      const v9Chain = yield* fork.advanceToFork('v9');
      const state = yield* v9Chain.getLatestState();

      expect(translated).not.toEqual(ledgerV9.LedgerState.blank(networkId).serialize());
      expect(state.ledger.serialize()).toEqual(translated);
      // The boundary invariants hold on the translation path exactly as on the re-mint path.
      expect(V9.getCurrentBlockNumber(state)).toBe(v9ForkBlock);
      expect(V9.getLastBlock(state).protocolVersion).toBe(v9ForkVersion);
      expect(state.protocolVersion).toBe(v9ForkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('starts the ledger-v10 chain from the translated state', async () =>
    Effect.gen(function* () {
      const translated = yield* mintedV10Ledger();
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({ v10: translatorYielding(translated) }),
      });

      const v10Chain = yield* fork.advanceToFork('v10');
      const state = yield* v10Chain.getLatestState();

      expect(translated).not.toEqual(ledgerV10.LedgerState.blank(networkId).serialize());
      expect(state.ledger.serialize()).toEqual(translated);
      expect(V10.getCurrentBlockNumber(state)).toBe(v10ForkBlock);
      expect(state.protocolVersion).toBe(v10ForkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('supports a translator that completes asynchronously', async () =>
    Effect.gen(function* () {
      // The real translator loads WASM and runs an incremental loop; neither is instantaneous. Anything the Effect can
      // express must work, or the seam cannot hold the real tool.
      const translated = ledgerV9.LedgerState.blank(networkId);
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({
          v9: () =>
            pipe(
              Effect.yieldNow(),
              Effect.flatMap(() => Effect.promise(() => Promise.resolve(translated.serialize()))),
            ),
        }),
      });

      const v9Chain = yield* fork.advanceToFork('v9');
      const state = yield* v9Chain.getLatestState();

      expect(state.ledger.serialize()).toEqual(translated.serialize());
      expect(V9.getCurrentBlockNumber(state)).toBe(v9ForkBlock);
    }).pipe(Effect.scoped, Effect.runPromise));

  it.each(['v9', 'v10'] as const)('surfaces a failing %s translation instead of never forking', async (failing) =>
    Effect.gen(function* () {
      // A translation that fails must fail whoever is waiting for the fork. If it only stopped the handover, every
      // waiter would block forever and the failure would look like a hang.
      const fork = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({
          [failing]: () => Effect.fail(new LedgerTranslationError({ message: 'translation exploded' })),
        }),
      });

      const exit = yield* Effect.exit(fork.advanceToFork(failing));

      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? Cause.failureOption(exit.cause) : Option.none();
      expect(Option.getOrThrow(error)._tag).toBe('LedgerTranslationError');
      // The ledger-v10 chain never came into existence.
      expect(Option.isNone(yield* fork.v10())).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each(['v9', 'v10'] as const)(
    "fails when the %s translator's bytes are not valid state of that ledger version",
    async (garbled) =>
      Effect.gen(function* () {
        // Garbage out of a translator is a translation failure, not a crash: the harness owns deserializing the result.
        const fork = yield* ForkSimulator.init({
          ...baseConfig,
          forks: forksWith({ [garbled]: translatorYielding(new Uint8Array([0x00, 0x01, 0x02])) }),
        });

        const exit = yield* Effect.exit(fork.advanceToFork(garbled));

        expect(Exit.isFailure(exit)).toBe(true);
        const error = Exit.isFailure(exit) ? Cause.failureOption(exit.cause) : Option.none();
        expect(Option.getOrThrow(error)._tag).toBe('LedgerTranslationError');
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  // The v10 handover waits on the v9 one, so a waiter for the v10 fork has to hear about a v9 handover that failed —
  // otherwise it blocks forever on a fork that can no longer happen.
  it.each([
    ['fails', 'Fail' as const],
    ['dies', 'Die' as const],
  ])(
    'fails a waiter for the v10 fork when the v9 handover %s, without running the v10 translation',
    async (_how, how) =>
      Effect.gen(function* () {
        const v10Inputs: Uint8Array[] = [];
        const brokenV9: LedgerStateTranslator = () =>
          how === 'Fail'
            ? Effect.fail(new LedgerTranslationError({ message: 'v9 translation exploded' }))
            : Effect.die(new Error('v9 translator exploded'));
        const fork = yield* ForkSimulator.init({
          ...baseConfig,
          forks: forksWith({
            v9: brokenV9,
            v10: translatorYielding(ledgerV10.LedgerState.blank(networkId).serialize(), (input) =>
              v10Inputs.push(input),
            ),
          }),
        });

        const waiting = yield* Effect.fork(fork.awaitV10());
        yield* Effect.exit(fork.advanceToFork('v9'));
        const exit = yield* pipe(Fiber.await(waiting), Effect.timeout(Duration.seconds(5)));

        expect(Exit.isFailure(exit)).toBe(true);
        const cause = Exit.isFailure(exit) ? exit.cause : Cause.empty;
        expect(
          how === 'Fail'
            ? Option.map(Cause.failureOption(cause), (error) => error.message)
            : Option.map(Cause.dieOption(cause), String),
        ).toEqual(Option.some(how === 'Fail' ? 'v9 translation exploded' : 'Error: v9 translator exploded'));
        expect(v10Inputs).toEqual([]);
        expect(Option.isNone(yield* fork.v9())).toBe(true);
        expect(Option.isNone(yield* fork.v10())).toBe(true);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  // A v9 translation is no v10 one: bytes ledger-v10 accepts are refused as ledger-v9 state, and the other way round,
  // so each fork's result is read by its own ledger version.
  it("reads each fork's translation with that fork's ledger version", async () =>
    Effect.gen(function* () {
      const swapped = yield* ForkSimulator.init({
        ...baseConfig,
        forks: forksWith({ v9: blankV10(), v10: blankV9() }),
      });

      const exit = yield* Effect.exit(swapped.advanceToFork('v9'));

      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('offers a placeholder translator that fails until the real tool is wired up', async () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(unavailableTranslator(new Uint8Array([0x00])));

      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? Cause.failureOption(exit.cause) : Option.none();
      expect(Option.getOrThrow(error)._tag).toBe('LedgerTranslationError');
      expect(Option.getOrThrow(error).message).toMatch(/not (yet )?available|not wired/i);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('builds a translator from an async function, wrapping thrown errors', async () =>
    Effect.gen(function* () {
      // How the WASM tool will actually be plugged in: an async call whose failures become typed translation errors.
      const translated = ledgerV9.LedgerState.blank(networkId);
      const ok = translatorFromAsync(() => Promise.resolve(translated.serialize()));
      const boom = translatorFromAsync(() => Promise.reject(new Error('wasm blew up')));

      expect(yield* ok(new Uint8Array([0x00]))).toEqual(translated.serialize());

      const exit = yield* Effect.exit(boom(new Uint8Array([0x00])));
      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? Cause.failureOption(exit.cause) : Option.none();
      expect(Option.getOrThrow(error)._tag).toBe('LedgerTranslationError');
      expect(Option.getOrThrow(error).cause).toBeInstanceOf(Error);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('getBlockByNumber on a forked timeline', () => {
  it('finds each boundary block on both of its chains independently', async () =>
    Effect.gen(function* () {
      const fork = yield* ForkSimulator.init({ ...baseConfig, forks: forksWith() });

      const v10Chain = yield* fork.advanceToFork('v10');
      const v8State = yield* fork.v8.getLatestState();
      const v9State = yield* Option.getOrThrow(yield* fork.v9()).getLatestState();
      const v10State = yield* v10Chain.getLatestState();

      // Same height, two chains, two codecs — once per fork.
      expect(V8.getBlockByNumber(v8State, v9ForkBlock)?.protocolVersion).toBe(v9ForkVersion);
      expect(V9.getBlockByNumber(v9State, v9ForkBlock)?.protocolVersion).toBe(v9ForkVersion);
      expect(V9.getBlockByNumber(v9State, v10ForkBlock)?.protocolVersion).toBe(v10ForkVersion);
      expect(V10.getBlockByNumber(v10State, v10ForkBlock)?.protocolVersion).toBe(v10ForkVersion);
    }).pipe(Effect.scoped, Effect.runPromise));
});
