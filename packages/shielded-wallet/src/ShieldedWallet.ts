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
 * A shielded wallet that registers a variant for each epoch of the fork schedule and follows the chain across them.
 *
 * @remarks
 *   One wallet, three ledger versions. Below `forks.v9` the V1 variant reads the chain with the ledger version that
 *   produced it; from `forks.v9` the V2 variant does, and from `forks.v10` the V3 variant, each having been handed
 *   identity and a place in the timeline and nothing else. Which one is running is the runtime's business, not the
 *   application's: the wallet's public API speaks the SDK's own types (`ShieldedWalletTypes`) throughout except for the
 *   keys it is started with — one ledger version's per epoch, since that is where the epochs genuinely differ — and
 *   each variant takes its own from what the wallet retained.
 *
 *   `ShieldedWallet(configuration)` at the bottom is how this package ships it. `CustomForkingShieldedWallet` is the same
 *   wallet over builders the caller chooses, and `SingleVariantShieldedWallet.ts` is the composition that gives up the
 *   crossing to run one variant only.
 */
import type * as ledgerV10 from '@midnightntwrk/ledger-v10';
import type * as ledgerV8 from '@midnightntwrk/ledger-v8';
import type * as ledgerV9 from '@midnightntwrk/ledger-v9';
import {
  type AnyTx,
  type NetworkId,
  ProtocolVersion,
  type WalletTransactionUnwrapError,
  type UnprovenTx,
  WalletSeed,
  WalletTransaction,
  SnapshotFormat,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type ShieldedAddress } from '@midnightntwrk/wallet-sdk-address-format';
import {
  type ChainVersionProbe,
  makeIndexerChainVersionProbe,
} from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { type Runtime, WalletBuilder } from '@midnightntwrk/wallet-sdk-runtime';
import {
  StartMaterial,
  Variant,
  type VariantBuilder,
  type WalletLike,
  type WalletRuntimeError,
} from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { EitherOps, HList } from '@midnightntwrk/wallet-sdk-utilities';
import { Duration, Effect, Either, Match, Option, Ref, type Scope, pipe } from 'effect';
import * as rx from 'rxjs';
import { type UnsupportedSnapshotVersionError, variantForSnapshot } from './Restore.js';
import {
  type DefaultShieldedConfiguration,
  type ShieldedBalancingResult,
  ShieldedWalletState,
  type ShieldedWalletAPI,
} from './ShieldedWalletAPI.js';
import { CoreWallet as V1CoreWallet, V1Builder, V1Tag, type V1Variant } from './v1/index.js';
import { type WalletSyncUpdate as V1SyncUpdate } from './v1/Sync.js';
import { CoreWallet as V2CoreWallet, Migration as V2Migration, V2Builder, V2Tag, type V2Variant } from './v2/index.js';
import { type WalletSyncUpdate as V2SyncUpdate } from './v2/Sync.js';
import { CoreWallet as V3CoreWallet, Migration as V3Migration, V3Builder, V3Tag, type V3Variant } from './v3/index.js';
import { type WalletSyncUpdate as V3SyncUpdate } from './v3/Sync.js';
import { type TokenTransfer } from './types/ShieldedWalletTypes.js';
import { type WalletError as V1WalletError } from './v1/WalletError.js';
import { type WalletError as V2WalletError } from './v2/WalletError.js';
import { type WalletError as V3WalletError } from './v3/WalletError.js';

/**
 * What restoring a shielded wallet from a snapshot can fail with.
 *
 * @remarks
 *   Two failures, and they mean different things. The snapshot may declare a protocol version no registered variant
 *   reads, which is a fact about this build of the SDK rather than about the snapshot; or the variant that owns it may
 *   be unable to make sense of the bytes, which is a fact about the snapshot. Either is an ordinary thing to meet when
 *   restoring something a user supplied, which is why `tryRestore` reports them rather than throwing.
 */
export type ShieldedRestoreError = UnsupportedSnapshotVersionError | V1WalletError | V2WalletError | V3WalletError;

/**
 * What a transacting call can fail with.
 *
 * @remarks
 *   Two failures beyond the variant's own: the wallet may hold no key material the current variant can use, and a
 *   transaction handed in may have been built in another epoch than the current variant's, which it cannot read.
 */
type TransactingError =
  V2WalletError | V3WalletError | StartMaterial.MissingStartAuxError | WalletTransactionUnwrapError;

/** The V1 variant a forking shielded wallet registers: the one that reads the chain below `forks.v9`. */
export type V1ShieldedVariant<TSyncUpdate> = V1Variant<
  string,
  TSyncUpdate,
  ledgerV8.FinalizedTransaction,
  ledgerV8.ZswapSecretKeys
>;

/** The V2 variant a forking shielded wallet registers: the one the V1 wallet is migrated into at `forks.v9`. */
export type V2ShieldedVariant<TSyncUpdate> = V2Variant<
  string,
  TSyncUpdate,
  ledgerV9.FinalizedTransaction,
  ledgerV9.ZswapSecretKeys,
  V2Migration.PreviousLedgerWallet
>;

/** The V3 variant a forking shielded wallet registers: the one the V2 wallet is migrated into at `forks.v10`. */
export type V3ShieldedVariant<TSyncUpdate> = V3Variant<
  string,
  TSyncUpdate,
  ledgerV10.FinalizedTransaction,
  ledgerV10.ZswapSecretKeys,
  V3Migration.PreviousLedgerWallet
>;

/**
 * The sync update each variant of a forking shielded wallet reads the chain with, keyed by variant.
 *
 * @remarks
 *   A record rather than one type parameter per variant, keyed the way the variants are handed to
 *   {@link CustomForkingShieldedWallet}, so a variant added at a later fork adds a key rather than a position.
 */
export type ForkingShieldedSyncUpdates = Readonly<{ v1: unknown; v2: unknown; v3: unknown }>;

/** The variants a forking shielded wallet runs, in registration order. */
export type ForkingShieldedVariants<TSyncUpdates extends ForkingShieldedSyncUpdates> = [
  Variant.VersionedVariant<V1ShieldedVariant<TSyncUpdates['v1']>>,
  Variant.VersionedVariant<V2ShieldedVariant<TSyncUpdates['v2']>>,
  Variant.VersionedVariant<V3ShieldedVariant<TSyncUpdates['v3']>>,
];

/**
 * A variant builder registered together with the configuration it alone is built from.
 *
 * @remarks
 *   Per-variant rather than shared, because variants in different epochs can mean different and mutually unassignable
 *   things by the same configuration key — a `simulator` or an indexer connection belonging to one ledger version or
 *   another. A wallet-wide intersection of those is a configuration no single variant can consume.
 */
export type SelfConfiguredShieldedVariant<
  TVariant extends Variant.AnyVariant,
  TConfiguration extends object,
> = Readonly<{
  builder: VariantBuilder.VariantBuilder<TVariant, TConfiguration>;
  configuration: TConfiguration;
}>;

/** What a forking shielded wallet needs to know about itself, whatever its variants are built from. */
export type ForkingShieldedConfiguration = {
  networkId: NetworkId.NetworkId;
  /** Where each ledger version begins on this chain — see {@link ProtocolVersion.ForkSchedule}. */
  forks: ProtocolVersion.ForkSchedule;
  /**
   * How the wallet asks the chain which protocol version it is on, before it chooses a variant to start at.
   *
   * @remarks
   *   Optional, and best-effort where present: a wallet with no probe — or one whose probe does not answer in time —
   *   starts on the V1 variant and learns the version from the first event it sees, which is what a wallet with no
   *   history has always done. What a probe buys is the two things that guess costs: a hand-over per fork on every
   *   start on a chain already past it, and, on a chain that has shown this wallet no events at all, an epoch that
   *   never gets corrected.
   *
   *   Nothing about it can make a start fail. A rejection, a timeout, a version no registered variant covers: each leaves
   *   the wallet exactly where a wallet that never asked would be.
   */
  chainVersionProbe?: ChainVersionProbe;
};

/**
 * One ledger version's shielded key objects per epoch of the fork schedule.
 *
 * @remarks
 *   Every epoch is required. A caller holding key objects rather than a seed has to hold all of them, because each
 *   belongs to a different ledger runtime and none can be derived from another; a product with one optional would let a
 *   wallet be built that cannot read part of the chain, which is the shape this replaced.
 */
export type ShieldedKeysByEpoch = Readonly<{
  /** The ledger-v8's Zswap secret keys. */
  v8: ledgerV8.ZswapSecretKeys;
  /** The ledger-v9's Zswap secret keys. */
  v9: ledgerV9.ZswapSecretKeys;
  /** The ledger-v10's Zswap secret keys. */
  v10: ledgerV10.ZswapSecretKeys;
}>;

/**
 * A running shielded wallet that spans the epochs of a fork schedule.
 *
 * @remarks
 *   Started with one ledger version's keys per epoch, because any of them may be the one that runs: a wallet restored
 *   from a snapshot is on whichever variant wrote it, which its caller cannot be asked to know, and a wallet hands over
 *   to the next variant when the chain forks.
 */
export type ForkingShieldedWallet<TSyncUpdates extends ForkingShieldedSyncUpdates> = ShieldedWalletAPI<
  ShieldedKeysByEpoch,
  string
> &
  WalletLike.WalletLike<ForkingShieldedVariants<TSyncUpdates>>;

/** The class a forking shielded wallet is started from. */
export interface ForkingShieldedWalletClass<
  TSyncUpdates extends ForkingShieldedSyncUpdates,
  TConfiguration extends ForkingShieldedConfiguration = ForkingShieldedConfiguration,
> extends WalletLike.BaseWalletClass<ForkingShieldedVariants<TSyncUpdates>, TConfiguration> {
  /**
   * Builds a wallet from a seed, and keeps the keys each ledger version derives from it, not the seed itself.
   *
   * @remarks
   *   The only start that can follow the chain the whole way. The seed is the one piece of key material that crosses a
   *   fork — each variant derives its own from it — so a wallet built this way can synchronize in every epoch.
   *
   *   Asynchronous because choosing where to begin can mean asking the chain: with a
   *   {@link ForkingShieldedConfiguration.chainVersionProbe} configured, the wallet starts at the variant that owns the
   *   version the chain reports, from the first moment. Without one, or when the question goes unanswered, it begins on
   *   the V1 variant and is handed over at each fork the chain reports it is past — on a chain that has already forked,
   *   the first batch it sees.
   * @param seed The seed to derive every ledger version's keys from.
   * @returns A wallet started at the variant the chain is on, or on the V1 variant when the chain was not asked or did
   *   not say.
   */
  startWithSeed(seed: Uint8Array): Promise<ForkingShieldedWallet<TSyncUpdates>>;
  /**
   * Builds a wallet from key objects of every ledger version.
   *
   * @remarks
   *   The escape hatch for a caller that will not hand over a seed. Every epoch's keys are required, and that is the
   *   whole point: key objects belong to one ledger version's runtime, so a wallet missing one epoch's could not read
   *   that part of the chain — and a partial product here would be exactly the foot-gun the single-key start was. It
   *   costs the caller an import of every ledger package and the same derivation done once per ledger; a seed costs
   *   neither.
   * @param keys One ledger version's Zswap secret keys per epoch.
   * @returns A wallet started at the variant the chain is on, or on the V1 variant — where a wallet with no history
   *   belongs — when the chain was not asked or did not say.
   */
  startWithKeys(keys: ShieldedKeysByEpoch): Promise<ForkingShieldedWallet<TSyncUpdates>>;
  /**
   * Restores a wallet from a snapshot, into whichever registered variant wrote it.
   *
   * @param serializedState The serialized wallet state.
   * @returns A wallet started from that state, on the variant that owns its protocol version.
   * @throws UnsupportedSnapshotVersionError if the snapshot declares a version no registered variant reads.
   */
  restore(serializedState: string): ForkingShieldedWallet<TSyncUpdates>;
  /**
   * Restores a wallet from a snapshot, reporting what it could not read rather than throwing.
   *
   * @remarks
   *   Additive alongside {@link restore}, which is unchanged and still the right shape for a snapshot the application has
   *   just written itself. This is the shape for one it has not: a snapshot a user supplied, or one written by a build
   *   of the SDK that is no longer the one running, where "I cannot read this" is an ordinary answer rather than a bug.
   *   The two cannot disagree — `restore` is this, with the reason thrown.
   * @param serializedState The serialized wallet state.
   * @returns A wallet started from that state, or the reason the snapshot could not be read. See
   *   {@link ShieldedRestoreError}.
   */
  tryRestore(serializedState: string): Either.Either<ForkingShieldedWallet<TSyncUpdates>, ShieldedRestoreError>;
}

/**
 * Builds a shielded wallet class over a variant for each epoch of the fork schedule.
 *
 * @remarks
 *   Where each variant begins is `configuration.forks` and nothing else: the V1 variant is registered from the minimum
 *   supported version, the V2 one from `forks.v9` and the V3 one from `forks.v10`, so the version at which the runtime
 *   hands over and the version at which each variant stops applying are the same number, taken from one place.
 *
 *   Each variant is built from its own configuration. What the wallet layer needs — the network it is on and where the
 *   forks lie — it takes separately, because no variant knows there is another one.
 * @example
 *   ```typescript
 *   const Wallet = CustomForkingShieldedWallet(
 *     { networkId, forks },
 *     {
 *       v1: { builder: new V1Builder().withDefaults(), configuration: v1Configuration },
 *       v2: { builder: new V2Builder().withDefaults().withMigration(makeV2Migration), configuration: v2Configuration },
 *       v3: { builder: new V3Builder().withDefaults().withMigration(makeV3Migration), configuration: v3Configuration },
 *     },
 *   );
 *   const wallet = await Wallet.startWithSeed(seed);
 *   ```;
 *
 * @param configuration What the wallet layer needs: the network, and where the forks lie.
 * @param variants Each variant with the configuration it is built from, keyed by variant.
 * @returns The wallet class.
 */
export function CustomForkingShieldedWallet<
  TV1SyncUpdate,
  TV2SyncUpdate,
  TV3SyncUpdate,
  TV1Config extends object,
  TV2Config extends object,
  TV3Config extends object,
  TConfiguration extends ForkingShieldedConfiguration = ForkingShieldedConfiguration,
>(
  configuration: TConfiguration,
  variants: Readonly<{
    /** The variant that reads the chain below `forks.v9`, on ledger-v8. */
    v1: SelfConfiguredShieldedVariant<V1ShieldedVariant<TV1SyncUpdate>, TV1Config>;
    /** The variant that reads it from `forks.v9` until `forks.v10`, on ledger-v9. */
    v2: SelfConfiguredShieldedVariant<V2ShieldedVariant<TV2SyncUpdate>, TV2Config>;
    /** The variant that reads it from `forks.v10`, on ledger-v10. */
    v3: SelfConfiguredShieldedVariant<V3ShieldedVariant<TV3SyncUpdate>, TV3Config>;
  }>,
): ForkingShieldedWalletClass<Readonly<{ v1: TV1SyncUpdate; v2: TV2SyncUpdate; v3: TV3SyncUpdate }>, TConfiguration> {
  // One type parameter per variant rather than the record the result is keyed by, because each is inferred from the
  // builder handed in under its key, and TypeScript does not infer a type parameter through an indexed access into it.
  type SyncUpdates = Readonly<{ v1: TV1SyncUpdate; v2: TV2SyncUpdate; v3: TV3SyncUpdate }>;
  type Variants = ForkingShieldedVariants<SyncUpdates>;

  // Registered through the shape the builder states rather than through the one this function was handed. The two are
  // the same builder; what is dropped is the configuration *type*, which the parameter types have already paired with
  // its builder — and which, left generic, keeps `build`'s "nothing further is owed" argument list unresolvable.
  const v1Builder: VariantBuilder.VariantBuilder<V1ShieldedVariant<TV1SyncUpdate>, object> = variants.v1.builder;
  const v2Builder: VariantBuilder.VariantBuilder<V2ShieldedVariant<TV2SyncUpdate>, object> = variants.v2.builder;
  const v3Builder: VariantBuilder.VariantBuilder<V3ShieldedVariant<TV3SyncUpdate>, object> = variants.v3.builder;

  const BaseWallet: WalletLike.BaseWalletClass<Variants> = WalletBuilder.init()
    .withVariant(ProtocolVersion.MinSupportedVersion, v1Builder, variants.v1.configuration)
    .withVariant(configuration.forks.v9, v2Builder, variants.v2.configuration)
    .withVariant(configuration.forks.v10, v3Builder, variants.v3.configuration)
    .build();

  const registered = BaseWallet.allVariantsRecord();

  /**
   * The key material this wallet holds: one ledger version's keys per epoch of the fork schedule, or none.
   *
   * @remarks
   *   Every epoch or none, because every start hands over all of them: key objects belong to one ledger version's runtime
   *   and cannot be converted, so a wallet missing one epoch's could not read that part of the chain, and there is no
   *   way to give it them.
   *
   *   A seed is not among them. A seed can produce any epoch's keys, so a wallet given one derives them all at once and
   *   keeps the results — which is the same capability with a shorter-lived secret, since from that moment the seed is
   *   not this wallet's to hold.
   */
  type RetainedKeys = Option.Option<ShieldedKeysByEpoch>;

  /** Every epoch's keys, derived from one seed. */
  const keysFromSeed = (seed: WalletSeed.WalletSeed): ShieldedKeysByEpoch => ({
    v8: registered[V1Tag].variant.startAux.fromSeed(seed),
    v9: registered[V2Tag].variant.startAux.fromSeed(seed),
    v10: registered[V3Tag].variant.startAux.fromSeed(seed),
  });

  /** One epoch's share of what a wallet holds, or the reason it holds nothing: never started, or stopped. */
  const auxFor = <TAux>(
    retained: RetainedKeys,
    side: (keys: ShieldedKeysByEpoch) => TAux,
    variantTag: symbol,
  ): Either.Either<TAux, StartMaterial.MissingStartAuxError> =>
    Either.fromOption(
      Option.map(retained, side),
      () =>
        new StartMaterial.MissingStartAuxError({
          message:
            `This wallet holds no key material: it has not been started, or it has been stopped. Start it before ` +
            `asking it to synchronize or to build a transaction.`,
          variantTag,
        }),
    );

  const v8Aux = (retained: RetainedKeys): Either.Either<ledgerV8.ZswapSecretKeys, StartMaterial.MissingStartAuxError> =>
    auxFor(retained, (keys) => keys.v8, V1Tag);

  const v9Aux = (retained: RetainedKeys): Either.Either<ledgerV9.ZswapSecretKeys, StartMaterial.MissingStartAuxError> =>
    auxFor(retained, (keys) => keys.v9, V2Tag);

  const v10Aux = (
    retained: RetainedKeys,
  ): Either.Either<ledgerV10.ZswapSecretKeys, StartMaterial.MissingStartAuxError> =>
    auxFor(retained, (keys) => keys.v10, V3Tag);

  /**
   * The protocol versions each variant owns, and the version a transaction it builds is stamped with.
   *
   * @remarks
   *   The stamp is the version at which the variant that built the transaction became current — the floor of its epoch —
   *   rather than the block height the chain happened to be at. Every decision the stamp is later read for asks which
   *   epoch the bytes belong to: which prover proves them, which validator checks them, which variant may unwrap them.
   *   The epoch floor is the one value guaranteed to answer that the same way as any other version in the same epoch,
   *   and it is derived here from the same `forks` the variants are registered at.
   */
  const v8Epoch = ProtocolVersion.epochIn(ProtocolVersion.MinSupportedVersion, configuration.forks);
  const v9Epoch = ProtocolVersion.epochIn(configuration.forks.v9, configuration.forks);
  const v10Epoch = ProtocolVersion.epochIn(configuration.forks.v10, configuration.forks);
  const [v8Stamp] = v8Epoch;
  const [v9Stamp] = v9Epoch;
  const [v10Stamp] = v10Epoch;

  /** Seals a balancing result, which is absent when the wallet had nothing of its own to add. */
  const sealV8 = (result: ledgerV8.UnprovenTransaction | undefined): ShieldedBalancingResult =>
    result === undefined ? undefined : WalletTransaction.adopt('Unproven', result, v8Stamp);

  const sealV9 = (result: ledgerV9.UnprovenTransaction | undefined): ShieldedBalancingResult =>
    result === undefined ? undefined : WalletTransaction.adopt('Unproven', result, v9Stamp);

  const sealV10 = (result: ledgerV10.UnprovenTransaction | undefined): ShieldedBalancingResult =>
    result === undefined ? undefined : WalletTransaction.adopt('Unproven', result, v10Stamp);

  /**
   * How long a start waits for the chain to say which version it is on.
   *
   * @remarks
   *   Short, because what is being bought is small: the alternative to an answer is the hand-over this wallet has always
   *   done, which costs one migration per fork the chain is past and no correctness on a chain that produces events. It
   *   is a ceiling rather than a typical cost — an unreachable indexer refuses a connection long before this — and it
   *   exists so that a probe which neither answers nor fails cannot hold a start open indefinitely.
   */
  const probeTimeout = Duration.seconds(5);

  /** Where a start begins, when the chain answered for it. */
  type ProbedStart = Readonly<{
    version: ProtocolVersion.ProtocolVersion;
    variant: HList.Each<Variants>;
  }>;

  /**
   * The variant the chain's current version belongs to, or nothing.
   *
   * @remarks
   *   Nothing covers every way the question can fail to produce an answer, and they are deliberately not distinguished:
   *   no probe configured, a probe that rejected, a probe that outlived the wallet's patience, or a version no
   *   registered variant claims. Each means the same thing to a caller — start where a wallet with no history starts —
   *   and none of them is a reason to fail.
   */
  const probedStart: Effect.Effect<Option.Option<ProbedStart>> =
    configuration.chainVersionProbe === undefined
      ? Effect.succeedNone
      : pipe(
          Effect.tryPromise(configuration.chainVersionProbe),
          Effect.timeout(probeTimeout),
          Effect.map((version) =>
            Option.map(BaseWallet.variantFor(version), (variant): ProbedStart => ({ version, variant })),
          ),
          Effect.orElseSucceed(() => Option.none<ProbedStart>()),
        );

  /**
   * A fresh state of the variant a probed start begins at, recording the version the chain reported.
   *
   * @remarks
   *   Built exactly as the head-variant boot path builds its own — an empty state of that variant, from that ledger
   *   version's keys — and then annotated with the observed version, which is what keeps a variant from starting
   *   outside its own activation range and signalling backwards on sight.
   */
  const freshStateAt = (
    variant: HList.Each<Variants>,
    keys: ShieldedKeysByEpoch,
    version: ProtocolVersion.ProtocolVersion,
  ): V1CoreWallet | V2CoreWallet | V3CoreWallet =>
    Match.value(Variant.getVersionedVariantTag(variant)).pipe(
      Match.when(V3Tag, () =>
        V3CoreWallet.withProtocolVersion(V3CoreWallet.initEmpty(keys.v10, configuration.networkId), version),
      ),
      Match.when(V2Tag, () =>
        V2CoreWallet.withProtocolVersion(V2CoreWallet.initEmpty(keys.v9, configuration.networkId), version),
      ),
      Match.orElse(() =>
        V1CoreWallet.withProtocolVersion(V1CoreWallet.initEmpty(keys.v8, configuration.networkId), version),
      ),
    );

  return class ForkingShieldedWalletImplementation extends BaseWallet implements ForkingShieldedWallet<SyncUpdates> {
    static readonly configuration: TConfiguration = configuration;

    /**
     * Starts at the variant the chain says it is on, or at the head variant when it does not say.
     *
     * @remarks
     *   The second branch is the whole of this wallet's previous behaviour, unchanged and reached whenever the chain was
     *   not asked or did not answer: the V1 variant, an empty state, and a hand-over on the first batch that reports a
     *   version it does not own.
     * @param keys One ledger version's keys per epoch, since any epoch may be the one that runs.
     * @returns The started wallet.
     */
    static #startProbed(keys: ShieldedKeysByEpoch): Promise<ForkingShieldedWalletImplementation> {
      return pipe(
        probedStart,
        Effect.map(
          Option.match({
            onNone: () =>
              ForkingShieldedWalletImplementation.startFirst(
                ForkingShieldedWalletImplementation,
                V1CoreWallet.initEmpty(keys.v8, configuration.networkId),
              ),
            onSome: ({ version, variant }) =>
              ForkingShieldedWalletImplementation.startAtVariant(
                ForkingShieldedWalletImplementation,
                variant,
                freshStateAt(variant, keys, version),
              ),
          }),
        ),
        Effect.runPromise,
      );
    }

    static async startWithSeed(seed: Uint8Array): Promise<ForkingShieldedWalletImplementation> {
      const derived = keysFromSeed(WalletSeed.WalletSeed(seed));
      const wallet = await ForkingShieldedWalletImplementation.#startProbed(derived);
      // Every epoch's keys derived here and now, and the seed reference dropped with this frame: from this point the wallet
      // holds key objects only, which is strictly less than it held before and does the same work.
      wallet.#retainKeys(derived);
      return wallet;
    }

    static async startWithKeys(keys: ShieldedKeysByEpoch): Promise<ForkingShieldedWalletImplementation> {
      const wallet = await ForkingShieldedWalletImplementation.#startProbed(keys);
      wallet.#retainKeys(keys);
      return wallet;
    }

    /**
     * The registered variant a snapshot names as its writer, if that variant is registered.
     *
     * @remarks
     *   Snapshots name their writer by the ordinal in the variant's name, and each variant registers under its tag; this
     *   is the one place the two are paired, so routing can send a snapshot home whatever version it carries.
     * @param writer The writer a snapshot names.
     * @returns That variant, or none when this composition does not register it.
     */
    static variantWrittenBy(
      writer: SnapshotFormat.SnapshotWriter,
    ): ReturnType<typeof ForkingShieldedWalletImplementation.variantFor> {
      // Exhaustive on purpose: a writer added to `SNAPSHOT_WRITERS` must fail here at compile time, never fall
      // through to a variant that did not write the snapshot.
      const tag = Match.value(writer).pipe(
        Match.when(SnapshotFormat.V1_SNAPSHOT_WRITER, () => V1Tag),
        Match.when(SnapshotFormat.V2_SNAPSHOT_WRITER, () => V2Tag),
        Match.when(SnapshotFormat.V3_SNAPSHOT_WRITER, () => V3Tag),
        Match.exhaustive,
      );
      return Option.fromNullable(
        ForkingShieldedWalletImplementation.allVariants().find(
          (variant) => Variant.getVersionedVariantTag(variant) === tag,
        ),
      );
    }

    static tryRestore(
      serializedState: string,
    ): Either.Either<ForkingShieldedWalletImplementation, ShieldedRestoreError> {
      const headVariant = HList.head(ForkingShieldedWalletImplementation.allVariants());
      return variantForSnapshot(
        serializedState,
        (version) => ForkingShieldedWalletImplementation.variantFor(version),
        headVariant,
        (writer) => ForkingShieldedWalletImplementation.variantWrittenBy(writer),
        // Each variant's activation as registered here, so a writer never takes a snapshot from below its own range.
        (variant) => variant.sinceVersion,
      ).pipe(
        // Stated with its result type because the resolved variant is any of the three, so its deserializer is any of
        // theirs: what comes back is a state of whichever one wrote the snapshot, which is what `startAtVariant` takes.
        Either.flatMap((variant): Either.Either<ForkingShieldedWalletImplementation, ShieldedRestoreError> => {
          // Annotated rather than inferred for the same reason.
          const deserialized: Either.Either<V1CoreWallet | V2CoreWallet | V3CoreWallet, ShieldedRestoreError> =
            variant.variant.deserializeState(serializedState);
          return Either.map(deserialized, (state) =>
            ForkingShieldedWalletImplementation.startAtVariant(ForkingShieldedWalletImplementation, variant, state),
          );
        }),
      );
    }

    static restore(serializedState: string): ForkingShieldedWalletImplementation {
      return Either.getOrThrowWith(ForkingShieldedWalletImplementation.tryRestore(serializedState), (error) => error);
    }

    readonly state: rx.Observable<ShieldedWalletState<string>>;

    /**
     * What the application started this wallet with, kept so synchronization can be started again.
     *
     * @remarks
     *   A migration starts a fresh variant whose sync has never run, and sync needs key material that is deliberately
     *   absent from anything the wallet serializes — so every epoch's are kept, the one the next variant takes among
     *   them. Cleared by {@link stop} so a stopped wallet cannot be resurrected by a late activation.
     */
    readonly #retainedKeys = Ref.unsafeMake<RetainedKeys>(Option.none());

    /** Remembers key material for every epoch of the fork schedule. */
    #retainKeys(keys: ShieldedKeysByEpoch): void {
      Ref.set(this.#retainedKeys, Option.some(keys)).pipe(Effect.runSync);
    }

    /**
     * Starts synchronization on a variant that has just become current, with key material it can use.
     *
     * @param running The variant to start.
     * @param auxFor That variant's own resolution of what it can be started with.
     */
    #resumeSyncOn<TStartAux>(
      running: { startSyncInBackground: (aux: TStartAux) => Effect.Effect<void> },
      keysFor: (retained: RetainedKeys) => Either.Either<TStartAux, StartMaterial.MissingStartAuxError>,
    ): Effect.Effect<void, StartMaterial.MissingStartAuxError> {
      return Ref.get(this.#retainedKeys).pipe(
        Effect.flatMap((retained) =>
          // Stopped, or never started: there is nothing to resume and nothing to resume it with.
          Option.isNone(retained)
            ? Effect.void
            : EitherOps.toEffect(keysFor(retained)).pipe(Effect.flatMap((aux) => running.startSyncInBackground(aux))),
        ),
      );
    }

    /**
     * Whether the activation watcher has been registered.
     *
     * @remarks
     *   Registration is per wallet, not per `start`: watchers accumulate, so registering on every call would restart sync
     *   once per historical `start` on the next activation. Flipped with `getAndSet` so concurrent `start` calls cannot
     *   both observe it unset.
     */
    readonly #watcherRegistered = Ref.unsafeMake(false);

    constructor(runtime: Runtime.Runtime<Variants>, scope: Scope.CloseableScope) {
      super(runtime, scope);
      this.state = this.rawState.pipe(
        rx.map((emission) =>
          // The capabilities that understand a state and the state itself are chosen together, in the branch where
          // the producing variant is known. The variants' capability types are structurally identical, so a capability
          // of one would type-check against a state of another and be wrong at runtime.
          emission.variantTag === V3Tag
            ? ShieldedWalletState.fromVariant(registered[V3Tag].variant, emission)
            : emission.variantTag === V2Tag
              ? ShieldedWalletState.fromVariant(registered[V2Tag].variant, emission)
              : ShieldedWalletState.fromVariant(registered[V1Tag].variant, emission),
        ),
        rx.shareReplay({ refCount: true, bufferSize: 1 }),
      );
    }

    /**
     * Everything a start does once the wallet holds its key material: watch for the next variant, synchronize on this
     * one.
     *
     * @remarks
     *   The watcher is registered before the first dispatch and only once per wallet: `onVariantActivation` resolves only
     *   after its subscription is live, so an activation racing a start is queued rather than missed, and watchers
     *   accumulate, so registering per call would restart synchronization once per historical start.
     *
     *   Every branch of the dispatch resolves its keys from what was retained rather than from what the caller passed,
     *   because the variant that is current is not the caller's to know: a wallet restored below `forks.v9` is on the
     *   ledger-v8 one whatever the application holds.
     */
    #startSynchronizing(): Effect.Effect<void, StartMaterial.MissingStartAuxError | WalletRuntimeError> {
      return Effect.gen(this, function* () {
        const alreadyRegistered = yield* Ref.getAndSet(this.#watcherRegistered, true);
        if (!alreadyRegistered) {
          yield* this.runtime.onVariantActivation({
            [V1Tag]: (v1) => this.#resumeSyncOn(v1, v8Aux),
            [V2Tag]: (v2) => this.#resumeSyncOn(v2, v9Aux),
            [V3Tag]: (v3) => this.#resumeSyncOn(v3, v10Aux),
          });
        }

        yield* this.runtime.dispatch({
          [V1Tag]: (v1) => this.#resumeSyncOn(v1, v8Aux),
          [V2Tag]: (v2) => this.#resumeSyncOn(v2, v9Aux),
          [V3Tag]: (v3) => this.#resumeSyncOn(v3, v10Aux),
        });
      });
    }

    /**
     * Starts background synchronization on whichever variant is current, and keeps the keys for the next one.
     *
     * @remarks
     *   Every epoch's keys are retained, replacing whatever the wallet held before: the variant that is current takes its
     *   own now, and the later ones are there for the hand-overs. A wallet restored from a snapshot written below
     *   `forks.v9` is on the V1 variant whatever its caller holds, so the ledger-v8 keys are what let it finish that
     *   stretch.
     * @param keys One ledger version's Zswap secret keys per epoch.
     */
    start(keys: ShieldedKeysByEpoch): Promise<void> {
      return Effect.gen(this, function* () {
        yield* Ref.set(this.#retainedKeys, Option.some(keys));
        yield* this.#startSynchronizing();
      }).pipe(Effect.runPromise);
    }

    async stop(): Promise<void> {
      // Released before the runtime is torn down: the key material outlives neither the wallet nor an in-flight
      // activation.
      Ref.set(this.#retainedKeys, Option.none()).pipe(Effect.runSync);
      await super.stop();
    }

    /**
     * The key material the variant that is current can use, from what this wallet retained.
     *
     * @remarks
     *   Transacting needs the same secrets synchronization does, and for the same reason: coin selection reads coins only
     *   their owner can decrypt. A wallet that was never started, or has been stopped, has none and says so by name.
     */
    #requireAux<TAux>(
      keysFor: (retained: RetainedKeys) => Either.Either<TAux, StartMaterial.MissingStartAuxError>,
    ): Effect.Effect<TAux, StartMaterial.MissingStartAuxError> {
      return Ref.get(this.#retainedKeys).pipe(Effect.flatMap((retained) => EitherOps.toEffect(keysFor(retained))));
    }

    /**
     * Balances a transaction with shielded coins, in whichever epoch it was built.
     *
     * @param tx The transaction to balance, which must have been built in the epoch this wallet is currently in.
     * @param ttl The transaction's TTL, which caps how long the coins it spends stay booked.
     * @returns The balancing transaction, stamped with the version it was built at, or nothing when none is needed.
     */
    balanceTransaction(tx: AnyTx, ttl?: Date): Promise<ShieldedBalancingResult> {
      return this.runtime
        .dispatch<ShieldedBalancingResult, TransactingError>({
          [V1Tag]: (v1) =>
            Effect.all([
              this.#requireAux(v8Aux),
              EitherOps.toEffect(
                WalletTransaction.unwrapWithin<
                  ledgerV8.Transaction<ledgerV8.Signaturish, ledgerV8.Proofish, ledgerV8.Bindingish>
                >(tx, v8Epoch),
              ),
            ]).pipe(
              Effect.flatMap(([keys, unwrapped]) => v1.balanceTransaction(keys, unwrapped, ttl)),
              Effect.map(sealV8),
            ),
          [V2Tag]: (v2) =>
            Effect.all([
              this.#requireAux(v9Aux),
              EitherOps.toEffect(
                WalletTransaction.unwrapWithin<
                  ledgerV9.Transaction<ledgerV9.Signaturish, ledgerV9.Proofish, ledgerV9.Bindingish>
                >(tx, v9Epoch),
              ),
            ]).pipe(
              Effect.flatMap(([keys, unwrapped]) => v2.balanceTransaction(keys, unwrapped, ttl)),
              Effect.map(sealV9),
            ),
          [V3Tag]: (v3) =>
            Effect.all([
              this.#requireAux(v10Aux),
              EitherOps.toEffect(
                WalletTransaction.unwrapWithin<
                  ledgerV10.Transaction<ledgerV10.Signaturish, ledgerV10.Proofish, ledgerV10.Bindingish>
                >(tx, v10Epoch),
              ),
            ]).pipe(
              Effect.flatMap(([keys, unwrapped]) => v3.balanceTransaction(keys, unwrapped, ttl)),
              Effect.map(sealV10),
            ),
        })
        .pipe(Effect.runPromise);
    }

    transferTransaction(outputs: readonly TokenTransfer[], ttl?: Date): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            this.#requireAux(v8Aux).pipe(
              Effect.flatMap((keys) => v1.transferTransaction(keys, outputs, ttl)),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v8Stamp)),
            ),
          [V2Tag]: (v2) =>
            this.#requireAux(v9Aux).pipe(
              Effect.flatMap((keys) => v2.transferTransaction(keys, outputs, ttl)),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v9Stamp)),
            ),
          [V3Tag]: (v3) =>
            this.#requireAux(v10Aux).pipe(
              Effect.flatMap((keys) => v3.transferTransaction(keys, outputs, ttl)),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v10Stamp)),
            ),
        })
        .pipe(Effect.runPromise);
    }

    initSwap(
      desiredInputs: Record<ledgerV9.RawTokenType, bigint>,
      desiredOutputs: readonly TokenTransfer[],
      ttl?: Date,
    ): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            this.#requireAux(v8Aux).pipe(
              Effect.flatMap((keys) => v1.initSwap(keys, desiredInputs, desiredOutputs, ttl)),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v8Stamp)),
            ),
          [V2Tag]: (v2) =>
            this.#requireAux(v9Aux).pipe(
              Effect.flatMap((keys) => v2.initSwap(keys, desiredInputs, desiredOutputs, ttl)),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v9Stamp)),
            ),
          [V3Tag]: (v3) =>
            this.#requireAux(v10Aux).pipe(
              Effect.flatMap((keys) => v3.initSwap(keys, desiredInputs, desiredOutputs, ttl)),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v10Stamp)),
            ),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Un-records a transaction this wallet produced, releasing the coins it had booked.
     *
     * @remarks
     *   A transaction built in another epoch is not one the current variant could have booked coins for, so there is
     *   nothing of it to release and this resolves having done nothing. That is the one place a version mismatch is not
     *   an error: the facade reverts all three wallets together when a submission fails in a way that proves no block
     *   holds the transaction, and a refusal here would strand that whole path over a transaction this wallet was never
     *   holding anything for.
     *
     *   The coins an earlier ledger version's transaction did book are not left behind by that no-op: they crossed the
     *   fork as reservations, and the first sync update after the crossing releases every one of them, because no
     *   transaction of that ledger version can be included any more (`CoreWallet.completeCrossing` in `v2` and `v3`).
     * @param transaction The transaction to un-record.
     */
    revertTransaction(transaction: AnyTx): Promise<void> {
      return this.runtime
        .dispatch<void, TransactingError>({
          [V1Tag]: (v1) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV8.Transaction<ledgerV8.Signaturish, ledgerV8.Proofish, ledgerV8.Bindingish>
              >(transaction, v8Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v1.revertTransaction(unwrapped) },
            ),
          [V2Tag]: (v2) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV9.Transaction<ledgerV9.Signaturish, ledgerV9.Proofish, ledgerV9.Bindingish>
              >(transaction, v9Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v2.revertTransaction(unwrapped) },
            ),
          [V3Tag]: (v3) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV10.Transaction<ledgerV10.Signaturish, ledgerV10.Proofish, ledgerV10.Bindingish>
              >(transaction, v10Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v3.revertTransaction(unwrapped) },
            ),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Releases the coins a transaction booked in the fallible segments the chain did not apply.
     *
     * @remarks
     *   For a transaction that landed as a partial success: its guaranteed section and its successful fallible segments
     *   were applied, so the coins they spent stay booked until sync settles them. Only the coins spent in the fallible
     *   offers of `failedSegments` were never spent, and only those become available again. A segment id the
     *   transaction has no fallible offer for is ignored.
     *
     *   As with {@link revertTransaction}, a transaction built in another epoch is not one the current variant could have
     *   booked coins for, so this resolves having done nothing.
     * @example
     *   await wallet.revertFailedSegments(transaction, [1, 3]);
     *
     * @param transaction The transaction whose failed segments to release.
     * @param failedSegments The ids of the fallible segments the chain did not apply.
     * @returns A promise that resolves once the coins are released.
     */
    revertFailedSegments(transaction: AnyTx, failedSegments: ReadonlyArray<number>): Promise<void> {
      return this.runtime
        .dispatch<void, TransactingError>({
          [V1Tag]: (v1) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV8.Transaction<ledgerV8.Signaturish, ledgerV8.Proofish, ledgerV8.Bindingish>
              >(transaction, v8Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v1.revertFailedSegments(unwrapped, failedSegments) },
            ),
          [V2Tag]: (v2) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV9.Transaction<ledgerV9.Signaturish, ledgerV9.Proofish, ledgerV9.Bindingish>
              >(transaction, v9Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v2.revertFailedSegments(unwrapped, failedSegments) },
            ),
          [V3Tag]: (v3) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV10.Transaction<ledgerV10.Signaturish, ledgerV10.Proofish, ledgerV10.Bindingish>
              >(transaction, v10Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v3.revertFailedSegments(unwrapped, failedSegments) },
            ),
        })
        .pipe(Effect.runPromise);
    }

    waitForSyncedState(allowedGap: bigint = 0n): Promise<ShieldedWalletState<string>> {
      return rx.firstValueFrom(this.state.pipe(rx.filter((state) => state.progress.isCompleteWithin(allowedGap))));
    }

    /**
     * Serializes the most recent state. It's preferable to use [[ShieldedWalletState.serialize]] instead, to know
     * exactly which state is serialized.
     */
    serializeState(): Promise<string> {
      return rx.firstValueFrom(this.state).then((state) => state.serialize());
    }

    getAddress(): Promise<ShieldedAddress> {
      return rx.firstValueFrom(this.state).then((state) => state.address);
    }
  };
}

/** The sync updates of the variants this package ships, which all read the chain through the indexer. */
export type ShieldedSyncUpdates = Readonly<{ v1: V1SyncUpdate; v2: V2SyncUpdate; v3: V3SyncUpdate }>;

/** A shielded wallet built the way this package ships it: the default variant for each epoch of the fork schedule. */
export type ShieldedWallet = ForkingShieldedWallet<ShieldedSyncUpdates>;

/** The class {@link ShieldedWallet} builds. */
export type ShieldedWalletClass = ForkingShieldedWalletClass<ShieldedSyncUpdates, DefaultShieldedConfiguration>;

/**
 * Builds the shielded wallet this package ships: the default variant for each epoch of `configuration.forks`.
 *
 * @remarks
 *   Every variant reads the chain through the indexer and records transaction history in the same storage; each is built
 *   from the same application configuration, because what they ask for happens to coincide. The V2 and V3 variants are
 *   registered with the cross-ledger migration, which is what makes each hand-over carry identity and a cursor onto a
 *   fresh state rather than start a wallet from nothing.
 *
 *   **Transacting works in every epoch**: the active variant builds with its own ledger and its own derived keys, and
 *   every result travels as a handle stamped with the epoch that built it. Proving a transaction still requires a
 *   proving server registered for the epoch that built it.
 *
 *   **The chain is asked where it is before a variant is chosen.** The indexer this wallet already syncs from answers
 *   which protocol version the chain is on, so a start on a chain past a fork begins on the variant that owns it rather
 *   than handing over immediately. An application that would rather ask something else — a cache, a value it already
 *   holds — supplies its own `chainVersionProbe`; one whose chain cannot be reached loses nothing, because the answer
 *   is best-effort and its absence is the behaviour this wallet had before.
 * @example
 *   ```typescript
 *   const Wallet = ShieldedWallet({ ...configuration, forks: ProtocolVersion.NativeForkSchedule });
 *   const wallet = await Wallet.startWithSeed(seed);
 *   ```;
 *
 * @param configuration What the wallet and its variants are built from, including where the forks lie.
 * @returns The wallet class.
 */
export function ShieldedWallet(configuration: DefaultShieldedConfiguration): ShieldedWalletClass {
  const withProbe: DefaultShieldedConfiguration = {
    ...configuration,
    chainVersionProbe: configuration.chainVersionProbe ?? makeIndexerChainVersionProbe(configuration),
  };
  return CustomForkingShieldedWallet(withProbe, {
    v1: { builder: new V1Builder().withDefaults(), configuration },
    v2: {
      builder: new V2Builder().withDefaults().withMigration(() => V2Migration.makeCrossLedgerMigration()),
      configuration,
    },
    v3: {
      builder: new V3Builder().withDefaults().withMigration(() => V3Migration.makeCrossLedgerMigration()),
      configuration,
    },
  });
}
