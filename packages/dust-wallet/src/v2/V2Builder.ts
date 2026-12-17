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
import { Duration, Effect, Either, Option, Predicate, Scope, type Types } from 'effect';
import { type Expect, type ItemType } from '@midnightntwrk/wallet-sdk-utilities/types';
import { EitherOps } from '@midnightntwrk/wallet-sdk-utilities';
import {
  type DustParameters,
  DustSecretKey,
  type FinalizedTransaction,
  LedgerParameters,
} from '@midnightntwrk/ledger-v9';
import {
  WalletRuntimeError,
  type StartMaterial,
  type VariantBuilder,
  type Variant,
} from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { type WalletError } from './WalletError.js';
import { type EmptyWalletMigrationConfiguration, type StateMigration, makeEmptyWalletMigration } from './Migration.js';
import {
  type SyncService,
  type SyncCapability,
  type ChangesResult,
  type DefaultSyncConfiguration,
  makeDefaultSyncCapability,
  makeDefaultSyncService,
  resumableBy,
} from './Sync.js';
import { type WalletSyncUpdate } from './SyncSchema.js';
import {
  type DefaultTransactionHistoryConfiguration,
  makeDefaultTransactionHistoryService,
  type TransactionHistoryService,
} from './TransactionHistory.js';
import { RunningV2Variant, V2Tag } from './RunningV2Variant.js';
import { type CoreWallet } from './CoreWallet.js';
import { drainHistory } from './HistoryDrain.js';
import { type KeysCapability, makeDefaultKeysCapability } from './Keys.js';
import {
  chooseCoin,
  type CoinsAndBalancesCapability,
  type CoinSelection,
  type DefaultCoinsAndBalancesContext,
  makeDefaultCoinsAndBalancesCapability,
} from './CoinsAndBalances.js';
import {
  type DefaultTransactingConfiguration,
  type DefaultTransactingContext,
  makeDefaultTransactingCapability,
  type TransactingCapability,
} from './Transacting.js';
import { type NetworkId } from './types/ledger.js';
import { makeDefaultV2SerializationCapability, type SerializationCapability } from './Serialization.js';
import { type TotalCostParameters } from './types/transaction.js';

export type BaseV2Configuration = {
  networkId: NetworkId;
  costParameters: TotalCostParameters;
  /**
   * The dust parameters a state built from nothing is valued against.
   *
   * @remarks
   *   Read by the migration seam, and by a single-variant `CustomDustWallet`'s start that names no parameters of its own;
   *   nothing else in the variant reads it. It exists because dust's local state is parameterised where shielded's is
   *   not: generation and decay rates live on the state, so an empty dust wallet cannot be built without a set of them.
   *   Optional, and defaulting to `LedgerParameters.initialParameters().dust`, because it is the empty-wallet fallback
   *   that needs it, and that fallback is what every builder written before migrations were configurable silently
   *   relies on. A variant registered as the target of a real fork does not use this field at all:
   *   {@link makeCrossLedgerMigration} carries its own, required, parameters.
   */
  dustParameters?: DustParameters;
};

export type DefaultV2Configuration = BaseV2Configuration & DefaultTransactionHistoryConfiguration;

/**
 * Completes a builder configuration into the one the empty-wallet migration asks for.
 *
 * @remarks
 *   The dust parameters are optional on the builder and required on the migration, and this is the single place that gap
 *   is closed, so the fallback the unconfigured `build` takes and the one {@link V2Builder.withMigrationDefaults} states
 *   explicitly cannot drift apart.
 */
const emptyWalletMigrationConfiguration = (configuration: BaseV2Configuration): EmptyWalletMigrationConfiguration => ({
  networkId: configuration.networkId,
  dustParameters: configuration.dustParameters ?? LedgerParameters.initialParameters().dust,
});

/**
 * The retry window a configuration sets for owed history entries, when it sets one that reads as a duration.
 *
 * @remarks
 *   Read off the configuration rather than typed into the builder's, because the builder accepts any configuration that
 *   names a network: only the transaction-history configuration declares the window.
 */
const retryWindowOf = (configuration: object): Option.Option<Duration.Duration> =>
  Predicate.hasProperty(configuration, 'transactionDetailsRetryWindow')
    ? Duration.decodeUnknown(configuration.transactionDetailsRetryWindow)
    : Option.none();

const V2BuilderSymbol: {
  readonly typeId: unique symbol;
} = {
  typeId: Symbol('@midnight-ntwrk/dustWallet#V2Builder') as (typeof V2BuilderSymbol)['typeId'],
} as const;

export type DefaultV2Variant = V2Variant<string, WalletSyncUpdate, FinalizedTransaction, DustSecretKey>;

export type V2Variant<TSerialized, TSyncUpdate, TTransaction, TAuxData, TPreviousState = null> = Variant.Variant<
  typeof V2Tag,
  CoreWallet,
  TPreviousState,
  RunningV2Variant<TSerialized, TSyncUpdate, TTransaction, TAuxData>
> & {
  deserializeState: (serialized: TSerialized) => Either.Either<CoreWallet, WalletError>;
  coinsAndBalances: CoinsAndBalancesCapability<CoreWallet>;
  keys: KeysCapability<CoreWallet>;
  serialization: SerializationCapability<CoreWallet, null, TSerialized>;
  transactionHistory: TransactionHistoryService;
  startAux: StartMaterial.StartAuxCapability<TAuxData>;
};

export type DefaultV2Builder<TPreviousState = null> = V2Builder<
  DefaultV2Configuration,
  RunningV2Variant.Context<string, WalletSyncUpdate, FinalizedTransaction, DustSecretKey>,
  string,
  WalletSyncUpdate,
  FinalizedTransaction,
  DustSecretKey,
  TPreviousState
>;

export class V2Builder<
  TConfig extends BaseV2Configuration = BaseV2Configuration,
  TContext extends Partial<RunningV2Variant.AnyContext> = object,
  TSerialized = never,
  TSyncUpdate = never,
  TTransaction = never,
  TStartAux extends object = object,
  TPreviousState = null,
> implements VariantBuilder.VariantBuilder<
  V2Variant<TSerialized, TSyncUpdate, TTransaction, TStartAux, TPreviousState>,
  TConfig
> {
  #buildState: V2Builder.PartialBuildState<
    TConfig,
    TContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  >;

  constructor(
    buildState: V2Builder.PartialBuildState<
      TConfig,
      TContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    > = {},
  ) {
    this.#buildState = buildState;
  }

  withDefaults(
    this: V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux, null>,
  ): DefaultV2Builder {
    return (
      this.withDefaultTransactionType()
        .withSyncDefaults()
        .withSerializationDefaults()
        .withTransactingDefaults()
        .withCoinsAndBalancesDefaults()
        .withTransactionHistoryDefaults()
        .withKeysDefaults()
        .withStartAuxDefaults()
        // Type cast required because: the chain accumulates `TConfig` and `TContext` as intersections of the
        // individual `Default*` fragments, which are structurally weaker than the complete `DefaultV2Configuration`
        // and `RunningV2Variant.Context` that `DefaultV2Builder` names — the defaults do produce both in full, but the
        // chain's type cannot express that. The widening itself predates the migration seam; it has to route through
        // `unknown` only since `BaseV2Configuration` gained the optional `dustParameters`, which is what puts the two
        // sides past what TypeScript will accept as directly comparable.
        .withCoinSelectionDefaults() as unknown as DefaultV2Builder
    );
  }

  withTransactionType<Transaction>(): V2Builder<
    TConfig,
    TContext,
    TSerialized,
    TSyncUpdate,
    Transaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, Transaction, TStartAux, TPreviousState>({
      ...this.#buildState,
      transactingCapability: undefined,
    });
  }

  withDefaultTransactionType(): V2Builder<
    TConfig,
    TContext,
    TSerialized,
    TSyncUpdate,
    FinalizedTransaction,
    TStartAux,
    TPreviousState
  > {
    return this.withTransactionType<FinalizedTransaction>();
  }

  withSyncDefaults(): V2Builder<
    TConfig & DefaultSyncConfiguration,
    TContext,
    TSerialized,
    WalletSyncUpdate,
    TTransaction,
    DustSecretKey,
    TPreviousState
  > {
    return this.withSync(makeDefaultSyncService, makeDefaultSyncCapability);
  }

  withSync<
    TSyncConfig,
    TSyncContext extends Partial<RunningV2Variant.AnyContext>,
    TSyncUpdate,
    TStartAux extends object,
  >(
    syncService: (
      configuration: TSyncConfig,
      getContext: () => TSyncContext,
    ) => SyncService<CoreWallet, TStartAux, TSyncUpdate>,
    syncCapability: (
      configuration: TSyncConfig,
      getContext: () => TSyncContext,
    ) => SyncCapability<CoreWallet, TSyncUpdate, ChangesResult>,
  ): V2Builder<
    TConfig & TSyncConfig,
    TContext & TSyncContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<
      TConfig & TSyncConfig,
      TContext & TSyncContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >({
      ...this.#buildState,
      syncService,
      syncCapability,
      // The derivation is typed against the *old* start-aux parameter, so it cannot ride along into a builder whose
      // sync service expects something else — exactly as the migration cannot ride along through `withMigration`.
      startAux: undefined,
    });
  }

  withSerializationDefaults(): V2Builder<
    TConfig,
    TContext,
    string,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return this.withSerialization(makeDefaultV2SerializationCapability);
  }

  withSerialization<
    TSerializationConfig,
    TSerializationContext extends Partial<RunningV2Variant.AnyContext>,
    TSerialized,
  >(
    serializationCapability: (
      configuration: TSerializationConfig,
      getContext: () => TSerializationContext,
    ) => SerializationCapability<CoreWallet, null, TSerialized>,
  ): V2Builder<
    TConfig & TSerializationConfig,
    TContext & TSerializationContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<
      TConfig & TSerializationConfig,
      TContext & TSerializationContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >({
      ...this.#buildState,
      serializationCapability,
    });
  }

  withTransactingDefaults(
    this: V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, FinalizedTransaction, TStartAux, TPreviousState>,
  ): V2Builder<
    TConfig & DefaultTransactingConfiguration,
    TContext & DefaultTransactingContext,
    TSerialized,
    TSyncUpdate,
    FinalizedTransaction,
    TStartAux,
    TPreviousState
  > {
    return this.withTransacting(makeDefaultTransactingCapability);
  }

  withTransacting<TTransactingConfig, TTransactingContext extends Partial<RunningV2Variant.AnyContext>>(
    transactingCapability: (
      config: TTransactingConfig,
      getContext: () => TTransactingContext,
    ) => TransactingCapability<DustSecretKey, CoreWallet, TTransaction>,
  ): V2Builder<
    TConfig & TTransactingConfig,
    TContext & TTransactingContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<
      TConfig & TTransactingConfig,
      TContext & TTransactingContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >({
      ...this.#buildState,
      transactingCapability,
    });
  }

  withCoinSelection<TCoinSelectionConfig, TCoinSelectionContext extends Partial<RunningV2Variant.AnyContext>>(
    coinSelection: (config: TCoinSelectionConfig, getContext: () => TCoinSelectionContext) => CoinSelection,
  ): V2Builder<
    TConfig & TCoinSelectionConfig,
    TContext & TCoinSelectionContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<
      TConfig & TCoinSelectionConfig,
      TContext & TCoinSelectionContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >({
      ...this.#buildState,
      coinSelection,
    });
  }

  withCoinSelectionDefaults(): V2Builder<
    TConfig,
    TContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return this.withCoinSelection(() => chooseCoin);
  }

  withCoinsAndBalancesDefaults(): V2Builder<
    TConfig,
    TContext & DefaultCoinsAndBalancesContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return this.withCoinsAndBalances(makeDefaultCoinsAndBalancesCapability);
  }

  withCoinsAndBalances<TBalancesConfig, TBalancesContext extends Partial<RunningV2Variant.AnyContext>>(
    coinsAndBalancesCapability: (
      configuration: TBalancesConfig,
      getContext: () => TBalancesContext,
    ) => CoinsAndBalancesCapability<CoreWallet>,
  ): V2Builder<
    TConfig & TBalancesConfig,
    TContext & TBalancesContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<
      TConfig & TBalancesConfig,
      TContext & TBalancesContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >({
      ...this.#buildState,
      coinsAndBalancesCapability,
    });
  }

  withTransactionHistoryDefaults(
    this: V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, FinalizedTransaction, TStartAux, TPreviousState>,
  ): V2Builder<
    TConfig & DefaultTransactionHistoryConfiguration,
    TContext,
    TSerialized,
    TSyncUpdate,
    FinalizedTransaction,
    TStartAux,
    TPreviousState
  > {
    return this.withTransactionHistory(makeDefaultTransactionHistoryService);
  }

  withTransactionHistory<
    TTransactionHistoryConfig,
    TTransactionHistoryContext extends Partial<RunningV2Variant.AnyContext>,
  >(
    transactionHistoryService: (
      configuration: TTransactionHistoryConfig,
      getContext: () => TTransactionHistoryContext,
    ) => TransactionHistoryService,
  ): V2Builder<
    TConfig & TTransactionHistoryConfig,
    TContext & TTransactionHistoryContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<
      TConfig & TTransactionHistoryConfig,
      TContext & TTransactionHistoryContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >({
      ...this.#buildState,
      transactionHistoryService,
    });
  }

  withKeysDefaults(): V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux, TPreviousState> {
    return this.withKeys(makeDefaultKeysCapability);
  }

  withKeys<TKeysConfig, TKeysContext extends Partial<RunningV2Variant.AnyContext>>(
    keysCapability: (configuration: TKeysConfig, getContext: () => TKeysContext) => KeysCapability<CoreWallet>,
  ): V2Builder<
    TConfig & TKeysConfig,
    TContext & TKeysContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  > {
    return new V2Builder<
      TConfig & TKeysConfig,
      TContext & TKeysContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >({
      ...this.#buildState,
      keysCapability,
    });
  }

  /**
   * Uses the default migration: an empty wallet built from nothing.
   *
   * @remarks
   *   This is what an unconfigured builder already does, so calling it changes no behaviour — it states the choice rather
   *   than inheriting it. Registering this variant as the target of a real fork means calling
   *   {@link V2Builder.withMigration} with {@link makeCrossLedgerMigration} instead.
   *
   *   The parameters the empty dust state is valued against come from the builder configuration when it names them, and
   *   from the ledger's initial parameters when it does not.
   */
  withMigrationDefaults(
    this: V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux, null>,
  ): V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux, null> {
    return this.withMigration((configuration: BaseV2Configuration) =>
      makeEmptyWalletMigration(emptyWalletMigrationConfiguration(configuration)),
    );
  }

  /**
   * Chooses how this variant produces its first state from the state that preceded it.
   *
   * @remarks
   *   The strategy's input type becomes the variant's `TPreviousState`, which is what the runtime type-checks a
   *   registration against: a variant declaring it migrates from a ledger-v8 dust wallet cannot be registered after one
   *   that produces something else.
   *
   *   The context the factory reads is a type parameter of the method, exactly as it is for every other capability here,
   *   rather than the builder's own `TContext`. Naming `TContext` in an argument position would make the builder
   *   invariant in it, and a chain that has not yet configured every capability — which is how the simulator-backed
   *   variants are assembled — could then no longer be handed to {@link V2Builder.build}.
   * @example
   *   ```typescript
   *   const forkTarget = new V2Builder().withDefaults().withMigration(makeCrossLedgerMigration);
   *   ```;
   *
   * @param migration Builds the migration from the configuration and the sibling capabilities.
   */
  withMigration<TMigrationConfig, TMigrationContext extends Partial<RunningV2Variant.AnyContext>, TPrevious>(
    migration: (configuration: TMigrationConfig, getContext: () => TMigrationContext) => StateMigration<TPrevious>,
  ): V2Builder<
    TConfig & TMigrationConfig,
    TContext & TMigrationContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPrevious
  > {
    const capabilities: V2Builder.CapabilityBuildState<
      TConfig & TMigrationConfig,
      TContext & TMigrationContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux
    > = this.#buildState;

    return new V2Builder<
      TConfig & TMigrationConfig,
      TContext & TMigrationContext,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPrevious
    >({
      // Only the capability half crosses: the strategy being replaced is typed against the *old* previous-state
      // parameter, so it cannot ride along even though it is about to be overwritten.
      ...capabilities,
      migration,
    });
  }

  build(
    this: V2Builder<
      TConfig,
      RunningV2Variant.Context<TSerialized, TSyncUpdate, TTransaction, TStartAux>,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >,
    configuration: TConfig,
  ): V2Variant<TSerialized, TSyncUpdate, TTransaction, TStartAux, TPreviousState> {
    const v2Context = this.#buildContextFromBuildState(configuration);
    const migration = this.#resolveMigration(configuration, () => v2Context);

    return {
      __polyTag__: V2Tag,
      coinsAndBalances: v2Context.coinsAndBalancesCapability,
      keys: v2Context.keysCapability,
      serialization: v2Context.serializationCapability,
      transactionHistory: v2Context.transactionHistoryService,
      startAux: this.#resolveStartAux(),
      start(
        context: Variant.VariantContext<CoreWallet>,
      ): Effect.Effect<
        RunningV2Variant<TSerialized, TSyncUpdate, TTransaction, TStartAux>,
        WalletRuntimeError,
        Scope.Scope
      > {
        return Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          // One drainer for as long as this variant runs, from its start, so it writes what a restored or migrated
          // state owes as well as what sync adds. Closing the variant interrupts it once a write already in storage
          // has landed; whatever is still owed stays in the state.
          yield* Effect.forkIn(
            drainHistory({
              stateRef: context.stateRef,
              transactionHistoryService: v2Context.transactionHistoryService,
              retryWindow: v2Context.transactionDetailsRetryWindow,
            }),
            scope,
          );
          return new RunningV2Variant(scope, context, v2Context);
        });
      },
      // An unconfigured builder produces an empty wallet, which is what `startEmpty` asks of a first variant — the stub
      // this replaces handed its own argument back, so it could only ever have returned `null`. Anything else —
      // carrying dust within a ledger version, or projecting a wallet's identity across one — is the injected
      // strategy's business, and its failures are reported on the runtime's state stream rather than thrown.
      // Held to the same rule as a restored snapshot below: a migrated state carries a position too, and a sync that
      // misreads it fails as quietly.
      migrateState: (previousState: TPreviousState) =>
        migration.migrate(previousState).pipe(
          Effect.flatMap((wallet) => EitherOps.toEffect(resumableBy(wallet, v2Context.syncService.resumesFrom))),
          Effect.mapError(
            (error) =>
              new WalletRuntimeError({
                message: 'Failed to migrate dust wallet state into this variant',
                cause: error,
              }),
          ),
        ),

      // The version the state was left at: where the chain was when a snapshot was written, or what the chain answered
      // when a fresh state was stamped from it. The runtime starts at this version rather than the variant's lower bound.
      protocolVersionOf: (state: CoreWallet) => state.protocolVersion,

      // A snapshot is only restorable if this variant's sync can resume from the position it carries; one that cannot
      // is refused here, because once running a sync that misreads its position fails quietly and retries forever.
      deserializeState: (serialized: TSerialized): Either.Either<CoreWallet, WalletError> =>
        Either.flatMap(v2Context.serializationCapability.deserialize(null, serialized), (wallet) =>
          resumableBy(wallet, v2Context.syncService.resumesFrom),
        ),
    };
  }

  /**
   * Uses the default derivation: this ledger version's own dust secret key, built from the seed.
   *
   * @remarks
   *   Constrained to a builder whose sync is started with a `DustSecretKey`, because that is the only start-aux this
   *   derivation can produce. A builder whose sync expects something else has to say how that is derived, or say
   *   nothing and be refused at `build`.
   * @returns A builder that produces a variant able to start sync from a seed alone.
   */
  withStartAuxDefaults(
    this: V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, DustSecretKey, TPreviousState>,
  ): V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, DustSecretKey, TPreviousState> {
    return this.withStartAux({ fromSeed: (seed) => DustSecretKey.fromSeed(seed) });
  }

  /**
   * Chooses how this variant derives the key material its synchronization is started with from a seed.
   *
   * @param startAux The derivation.
   * @returns A builder that produces a variant able to start sync from a seed alone.
   */
  withStartAux(
    startAux: StartMaterial.StartAuxCapability<TStartAux>,
  ): V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux, TPreviousState> {
    return new V2Builder<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux, TPreviousState>({
      ...this.#buildState,
      startAux,
    });
  }

  /**
   * Resolves the configured derivation, refusing a builder that never stated one.
   *
   * @remarks
   *   Kept out of the structural completeness check because it is typed rather than merely present: a builder whose sync
   *   expects one kind of key material and whose derivation produces another is a wallet that would be silently handed
   *   key objects of the wrong shape at the first migration.
   */
  #resolveStartAux(): StartMaterial.StartAuxCapability<TStartAux> {
    const configured = this.#buildState.startAux;
    if (configured === undefined) {
      throw new Error('Not all components are configured in V2Builder: startAux');
    }
    return configured;
  }

  /**
   * Resolves the configured migration, or the empty-wallet fallback when none was configured.
   *
   * @remarks
   *   The fallback is written as a nullary function on purpose. It ignores whatever preceded it — it builds an empty
   *   wallet from nothing — which makes it a valid migration from _any_ previous state, but a `StateMigration<null>`
   *   value could only be widened to `StateMigration<TPreviousState>` through a cast. Declaring no parameter says the
   *   same thing to the type system without one.
   */
  #resolveMigration(configuration: TConfig, getContext: () => TContext): StateMigration<TPreviousState> {
    const configured = this.#buildState.migration;
    return configured === undefined
      ? { migrate: () => makeEmptyWalletMigration(emptyWalletMigrationConfiguration(configuration)).migrate(null) }
      : configured(configuration, getContext);
  }

  #buildContextFromBuildState(
    this: V2Builder<
      TConfig,
      RunningV2Variant.Context<TSerialized, TSyncUpdate, TTransaction, TStartAux>,
      TSerialized,
      TSyncUpdate,
      TTransaction,
      TStartAux,
      TPreviousState
    >,
    configuration: TConfig,
  ): RunningV2Variant.Context<TSerialized, TSyncUpdate, TTransaction, TStartAux> {
    if (!isBuildStateFull(this.#buildState)) {
      throw new Error('Not all components are configured in V2 Builder');
    }

    const {
      syncCapability,
      syncService,
      transactingCapability,
      serializationCapability,
      coinSelection,
      coinsAndBalancesCapability,
      keysCapability,
      transactionHistoryService,
    } = this.#buildState;

    const getContext = (): RunningV2Variant.Context<TSerialized, TSyncUpdate, TTransaction, TStartAux> => context;

    const context = {
      serializationCapability: serializationCapability(configuration, getContext),
      syncCapability: syncCapability(configuration, getContext),
      syncService: syncService(configuration, getContext),
      transactingCapability: transactingCapability(configuration, getContext),
      coinsAndBalancesCapability: coinsAndBalancesCapability(configuration, getContext),
      keysCapability: keysCapability(configuration, getContext),
      coinSelection: coinSelection(configuration, getContext),
      transactionHistoryService: transactionHistoryService(configuration, getContext),
      ...Option.match(retryWindowOf(configuration), {
        onNone: () => ({}),
        onSome: (window) => ({ transactionDetailsRetryWindow: window }),
      }),
    };

    return context;
  }
}

/** @internal */
declare namespace V2Builder {
  type HasSync<TConfig, TContext, TSyncUpdate, TStartAux> = {
    readonly syncService: (
      configuration: TConfig,
      getContext: () => TContext,
    ) => SyncService<CoreWallet, TStartAux, TSyncUpdate>;
    readonly syncCapability: (
      configuration: TConfig,
      getContext: () => TContext,
    ) => SyncCapability<CoreWallet, TSyncUpdate, ChangesResult>;
  };

  type HasTransacting<TConfig, TContext, TTransaction> = {
    readonly transactingCapability: (
      configuration: TConfig,
      getContext: () => TContext,
    ) => TransactingCapability<DustSecretKey, CoreWallet, TTransaction>;
  };

  type HasSerialization<TConfig, TContext, TSerialized> = {
    readonly serializationCapability: (
      configuration: TConfig,
      getContext: () => TContext,
    ) => SerializationCapability<CoreWallet, null, TSerialized>;
  };

  type HasCoinSelection<TConfig, TContext> = {
    readonly coinSelection: (configuration: TConfig, getContext: () => TContext) => CoinSelection;
  };

  type HasCoinsAndBalances<TConfig, TContext> = {
    readonly coinsAndBalancesCapability: (
      configuration: TConfig,
      getContext: () => TContext,
    ) => CoinsAndBalancesCapability<CoreWallet>;
  };

  type HasTransactionHistory<TConfig, TContext> = {
    readonly transactionHistoryService: (
      configuration: TConfig,
      getContext: () => TContext,
    ) => TransactionHistoryService;
  };

  type HasKeys<TConfig, TContext> = {
    readonly keysCapability: (configuration: TConfig, getContext: () => TContext) => KeysCapability<CoreWallet>;
  };

  /** The internal build state of {@link V2Builder}. */
  type FullBuildState<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux> = Types.Simplify<
    HasSync<TConfig, TContext, TSyncUpdate, TStartAux> &
      HasSerialization<TConfig, TContext, TSerialized> &
      HasTransacting<TConfig, TContext, TTransaction> &
      HasCoinSelection<TConfig, TContext> &
      HasCoinsAndBalances<TConfig, TContext> &
      HasKeys<TConfig, TContext> &
      HasTransactionHistory<TConfig, TContext>
  >;
  /**
   * The migration entry, kept out of {@link FullBuildState} on purpose: absent means "empty wallet", which is the
   * behaviour every builder had before migrations were configurable, so a builder that never mentions migration must
   * still be considered complete.
   */
  type HasMigration<TConfig, TContext, TPreviousState> = {
    readonly migration: (configuration: TConfig, getContext: () => TContext) => StateMigration<TPreviousState>;
  };

  /** The capability half of the build state — everything that does not depend on the previous-state parameter. */
  type CapabilityBuildState<
    TConfig = object,
    TContext = object,
    TSerialized = never,
    TSyncUpdate = never,
    TTransaction = never,
    TStartAux = object,
  > = {
    [K in keyof FullBuildState<never, never, never, never, never, never>]?:
      FullBuildState<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux>[K] | undefined;
  };

  /**
   * How a variant derives its own key material from a seed.
   *
   * @remarks
   *   Kept out of {@link FullBuildState} alongside the migration entry, because completeness there is checked structurally
   *   — every key present and a function — and this one has to be checked by type as well: a derivation producing the
   *   wrong kind of key object is worse than a missing one.
   */
  type HasStartAux<TStartAux> = {
    readonly startAux: StartMaterial.StartAuxCapability<TStartAux>;
  };

  type PartialBuildState<
    TConfig = object,
    TContext = object,
    TSerialized = never,
    TSyncUpdate = never,
    TTransaction = never,
    TStartAux = object,
    TPreviousState = null,
  > = {
    [
      K in keyof (FullBuildState<never, never, never, never, never, never> &
        HasMigration<never, never, never> &
        HasStartAux<never>)
    ]?:
      | (FullBuildState<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux> &
          HasMigration<TConfig, TContext, TPreviousState> &
          HasStartAux<TStartAux>)[K]
      | undefined;
  };

  /** Utility interface that manages the type variance of {@link V2Builder}. */
  interface Variance<R> {
    readonly [V2BuilderSymbol.typeId]: {
      readonly _R: Types.Covariant<R>;
    };
  }
}

const isBuildStateFull = <TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux, TPreviousState>(
  buildState: V2Builder.PartialBuildState<
    TConfig,
    TContext,
    TSerialized,
    TSyncUpdate,
    TTransaction,
    TStartAux,
    TPreviousState
  >,
): buildState is V2Builder.FullBuildState<TConfig, TContext, TSerialized, TSyncUpdate, TTransaction, TStartAux> => {
  const allBuildStateKeys = [
    'syncService',
    'syncCapability',
    'transactingCapability',
    'coinSelection',
    'serializationCapability',
    'coinsAndBalancesCapability',
    'keysCapability',
    'transactionHistoryService',
  ] as const;
  /** This type will fail compilation if any key is omitted, letting the `isFull` check work properly */
  type _1 = Expect<
    Types.Equals<
      keyof V2Builder.FullBuildState<never, never, never, never, never, never>,
      ItemType<typeof allBuildStateKeys>
    >
  >;
  return allBuildStateKeys.every((key) => typeof buildState[key] == 'function');
};
