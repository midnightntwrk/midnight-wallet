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
 * A simulated chain that crosses both hard forks.
 *
 * The chain runs ledger-v8 below its v9 fork, ledger-v9 from it and ledger-v10 from its v10 fork, with real ledger
 * bytes in every epoch — enough for a wallet under test to observe each version change, migrate, and go on
 * transacting.
 */

import { Deferred, Effect, Option, pipe, Scope, Stream, SubscriptionRef, type Array as Arr } from 'effect';
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type LedgerOps } from '@midnightntwrk/wallet-sdk-utilities';

import { scheduleFork } from './core/VersionTimeline.js';
import { LedgerTranslationError, type LedgerStateTranslator } from './LedgerTranslation.js';
import * as V10 from './v10/index.js';
import { blankState as v10BlankState, updateLedger as v10UpdateLedger } from './v10/SimulatorState.js';
import * as V8 from './v8/index.js';
import * as V9 from './v9/index.js';
import { blankState as v9BlankState, updateLedger as v9UpdateLedger } from './v9/SimulatorState.js';

// =============================================================================
// Configuration
// =============================================================================

/** Where one of the chain's forks happens, and what it activates. */
export type ForkPoint = Readonly<{
  /**
   * Height at which the chain forks.
   *
   * The earlier chain's block at this height is a block of its own ledger version stamped with {@link version} — the
   * signal a wallet's variant migrates on, which it observes but does not apply. The later chain then begins at the
   * same height, re-delivering it with the next ledger version's content, mirroring a wallet re-fetching the boundary
   * with its new codec.
   */
  block: bigint;
  /**
   * Protocol version the fork activates.
   *
   * Required, and never defaulted: the protocol version of a real fork is not final, so every caller states which
   * version it means.
   */
  version: ProtocolVersion.ProtocolVersion;
}>;

/** One of the chain's forks: where it happens, what it activates, and how ledger state crosses it. */
export type SimulatedFork = ForkPoint &
  Readonly<{
    /**
     * How the earlier chain's ledger state becomes the later chain's starting point.
     *
     * Receives the earlier chain's final ledger state, serialized, and returns the next ledger version's. See
     * {@link LedgerStateTranslator} for why the seam is stated in bytes rather than state objects.
     */
    translator: LedgerStateTranslator;
  }>;

/** {@link ForkSimulator} initialization configuration. */
export type ForkSimulatorConfig = Readonly<{
  /**
   * The chain's two forks, keyed like `ProtocolVersion.ForkSchedule`: `v9` hands the ledger-v8 chain over to ledger-v9,
   * `v10` the ledger-v9 chain over to ledger-v10.
   *
   * Both are required. `v9.block` must be above 0, since the ledger-v8 chain's genesis block at height 0 carries its
   * own version and so cannot carry the migration signal, and `v10.block` must be above `v9.block`, since the ledger-v9
   * chain begins at `v9.block` and would never reach a fork at or below it.
   */
  forks: Readonly<{ v9: SimulatedFork; v10: SimulatedFork }>;
  /** Protocol version the ledger-v8 chain runs on. Defaults to {@link ProtocolVersion.MinSupportedVersion}. */
  v8Version?: ProtocolVersion.ProtocolVersion;
  /** Network identifier, shared by every chain. Defaults to Undeployed. */
  networkId?: NetworkId.NetworkId;
  /** Pre-funded accounts on the ledger-v8 chain. */
  v8GenesisMints?: Arr.NonEmptyArray<V8.GenesisMint>;
  /** Block producer for the ledger-v8 chain. */
  v8BlockProducer?: V8.BlockProducer;
  /** Block producer for the ledger-v9 chain. */
  v9BlockProducer?: V9.BlockProducer;
  /** Block producer for the ledger-v10 chain. */
  v10BlockProducer?: V10.BlockProducer;
}>;

/** The chain each fork hands over to. */
type ChainFrom = Readonly<{ v9: V9.Simulator; v10: V10.Simulator }>;

/** A fork of the chain, named by the ledger version it introduces. */
export type ForkName = keyof ChainFrom;

// =============================================================================
// Shared handover steps
// =============================================================================

/** What the handover reads of a chain, whichever ledger version it runs. */
type DrivenChain<TState> = Readonly<{
  getLatestState: () => Effect.Effect<TState>;
  produceEmptyBlock: () => Effect.Effect<unknown, LedgerOps.LedgerError>;
  state$: Stream.Stream<TState>;
}>;

/** Produce empty blocks on a chain until it reaches `target`, counting the blocks it has already produced. */
const driveTo = <TState>(
  chain: DrivenChain<TState>,
  blockNumberOf: (state: TState) => bigint,
  target: bigint,
): Effect.Effect<void, LedgerOps.LedgerError> =>
  Effect.gen(function* () {
    const state = yield* chain.getLatestState();
    if (blockNumberOf(state) >= target) return;
    yield* chain.produceEmptyBlock();
    yield* driveTo(chain, blockNumberOf, target);
  });

/**
 * Resolve once a chain has reached `target`, with its state at that point.
 *
 * The current state is checked before subscribing, and every simulator's shared state stream replays its latest value
 * to new subscribers, so the boundary cannot slip past between the two.
 */
const reached = <TState>(
  chain: DrivenChain<TState>,
  blockNumberOf: (state: TState) => bigint,
  target: bigint,
): Effect.Effect<TState> =>
  Effect.gen(function* () {
    const current = yield* chain.getLatestState();
    if (blockNumberOf(current) >= target) return current;

    const atTarget = yield* pipe(
      chain.state$,
      Stream.filter((state) => blockNumberOf(state) >= target),
      Stream.take(1),
      Stream.runHead,
    );

    return yield* Option.match(atTarget, {
      onNone: () => Effect.die(new Error(`The state stream ended before reaching block ${target}`)),
      onSome: Effect.succeed,
    });
  });

/**
 * Translate a chain's ledger across a fork and read the result as the next ledger version's state.
 *
 * Deserializing is the harness's job, not the translator's, so bytes the next ledger version rejects are a translation
 * failure rather than a crash out of the handover fiber.
 */
const translated = <TLedger>(
  translator: LedgerStateTranslator,
  ledgerBytes: Uint8Array,
  deserialize: (bytes: Uint8Array) => TLedger,
  ledgerName: string,
): Effect.Effect<TLedger, LedgerTranslationError> =>
  pipe(
    translator(ledgerBytes),
    Effect.flatMap((bytes) =>
      Effect.try({
        try: () => deserialize(bytes),
        catch: (cause) =>
          new LedgerTranslationError({ message: `Translated bytes are not a valid ${ledgerName} state`, cause }),
      }),
    ),
  );

// =============================================================================
// Fork Simulator
// =============================================================================

/**
 * A simulated chain that crosses both hard forks, built from the three simulator twins.
 *
 * The ledger-v8 chain is available immediately and is driven like any other simulator. Once it reaches `forks.v9.block`
 * the first handover runs and the ledger-v9 chain appears, with the v10 fork already scheduled on it; once that chain
 * reaches `forks.v10.block` the second handover runs and the ledger-v10 chain appears. Every chain remains alive for
 * the simulator's scope, so assertions can read either side of each boundary.
 *
 * Nothing stops an earlier chain producing blocks past its boundary, which a real chain could not do — drive each only
 * up to its fork.
 *
 * @example
 *   ```typescript
 *   const fork = yield* ForkSimulator.init({
 *     forks: {
 *       v9: {
 *         block: 3n,
 *         version: ProtocolVersion.ProtocolVersion(7n),
 *         translator: translatorFromAsync(translateV8ToV9LedgerState),
 *       },
 *       v10: { block: 6n, version: ProtocolVersion.ProtocolVersion(9n), translator: unavailableTranslator },
 *     },
 *     v8GenesisMints: [{ type: 'shielded', tokenType, amount: 1_000n, recipient: v8Keys }],
 *   });
 *
 *   yield* fork.v8.submitTransaction(v8Transfer);
 *   const v9 = yield* fork.advanceToFork('v9');
 *   yield* v9.submitTransaction(v9Transfer);
 *   ```;
 */
export class ForkSimulator {
  // ===========================================================================
  // Static Methods
  // ===========================================================================

  /**
   * Initialize a forking chain. The ledger-v8 chain starts immediately with the v9 fork already scheduled; each later
   * chain is constructed when the chain before it reaches its fork block.
   *
   * @param config - Configuration options
   * @returns Effect that produces a ForkSimulator; it dies if `forks.v9.block` is not above 0, or `forks.v10.block` not
   *   above `forks.v9.block`
   */
  static init(config: ForkSimulatorConfig): Effect.Effect<ForkSimulator, never, Scope.Scope> {
    return Effect.gen(function* () {
      const { forks } = config;
      if (forks.v9.block <= 0n) {
        return yield* Effect.dieMessage(
          `forks.v9.block must be above 0 (it is ${forks.v9.block}): the ledger-v8 chain's genesis block at height 0 ` +
            'carries its own version, so a v9 fork at or below it could never stamp the migration signal',
        );
      }
      if (forks.v10.block <= forks.v9.block) {
        return yield* Effect.dieMessage(
          `forks.v10.block must be above forks.v9.block (${forks.v10.block} <= ${forks.v9.block}): the ledger-v9 chain ` +
            'begins at forks.v9.block and would never reach a v10 fork at or below it',
        );
      }
      const networkId = config.networkId ?? NetworkId.NetworkId.Undeployed;
      const v8Version = config.v8Version ?? ProtocolVersion.MinSupportedVersion;

      const v8 = yield* V8.Simulator.init({
        networkId,
        protocolVersion: v8Version,
        ...(config.v8GenesisMints !== undefined ? { genesisMints: config.v8GenesisMints } : {}),
        ...(config.v8BlockProducer !== undefined ? { blockProducer: config.v8BlockProducer } : {}),
      });

      // Scheduled up front, so the boundary block carries the fork version however the chain is driven to it.
      yield* v8.scheduleFork(forks.v9.block, forks.v9.version);

      const v9Ref = yield* SubscriptionRef.make(Option.none<V9.Simulator>());
      const v9Ready = yield* Deferred.make<V9.Simulator, LedgerTranslationError>();
      const v10Ref = yield* SubscriptionRef.make(Option.none<V10.Simulator>());
      const v10Ready = yield* Deferred.make<V10.Simulator, LedgerTranslationError>();

      // The handovers must outlive their watcher fibers, so the chains are built in the simulator's own scope.
      const scope = yield* Effect.scope;

      /** The ledger-v9 chain, resuming the ledger-v8 chain's height and clock, with the v10 fork already scheduled. */
      const v9ChainFrom = (
        v8State: V8.SimulatorState,
      ): Effect.Effect<V9.Simulator, LedgerTranslationError, Scope.Scope> =>
        pipe(
          translated(
            forks.v9.translator,
            v8State.ledger.serialize(),
            (bytes) => ledgerV9.LedgerState.deserialize(bytes),
            'ledger-v9',
          ),
          Effect.flatMap((ledger) =>
            pipe(
              Effect.promise(() =>
                v9BlankState(networkId, {
                  protocolVersion: forks.v9.version,
                  genesisBlockNumber: forks.v9.block,
                  genesisTime: v8State.currentTime,
                }),
              ),
              Effect.map((state) => scheduleFork(v9UpdateLedger(state, ledger), forks.v10.block, forks.v10.version)),
            ),
          ),
          Effect.flatMap((state) => V9.Simulator.fromState(state, config.v9BlockProducer)),
        );

      /** The ledger-v10 chain, resuming the ledger-v9 chain's height and clock. */
      const v10ChainFrom = (
        v9State: V9.SimulatorState,
      ): Effect.Effect<V10.Simulator, LedgerTranslationError, Scope.Scope> =>
        pipe(
          translated(
            forks.v10.translator,
            v9State.ledger.serialize(),
            (bytes) => ledgerV10.LedgerState.deserialize(bytes),
            'ledger-v10',
          ),
          Effect.flatMap((ledger) =>
            pipe(
              Effect.promise(() =>
                v10BlankState(networkId, {
                  protocolVersion: forks.v10.version,
                  genesisBlockNumber: forks.v10.block,
                  genesisTime: v9State.currentTime,
                }),
              ),
              Effect.map((state) => v10UpdateLedger(state, ledger)),
            ),
          ),
          Effect.flatMap((state) => V10.Simulator.fromState(state, config.v10BlockProducer)),
        );

      const runV9Handover = Effect.gen(function* () {
        const atFork = yield* reached(v8, V8.getCurrentBlockNumber, forks.v9.block);
        // Suspended so that a handover built from a throwing caller-supplied callback fails this effect rather than
        // escaping as a synchronous exception.
        const v9 = yield* Scope.extend(
          Effect.suspend(() => v9ChainFrom(atFork)),
          scope,
        );
        // The reference is set first: anything woken by the deferred must already see the ledger-v9 chain.
        yield* SubscriptionRef.set(v9Ref, Option.some(v9));
        return v9;
      });

      // Waits on the first handover, so a failed v9 fork fails whoever is waiting for the v10 one too.
      const runV10Handover = Effect.gen(function* () {
        const v9 = yield* Deferred.await(v9Ready);
        const atFork = yield* reached(v9, V9.getCurrentBlockNumber, forks.v10.block);
        const v10 = yield* Scope.extend(
          Effect.suspend(() => v10ChainFrom(atFork)),
          scope,
        );
        yield* SubscriptionRef.set(v10Ref, Option.some(v10));
        return v10;
      });

      // Each handover runs detached, so its outcome has to be handed to whoever is waiting for that fork — including
      // when it fails or dies. `intoDeferred` transfers the whole exit; completing the deferred by hand on the success
      // path only would leave every waiter blocked forever on a broken handover, which reads as a hang, not an error.
      yield* Effect.forkScoped(Effect.intoDeferred(runV9Handover, v9Ready));
      yield* Effect.forkScoped(Effect.intoDeferred(runV10Handover, v10Ready));

      return new ForkSimulator(forks, v8, v9Ref, v9Ready, v10Ref, v10Ready);
    });
  }

  // ===========================================================================
  // Instance Properties
  // ===========================================================================

  readonly #v9Ref: SubscriptionRef.SubscriptionRef<Option.Option<V9.Simulator>>;
  readonly #v9Ready: Deferred.Deferred<V9.Simulator, LedgerTranslationError>;
  readonly #v10Ref: SubscriptionRef.SubscriptionRef<Option.Option<V10.Simulator>>;
  readonly #v10Ready: Deferred.Deferred<V10.Simulator, LedgerTranslationError>;

  /** The ledger-v8 chain. */
  readonly v8: V8.Simulator;

  /** Where each fork happens and the version it activates. */
  readonly forks: Readonly<{ v9: ForkPoint; v10: ForkPoint }>;

  private constructor(
    forks: ForkSimulatorConfig['forks'],
    v8: V8.Simulator,
    v9Ref: SubscriptionRef.SubscriptionRef<Option.Option<V9.Simulator>>,
    v9Ready: Deferred.Deferred<V9.Simulator, LedgerTranslationError>,
    v10Ref: SubscriptionRef.SubscriptionRef<Option.Option<V10.Simulator>>,
    v10Ready: Deferred.Deferred<V10.Simulator, LedgerTranslationError>,
  ) {
    this.#v9Ref = v9Ref;
    this.#v9Ready = v9Ready;
    this.#v10Ref = v10Ref;
    this.#v10Ready = v10Ready;
    this.v8 = v8;
    this.forks = {
      v9: { block: forks.v9.block, version: forks.v9.version },
      v10: { block: forks.v10.block, version: forks.v10.version },
    };
  }

  // ===========================================================================
  // Instance Methods
  // ===========================================================================

  /**
   * The ledger-v9 chain, if the v9 fork has happened.
   *
   * @returns `Option.some` once the handover has completed, `Option.none` before
   */
  v9(): Effect.Effect<Option.Option<V9.Simulator>> {
    return SubscriptionRef.get(this.#v9Ref);
  }

  /**
   * The ledger-v10 chain, if the v10 fork has happened.
   *
   * @returns `Option.some` once the handover has completed, `Option.none` before
   */
  v10(): Effect.Effect<Option.Option<V10.Simulator>> {
    return SubscriptionRef.get(this.#v10Ref);
  }

  /**
   * Wait until the v9 fork has happened, however the ledger-v8 chain is driven to it.
   *
   * Fails with the handover's own failure if it could not produce a ledger-v9 chain, so a broken handover surfaces here
   * rather than leaving waiters blocked forever.
   *
   * @returns The ledger-v9 chain
   */
  awaitV9(): Effect.Effect<V9.Simulator, LedgerTranslationError> {
    return Deferred.await(this.#v9Ready);
  }

  /**
   * Wait until the v10 fork has happened, however the ledger-v9 chain is driven to it.
   *
   * Fails with the failure of whichever handover could not produce its chain, the v9 one included, so a broken handover
   * surfaces here rather than leaving waiters blocked forever.
   *
   * @returns The ledger-v10 chain
   */
  awaitV10(): Effect.Effect<V10.Simulator, LedgerTranslationError> {
    return Deferred.await(this.#v10Ready);
  }

  /**
   * Drive the chain to a fork with empty blocks and wait for its handover.
   *
   * Blocks the chain has already produced count towards each boundary, so this composes with transaction-driven
   * production: submit what the test needs, then advance the rest of the way. Advancing to the v10 fork crosses the v9
   * fork on the way.
   *
   * @param fork - The fork to advance to, named by the ledger version it introduces
   * @returns The chain that fork hands over to
   */
  advanceToFork<TFork extends ForkName>(
    fork: TFork,
  ): Effect.Effect<ChainFrom[TFork], LedgerOps.LedgerError | LedgerTranslationError> {
    const advances: {
      readonly [TName in ForkName]: () => Effect.Effect<
        ChainFrom[TName],
        LedgerOps.LedgerError | LedgerTranslationError
      >;
    } = {
      v9: () =>
        pipe(
          driveTo(this.v8, V8.getCurrentBlockNumber, this.forks.v9.block),
          Effect.flatMap(() => this.awaitV9()),
        ),
      v10: () =>
        pipe(
          this.advanceToFork('v9'),
          Effect.flatMap((v9) => driveTo(v9, V9.getCurrentBlockNumber, this.forks.v10.block)),
          Effect.flatMap(() => this.awaitV10()),
        ),
    };
    return advances[fork]();
  }
}
