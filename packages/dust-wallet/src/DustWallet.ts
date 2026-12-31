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
 * A dust wallet that registers a variant for every ledger epoch and follows the chain across each fork.
 *
 * @remarks
 *   One wallet, three ledger versions. Below `forks.v9` the V1 variant reads the chain with the ledger version that
 *   produced it. From `forks.v9` the V2 variant does, having been handed identity and a place in the timeline and
 *   nothing else — the dust itself is re-discovered from the indexer's replay, which is what
 *   `test/forkSimulation.test.ts` proves. From `forks.v10` the V3 variant does, handed the dust itself as well, since
 *   the v10 fork keeps dust state as it was. Which variant is running is the runtime's business, not the application's:
 *   the wallet's public API speaks ledger-v9 throughout except for the keys it is started with — one ledger version's
 *   per epoch, since that is where the epochs genuinely differ — and each variant takes its own key from what the
 *   wallet retained.
 *
 *   `DustWallet(configuration)` at the bottom is how this package ships it. `CustomForkingDustWallet` is the same wallet
 *   over builders the caller chooses, and `SingleVariantDustWallet.ts` is the composition that gives up the crossing to
 *   run one variant only.
 */
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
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
import { type DustAddress } from '@midnightntwrk/wallet-sdk-address-format';
import {
  type ChainVersionProbe,
  makeIndexerChainVersionProbe,
} from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { type LedgerParametersCodec } from '@midnightntwrk/wallet-sdk-capabilities/codecs';
import * as Signatures from '@midnightntwrk/wallet-sdk-capabilities/signatures';
import { type Runtime, WalletBuilder } from '@midnightntwrk/wallet-sdk-runtime';
import {
  StartMaterial,
  Variant,
  type VariantBuilder,
  type WalletLike,
  type WalletRuntimeError,
} from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { type Clock, EitherOps, HList } from '@midnightntwrk/wallet-sdk-utilities';
import { Cause, Data, Duration, Effect, Either, Match, Option, Ref, type Scope, Stream, pipe } from 'effect';
import * as rx from 'rxjs';
import { type UnsupportedSnapshotVersionError, variantForSnapshot } from './Restore.js';
import {
  claimableFeePayment,
  type DefaultDustConfiguration,
  type DustGenerationRates,
  type DustWalletAPI,
  DustWalletState,
} from './DustWalletAPI.js';
import { runPromiseThrowingFailure } from './PromiseBoundary.js';
import {
  type AnyLedgerParameters,
  type BlockData as PricedBlockData,
} from '@midnightntwrk/wallet-sdk-capabilities/validation';
import { CoreWallet as V1CoreWallet, V1Builder, V1Tag, type V1Variant } from './v1/index.js';
import {
  defaultLedgerParametersCodecs as v1LedgerParametersCodecs,
  type WalletSyncUpdate as V1SyncUpdate,
} from './v1/Sync.js';
import { CoreWallet, Migration, V2Builder, V2Tag, type V2Variant } from './v2/index.js';
import {
  type DustTimelineSearchConfig,
  type DustTimelineStart,
  type NightUtxoSplitForDustRegistration,
  type UtxoWithMeta,
} from './types/DustWalletTypes.js';
import { findDustTimelineStart } from './v2/Sync.js';
import {
  defaultLedgerParametersCodecs as v2LedgerParametersCodecs,
  type WalletSyncUpdate as V2SyncUpdate,
} from './v2/SyncSchema.js';
import { type AnyTransaction as V1AnyTransaction } from './v1/types/ledger.js';
import { type AnyTransaction } from './v2/types/ledger.js';
import { type WalletError as V1WalletError } from './v1/WalletError.js';
import { type WalletError } from './v2/WalletError.js';
import { CoreWallet as V3CoreWallet, Migration as V3Migration, V3Builder, V3Tag, type V3Variant } from './v3/index.js';
import { type WalletSyncUpdate as V3SyncUpdate } from './v3/SyncSchema.js';
import { type AnyTransaction as V3AnyTransaction } from './v3/types/ledger.js';
import { type WalletError as V3WalletError } from './v3/WalletError.js';

/**
 * What restoring a Dust wallet from a snapshot can fail with.
 *
 * @remarks
 *   Two failures, and they mean different things. The snapshot may declare a protocol version no registered variant
 *   reads, which is a fact about this build of the SDK rather than about the snapshot; or the variant that owns it may
 *   be unable to make sense of the bytes, which is a fact about the snapshot. Either is an ordinary thing to meet when
 *   restoring something a user supplied, which is why `tryRestore` reports them rather than throwing.
 */
export type DustRestoreError = UnsupportedSnapshotVersionError | V1WalletError | WalletError | V3WalletError;

/**
 * What a transacting call can fail with.
 *
 * @remarks
 *   Three failures beyond the variant's own: the wallet may hold no key material the current variant can use, a
 *   transaction handed in may have been built in another epoch than the current variant's, and a signature or verifying
 *   key may name a signature scheme ledger-v8 does not have.
 */
type TransactingError =
  | WalletError
  | V3WalletError
  | StartMaterial.MissingStartAuxError
  | WalletTransactionUnwrapError
  | Signatures.UnsupportedSignatureKindError;

/**
 * Raised when a dust wallet below `forks.v9` is asked to synchronize by hand.
 *
 * @remarks
 *   A step runs one pass of a sync service and waits for it to end. The only dust sync service the SDK ships whose passes
 *   end is the projections one, which rests on `DustLocalState` members only ledger-v9 has; the ledger-v8 one follows
 *   the chain and never ends a pass. So the V1 variant has no stepped synchronization, whatever service it was built
 *   with, and below `forks.v9` a dust wallet synchronizes in the background once started.
 *
 *   Carries the protocol version the wallet was at, so an application can say where it stands.
 */
export class ManualSyncUnsupportedError extends Data.TaggedError(
  '@midnightntwrk/wallet-sdk-dust-wallet/DustWallet/ManualSyncUnsupportedError',
)<{
  readonly message: string;
  readonly protocolVersion: ProtocolVersion.ProtocolVersion;
}> {}

/**
 * Whether a rejection is the refusal a dust wallet below `forks.v9` meets when asked to synchronize by hand.
 *
 * @remarks
 *   The same test as `instanceof`, for a caller that would rather not import the class — the way
 *   `isInsufficientDustForFeeError` recognises the other error a caller is expected to handle.
 * @example
 *   ```ts
 *   await facade.doSync(seeds).catch((error: unknown) => {
 *   if (isManualSyncUnsupportedError(error)) console.warn(`below forks.v9 at ${error.protocolVersion}`);
 *   throw error;
 *   });
 *   ```
 *
 * @param error The rejection to test.
 * @returns `true` for a {@link ManualSyncUnsupportedError}, narrowing `error` to it.
 */
export const isManualSyncUnsupportedError = (error: unknown): error is ManualSyncUnsupportedError =>
  error instanceof ManualSyncUnsupportedError;

/** The V1 variant a forking dust wallet registers: the one that reads the chain below `forks.v9`. */
export type V1DustVariant<TSyncUpdate> = V1Variant<
  string,
  TSyncUpdate,
  ledgerV8.FinalizedTransaction,
  ledgerV8.DustSecretKey
>;

/** The V2 variant a forking dust wallet registers: the one the V1 wallet is migrated into. */
export type V2DustVariant<TSyncUpdate> = V2Variant<
  string,
  TSyncUpdate,
  ledgerV9.FinalizedTransaction,
  ledgerV9.DustSecretKey,
  Migration.PreviousLedgerWallet
>;

/** The V3 variant a forking dust wallet registers: the one the V2 wallet is migrated into at `forks.v10`. */
export type V3DustVariant<TSyncUpdate> = V3Variant<
  string,
  TSyncUpdate,
  ledgerV10.FinalizedTransaction,
  ledgerV10.DustSecretKey,
  V3Migration.PreviousLedgerWallet
>;

/**
 * The sync update each variant of a forking dust wallet applies, keyed like its variants.
 *
 * @remarks
 *   A record rather than one type parameter per variant, so a wallet's type names each variant's update by the variant it
 *   belongs to, and the next fork adds a key rather than a position.
 */
export type ForkingDustSyncUpdates = Readonly<{ v1: unknown; v2: unknown; v3: unknown }>;

/** The variants a forking dust wallet runs, in registration order. */
export type ForkingDustVariants<TSyncUpdates extends ForkingDustSyncUpdates> = [
  Variant.VersionedVariant<V1DustVariant<TSyncUpdates['v1']>>,
  Variant.VersionedVariant<V2DustVariant<TSyncUpdates['v2']>>,
  Variant.VersionedVariant<V3DustVariant<TSyncUpdates['v3']>>,
];

/**
 * A variant builder registered together with the configuration it alone is built from.
 *
 * @remarks
 *   Per-variant rather than shared, and for dust the hazard is concrete rather than theoretical: both variants declare an
 *   optional `dustParameters`, each of its own ledger's `DustParameters`. The two classes are structurally identical,
 *   so a wallet-wide intersection accepts either and then hands whichever was supplied to _both_ variants — one of
 *   which would be building a `DustLocalState` out of the other module's WASM object. Splitting the configuration is
 *   what makes that unrepresentable.
 */
export type SelfConfiguredDustVariant<TVariant extends Variant.AnyVariant, TConfiguration extends object> = Readonly<{
  builder: VariantBuilder.VariantBuilder<TVariant, TConfiguration>;
  configuration: TConfiguration;
}>;

/** What a forking dust wallet needs to know about itself, whatever its variants are built from. */
export type ForkingDustConfiguration = {
  networkId: NetworkId.NetworkId;
  /** Where each ledger version begins on this chain — see {@link ProtocolVersion.ForkSchedule}. */
  forks: ProtocolVersion.ForkSchedule;
  /**
   * How the wallet asks the chain which protocol version it is on, before it chooses a variant to start at.
   *
   * @remarks
   *   Optional, and best-effort where present: a wallet with no probe — or one whose probe does not answer in time —
   *   starts on the V1 variant and learns the version from the first event it sees, which is what a wallet with no
   *   history has always done. What a probe buys is the two things that guess costs: a hand-over per fork on a chain
   *   born past it, and, on a chain that has shown this wallet no events at all, an epoch that never gets corrected.
   *
   *   Nothing about it can make a start fail. A rejection, a timeout, a version no registered variant covers: each leaves
   *   the wallet exactly where a wallet that never asked would be.
   */
  chainVersionProbe?: ChainVersionProbe;
  /**
   * Where the chain's dust event timeline reaches `forks.v9`, for a fresh start to begin on the V2 variant there
   * instead of replaying the ledger-v8 dust history.
   *
   * @remarks
   *   Setting it is the opt-in: `DustWallet` sets it to an indexer search when `skipLedgerV8DustHistory` is on. Asked by
   *   a fresh start only, and before {@link chainVersionProbe}; a restore resumes from the cursor its snapshot carries.
   *
   *   An answer at a version the V2 variant owns starts the wallet there, in the state the V2 variant's own migration
   *   builds from an empty one with its cursor on the event the answer names: the state the hand-over at the boundary
   *   leaves a wallet in, valued against the same dust parameters. Anything else, whether no answer, a rejection, one
   *   that does not come in time, a version below the boundary or a migration that fails, leaves the start as it would
   *   be without it. A rejection, a late answer and a version the V2 variant does not own are each logged as a
   *   warning.
   */
  dustTimelineStartProbe?: DustTimelineStartProbe;
  /**
   * How long a fresh start waits for {@link dustTimelineStartProbe}. Only `timeoutMs` is read here; `lookupTimeoutMs` is
   * for the indexer search a probe may be made of.
   */
  dustTimelineSearch?: DustTimelineSearchConfig;
  /**
   * The rates a fresh start values its empty state against when the start names none.
   *
   * @remarks
   *   Plain rates rather than any ledger version's parameters, because a start may begin on any variant and each builds
   *   its empty state from its own ledger version's rebuild of them. The rates a start names win over these; with
   *   neither, the start uses the ledger's initial ones. A composition configures its variants from the same rates, as
   *   `DustWallet` does, so the state a start builds and the state a hand-over builds are valued alike.
   */
  dustParameters?: DustGenerationRates;
};

/**
 * Asks where the chain's dust event timeline reaches `forks.v9`.
 *
 * @remarks
 *   Promise-shaped like {@link ChainVersionProbe}, because it is a wallet-configuration field. Nothing is an ordinary
 *   answer, from a chain still below the boundary or one born on ledger-v9.
 * @param signal Aborted when the start stops waiting, so that a search can stop asking.
 */
export type DustTimelineStartProbe = (signal?: AbortSignal) => Promise<Option.Option<DustTimelineStart>>;

/**
 * One ledger version's dust secret key per ledger epoch.
 *
 * @remarks
 *   Every epoch is required. A caller holding key objects rather than a seed has to hold all of them, because each
 *   belongs to a different ledger runtime and none can be derived from another; a product with one optional would let a
 *   wallet be built that cannot read part of the chain, which is the shape this replaced.
 */
export type DustKeysByEpoch = Readonly<{
  /** The ledger-v8's dust secret key. */
  v8: ledgerV8.DustSecretKey;
  /** The ledger-v9's dust secret key. */
  v9: ledgerV9.DustSecretKey;
  /** The ledger-v10's dust secret key. */
  v10: ledgerV10.DustSecretKey;
}>;

/**
 * A running dust wallet that spans the protocol's forks.
 *
 * @remarks
 *   Started, and stepped, with one ledger version's `DustSecretKey` per epoch, because any of them may be the one that
 *   runs: a wallet restored from a snapshot is on whichever variant wrote it, which its caller cannot be asked to know,
 *   and a wallet hands over to the next variant when the chain forks.
 */
export type ForkingDustWallet<TSyncUpdates extends ForkingDustSyncUpdates> = DustWalletAPI<DustKeysByEpoch, string> &
  WalletLike.WalletLike<ForkingDustVariants<TSyncUpdates>>;

/** The class a forking dust wallet is started from. */
export interface ForkingDustWalletClass<
  TSyncUpdates extends ForkingDustSyncUpdates,
  TConfiguration extends ForkingDustConfiguration = ForkingDustConfiguration,
> extends WalletLike.BaseWalletClass<ForkingDustVariants<TSyncUpdates>, TConfiguration> {
  /**
   * Builds a wallet from a seed, and remembers the seed.
   *
   * @remarks
   *   The only start that can follow the chain the whole way. The seed is the one piece of key material that crosses a
   *   fork — each variant derives its own `DustSecretKey` from it, and all of them derive the same dust public key — so
   *   a wallet built this way can synchronize in every epoch.
   *
   *   Asynchronous because choosing where to begin can mean asking the chain: with a
   *   {@link ForkingDustConfiguration.chainVersionProbe} configured, the wallet starts at the variant that owns the
   *   version the chain reports, which on a chain born past a fork is that fork's variant from the first moment.
   *   Without one, or when the question goes unanswered, it begins on the V1 variant and is handed over at each fork
   *   the chain reports a version past — on a chain that has already forked, at the first batch it sees.
   * @param seed The seed to derive every ledger version's dust key from.
   * @param dustParameters The rates the empty state is valued against, on whichever variant the start begins; the
   *   configured {@link ForkingDustConfiguration.dustParameters} when omitted. A start at the dust timeline's boundary
   *   does not use them: its state is the V2 variant's migration's, as the hand-over's is.
   * @returns A wallet started at the variant the chain is on, or on the V1 variant when the chain was not asked or did
   *   not say.
   */
  startWithSeed(seed: Uint8Array, dustParameters?: DustGenerationRates): Promise<ForkingDustWallet<TSyncUpdates>>;
  /**
   * Builds a wallet from dust keys of every ledger version.
   *
   * @remarks
   *   The escape hatch for a caller that will not hand over a seed. Every epoch's key is required, and that is the whole
   *   point: a `DustSecretKey` belongs to one ledger version's runtime — there is nothing to convert, and the dust
   *   public keys being identical in every epoch does not help, because reading dust needs the secret — so a wallet
   *   missing one could not read that epoch of the chain. It costs the caller an import of every ledger package and the
   *   same derivation done once per epoch; a seed costs neither.
   * @param keys One ledger version's dust secret key per epoch.
   * @param dustParameters The rates the empty state is valued against, on whichever variant the start begins; the
   *   configured {@link ForkingDustConfiguration.dustParameters} when omitted. A start at the dust timeline's boundary
   *   does not use them: its state is the V2 variant's migration's, as the hand-over's is.
   * @returns A wallet started at the variant the chain is on, or on the V1 variant — where a wallet with no history
   *   belongs — when the chain was not asked or did not say.
   */
  startWithKeys(keys: DustKeysByEpoch, dustParameters?: DustGenerationRates): Promise<ForkingDustWallet<TSyncUpdates>>;
  /**
   * Restores a wallet from a snapshot, into whichever registered variant wrote it.
   *
   * @param serializedState The serialized wallet state.
   * @returns A wallet started from that state, on the variant that owns its protocol version.
   * @throws UnsupportedSnapshotVersionError if the snapshot declares a version no registered variant reads.
   */
  restore(serializedState: string): ForkingDustWallet<TSyncUpdates>;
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
   *   {@link DustRestoreError}.
   */
  tryRestore(serializedState: string): Either.Either<ForkingDustWallet<TSyncUpdates>, DustRestoreError>;
}

/**
 * The same dust parameters, rebuilt by the ledger-v8.
 *
 * @remarks
 *   Dust's own departure from shielded, and the one place this wallet has to translate anything. `DustLocalState` is
 *   parameterised, so an empty ledger-v8 state cannot be built without a ledger-v8 `DustParameters` — and the
 *   application hands over plain rates, because the wallet's public API speaks neither ledger version. What crosses is
 *   therefore the three numbers, not an object: they are plain `bigint`s, and the ledger-v8 class takes exactly them.
 * @param parameters The rates to express.
 * @returns The same generation and decay rates, as a ledger-v8 `DustParameters`.
 */
export const asV8DustParameters = (parameters: DustGenerationRates): ledgerV8.DustParameters =>
  new ledgerV8.DustParameters(
    parameters.nightDustRatio,
    parameters.generationDecayRate,
    parameters.dustGracePeriodSeconds,
  );

/**
 * The same dust rates, as ledger-v9's parameters object.
 *
 * @remarks
 *   The mirror of {@link asV8DustParameters}, and needed for the same reason: an empty state of any variant is
 *   parameterised, and the rates a caller names are plain numbers rather than either ledger's object. Ordinarily the
 *   ledger-v9 side's empty state is the migration's business; a wallet that starts on V2 because the chain said so has
 *   no migration to get one from, and builds its own here.
 * @param parameters The rates to express.
 * @returns The same generation and decay rates, as a ledger-v9 `DustParameters`.
 */
export const asV9DustParameters = (parameters: DustGenerationRates): ledgerV9.DustParameters =>
  new ledgerV9.DustParameters(
    parameters.nightDustRatio,
    parameters.generationDecayRate,
    parameters.dustGracePeriodSeconds,
  );

/**
 * The same dust rates, as ledger-v10's parameters object.
 *
 * @remarks
 *   The mirror of {@link asV9DustParameters}, for a wallet that starts on V3 because the chain said so: a hand-over at
 *   `forks.v10` carries the state, rates and all, so only a start there builds an empty ledger-v10 state of its own.
 * @param parameters The rates to express.
 * @returns The same generation and decay rates, as a ledger-v10 `DustParameters`.
 */
export const asV10DustParameters = (parameters: DustGenerationRates): ledgerV10.DustParameters =>
  new ledgerV10.DustParameters(
    parameters.nightDustRatio,
    parameters.generationDecayRate,
    parameters.dustGracePeriodSeconds,
  );

/**
 * A variant's ledger-parameter codecs, cut off at the fork it hands over at.
 *
 * @param codecs The variant's codecs.
 * @param end The first version they must not claim.
 * @returns The same codecs, claiming nothing from `end` on.
 */
const boundedAt = <TParameters>(
  codecs: LedgerParametersCodec.LedgerParametersCodecs<TParameters>,
  end: ProtocolVersion.ProtocolVersion,
): LedgerParametersCodec.LedgerParametersCodecs<TParameters> => ({
  // Still a registry, so built without `makeRegistry`'s check: a prefix of ordered entries with only the last shortened.
  entries: codecs.entries
    .filter(({ range: [start] }) => start < end)
    .map(({ range: [start, rangeEnd], value }) => ({
      range: ProtocolVersion.makeRange(start, rangeEnd < end ? rangeEnd : end),
      value,
    })),
});

/** What {@link dustVariantConfigurations} makes of a wallet configuration. */
export type DustVariantConfigurations<TConfiguration> = Readonly<{
  /**
   * The V1 variant's configuration: the wallet's, with ledger-v8's parameters made from its rates, and its codecs
   * bounded at `forks.v9` when the wallet's names its forks.
   */
  v1: Omit<TConfiguration, 'dustParameters'> &
    Readonly<{
      dustParameters: ledgerV8.DustParameters;
      ledgerParametersCodecs?: LedgerParametersCodec.LedgerParametersCodecs<ledgerV8.LedgerParameters>;
    }>;
  /**
   * The V2 variant's configuration: the wallet's, with ledger-v9's parameters made from its rates, and its codecs
   * bounded at `forks.v10` when the wallet's names its forks.
   */
  v2: Omit<TConfiguration, 'dustParameters'> &
    Readonly<{
      dustParameters: ledgerV9.DustParameters;
      ledgerParametersCodecs?: LedgerParametersCodec.LedgerParametersCodecs<ledgerV9.LedgerParameters>;
    }>;
  /** The V3 variant's configuration: the wallet's, with ledger-v10's parameters made from its rates. */
  v3: Omit<TConfiguration, 'dustParameters'> & Readonly<{ dustParameters: ledgerV10.DustParameters }>;
  /** The V2 variant's cross-ledger migration, valued against the same ledger-v9 parameters. */
  migration: () => Migration.StateMigration<Migration.PreviousLedgerWallet>;
}>;

/**
 * Each variant's configuration, made from one wallet configuration whose dust rates are plain numbers.
 *
 * @remarks
 *   A variant's `dustParameters` is a WASM object of its own ledger module, so the rates are the one field not handed
 *   over as they are: the V1 variant is given ledger-v8's parameters made from them, the V2 variant ledger-v9's, the V3
 *   variant ledger-v10's, and the V2 variant's cross-ledger migration values a crossing wallet against the same
 *   ledger-v9 parameters. The V3 variant's migration needs none: it carries the state across with the rates it was
 *   valued against. With no rates configured, all of them use ledger-v9's initial ones. Every composition of the
 *   variants needs exactly this, and making it in one place keeps a composition from valuing one epoch against rates
 *   another never saw.
 *
 *   When the configuration names its `forks`, the V1 variant's ledger-parameter codecs are bounded at `forks.v9` and the
 *   V2 variant's at `forks.v10`, so neither reads a block a later ledger wrote: a projections pass that meets one
 *   signals its version and the wallet hands over, where reading it would misread it. The V3 variant's codecs stay
 *   open-ended, because it reads the parameters of the ledger-v9 blocks that recorded the wallet's spends before the
 *   v10 fork.
 * @example
 *   ```typescript
 *   const { v1, v2, v3, migration } = dustVariantConfigurations(configuration);
 *   const Wallet = CustomForkingDustWallet(configuration, {
 *     v1: { builder: new V1Builder().withDefaults(), configuration: v1 },
 *     v2: { builder: new V2Builder().withDefaults().withMigration(migration), configuration: v2 },
 *     v3: {
 *       builder: new V3Builder().withDefaults().withMigration(() => V3Migration.makeCrossLedgerMigration()),
 *       configuration: v3,
 *     },
 *   });
 *   ```;
 *
 * @param configuration The wallet's configuration, with its rates as plain numbers.
 * @returns The V1, V2 and V3 variants' configurations, and the V2 variant's cross-ledger migration.
 */
export const dustVariantConfigurations = <
  TConfiguration extends Readonly<{ dustParameters?: DustGenerationRates; forks?: ProtocolVersion.ForkSchedule }>,
>(
  configuration: TConfiguration,
): DustVariantConfigurations<TConfiguration> => {
  const rates = configuration.dustParameters ?? ledgerV9.LedgerParameters.initialParameters().dust;
  const v9DustParameters = asV9DustParameters(rates);
  const { forks } = configuration;
  return {
    v1: {
      ...configuration,
      dustParameters: asV8DustParameters(rates),
      ...(forks === undefined ? {} : { ledgerParametersCodecs: boundedAt(v1LedgerParametersCodecs, forks.v9) }),
    },
    v2: {
      ...configuration,
      dustParameters: v9DustParameters,
      ...(forks === undefined ? {} : { ledgerParametersCodecs: boundedAt(v2LedgerParametersCodecs, forks.v10) }),
    },
    v3: { ...configuration, dustParameters: asV10DustParameters(rates) },
    migration: () => Migration.makeCrossLedgerMigration({ dustParameters: v9DustParameters }),
  };
};

/**
 * Builds a dust wallet class over a variant for every ledger epoch.
 *
 * @remarks
 *   The boundaries are `configuration.forks` and nothing else: the V1 variant is registered from the minimum supported
 *   version, the V2 variant from `forks.v9` and the V3 variant from `forks.v10`, so the version at which the runtime
 *   hands over and the version at which each variant stops applying are the same number, taken from one place.
 *
 *   Each variant is built from its own configuration, which for dust is load-bearing rather than tidy — see
 *   {@link SelfConfiguredDustVariant}.
 * @example
 *   ```typescript
 *   const Wallet = CustomForkingDustWallet(
 *     { networkId, forks },
 *     {
 *       v1: { builder: new V1Builder().withDefaults(), configuration: v1Configuration },
 *       v2: { builder: new V2Builder().withDefaults().withMigration(...), configuration: v2Configuration },
 *       v3: { builder: new V3Builder().withDefaults().withMigration(...), configuration: v3Configuration },
 *     },
 *   );
 *   const wallet = await Wallet.startWithSeed(seed, dustParameters);
 *   ```;
 *
 * @param configuration What the wallet layer needs: where the forks lie, and the rates a start that names none is
 *   valued against.
 * @param variants Each epoch's variant, with the configuration it is built from, keyed like the variants.
 * @returns The wallet class.
 */
export function CustomForkingDustWallet<
  TV1SyncUpdate,
  TV2SyncUpdate,
  TV3SyncUpdate,
  TV1Config extends object,
  TV2Config extends object,
  TV3Config extends object,
  TConfiguration extends ForkingDustConfiguration = ForkingDustConfiguration,
>(
  configuration: TConfiguration,
  variants: Readonly<{
    /** The variant that reads the chain below `forks.v9`, on ledger-v8. */
    v1: SelfConfiguredDustVariant<V1DustVariant<TV1SyncUpdate>, TV1Config>;
    /** The variant that reads it from `forks.v9` until `forks.v10`, on ledger-v9. */
    v2: SelfConfiguredDustVariant<V2DustVariant<TV2SyncUpdate>, TV2Config>;
    /** The variant that reads it from `forks.v10`, on ledger-v10. */
    v3: SelfConfiguredDustVariant<V3DustVariant<TV3SyncUpdate>, TV3Config>;
  }>,
): ForkingDustWalletClass<Readonly<{ v1: TV1SyncUpdate; v2: TV2SyncUpdate; v3: TV3SyncUpdate }>, TConfiguration> {
  // One type parameter per variant rather than the record the result is keyed by, because each is inferred from the
  // builder handed in under its key, and TypeScript does not infer a type parameter through an indexed access into it.
  type SyncUpdates = Readonly<{ v1: TV1SyncUpdate; v2: TV2SyncUpdate; v3: TV3SyncUpdate }>;
  type Variants = ForkingDustVariants<SyncUpdates>;

  // Registered through the shape the builder states rather than through the one this function was handed. The two are
  // the same builder; what is dropped is the configuration *type*, which the parameter types have already paired with
  // its builder — and which, left generic, keeps `build`'s "nothing further is owed" argument list unresolvable.
  const v1Builder: VariantBuilder.VariantBuilder<V1DustVariant<TV1SyncUpdate>, object> = variants.v1.builder;
  const v2Builder: VariantBuilder.VariantBuilder<V2DustVariant<TV2SyncUpdate>, object> = variants.v2.builder;
  const v3Builder: VariantBuilder.VariantBuilder<V3DustVariant<TV3SyncUpdate>, object> = variants.v3.builder;

  const BaseWallet: WalletLike.BaseWalletClass<Variants> = WalletBuilder.init()
    .withVariant(ProtocolVersion.MinSupportedVersion, v1Builder, variants.v1.configuration)
    .withVariant(configuration.forks.v9, v2Builder, variants.v2.configuration)
    .withVariant(configuration.forks.v10, v3Builder, variants.v3.configuration)
    .build();

  const registered = BaseWallet.allVariantsRecord();

  /** What the rates are when a start names none: the configured ones, else the ledger's own initial parameters. */
  const defaultRates: DustGenerationRates =
    configuration.dustParameters ?? ledgerV9.LedgerParameters.initialParameters().dust;

  /**
   * The key material this wallet holds: one ledger version's `DustSecretKey` per epoch, or none.
   *
   * @remarks
   *   Every epoch or none, because every start hands over all of them: each ledger version's `DustSecretKey` belongs to a
   *   different runtime and declares a private constructor, so none can be made from another, a wallet missing one
   *   could not read that part of the chain, and there is no way to give it one.
   *
   *   A seed is not among them. A seed can produce any of them, so a wallet given one derives them all at once and keeps
   *   the results — the same capability with a shorter-lived secret, since from that moment the seed is not this
   *   wallet's to hold.
   */
  type RetainedKeys = Option.Option<DustKeysByEpoch>;

  /** Every epoch's key, derived from one seed. */
  const keysFromSeed = (seed: WalletSeed.WalletSeed): DustKeysByEpoch => ({
    v8: registered[V1Tag].variant.startAux.fromSeed(seed),
    v9: registered[V2Tag].variant.startAux.fromSeed(seed),
    v10: registered[V3Tag].variant.startAux.fromSeed(seed),
  });

  /** One side of what a wallet holds, or the reason it holds nothing: never started, or stopped. */
  const auxFor = <TAux>(
    retained: RetainedKeys,
    side: (keys: DustKeysByEpoch) => TAux,
    variantTag: symbol,
  ): Either.Either<TAux, StartMaterial.MissingStartAuxError> =>
    Either.fromOption(
      Option.map(retained, side),
      () =>
        new StartMaterial.MissingStartAuxError({
          message:
            `This wallet holds no key material: it has not been started, or it has been stopped. Start it before ` +
            `asking it to synchronize or to pay a fee.`,
          variantTag,
        }),
    );

  const v8Aux = (retained: RetainedKeys): Either.Either<ledgerV8.DustSecretKey, StartMaterial.MissingStartAuxError> =>
    auxFor(retained, (keys) => keys.v8, V1Tag);

  const v9Aux = (retained: RetainedKeys): Either.Either<ledgerV9.DustSecretKey, StartMaterial.MissingStartAuxError> =>
    auxFor(retained, (keys) => keys.v9, V2Tag);

  const v10Aux = (retained: RetainedKeys): Either.Either<ledgerV10.DustSecretKey, StartMaterial.MissingStartAuxError> =>
    auxFor(retained, (keys) => keys.v10, V3Tag);

  /**
   * The protocol versions each variant owns, and the version a transaction it builds is stamped with.
   *
   * @remarks
   *   The stamp is the floor of the variant's epoch: every decision it is later read for asks which epoch the bytes
   *   belong to, and the floor answers that the same way as any other version in the same epoch. It is only for
   *   transactions this wallet builds; one it is handed and changes in place keeps its own (see `resealAs`).
   */
  const v8Epoch = ProtocolVersion.epochIn(ProtocolVersion.MinSupportedVersion, configuration.forks);
  const v9Epoch = ProtocolVersion.epochIn(configuration.forks.v9, configuration.forks);
  const v10Epoch = ProtocolVersion.epochIn(configuration.forks.v10, configuration.forks);
  const [v8Stamp] = v8Epoch;
  const [v9Stamp] = v9Epoch;
  const [v10Stamp] = v10Epoch;

  /** Reads a transaction built below `forks.v9`, refusing one built from it. */
  const v8Tx = <T>(handle: AnyTx): Effect.Effect<T, WalletTransactionUnwrapError> =>
    EitherOps.toEffect(WalletTransaction.unwrapWithin<T>(handle, v8Epoch));

  /** Reads a transaction built from `forks.v9` and below `forks.v10`, refusing one built in another epoch. */
  const v9Tx = <T>(handle: AnyTx): Effect.Effect<T, WalletTransactionUnwrapError> =>
    EitherOps.toEffect(WalletTransaction.unwrapWithin<T>(handle, v9Epoch));

  /** Reads a transaction built from `forks.v10`, refusing one built below it. */
  const v10Tx = <T>(handle: AnyTx): Effect.Effect<T, WalletTransactionUnwrapError> =>
    EitherOps.toEffect(WalletTransaction.unwrapWithin<T>(handle, v10Epoch));

  /**
   * Re-seals a transaction this wallet changed in place, at the stamp of the handle it was handed.
   *
   * @remarks
   *   Attaching a registration to a transaction, or a signature to one, adds to bytes whoever built it fixed — for a
   *   registration, the unshielded wallet — and does not make this wallet their author. So what goes back out carries
   *   the stamp that came in rather than the floor this wallet stamps its own transactions with.
   */
  const resealAs =
    (handed: UnprovenTx) =>
    (changed: { serialize: () => Uint8Array }): UnprovenTx =>
      WalletTransaction.adopt(handed.stage, changed, handed.protocolVersion);

  /**
   * How long a start waits for the chain to say which version it is on.
   *
   * @remarks
   *   Short, because what is being bought is small: the alternative to an answer is the hand-over this wallet has always
   *   done, which costs one migration and no correctness on a chain that produces events. It is a ceiling rather than a
   *   typical cost — an unreachable indexer refuses a connection long before this — and it exists so that a probe which
   *   neither answers nor fails cannot hold a start open indefinitely.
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
   * How long a fresh start waits for {@link ForkingDustConfiguration.dustTimelineStartProbe}.
   *
   * @remarks
   *   Longer than {@link probeTimeout}, because the indexer search behind it opens one short subscription per halving of
   *   the timeline rather than asking a single query. A ceiling, not a typical cost: on expiry the start proceeds as
   *   one without the search.
   */
  const timelineStartTimeout = Duration.millis(configuration.dustTimelineSearch?.timeoutMs ?? 30_000);

  /** Where a fresh start begins when the timeline search answered for it: the V2 variant, and where to park it. */
  type TimelineStart = Readonly<{
    start: DustTimelineStart;
    variant: HList.Each<Variants>;
  }>;

  /**
   * Where the dust event timeline reaches `forks.v9`, with the V2 variant that reads it from there, or nothing.
   *
   * @remarks
   *   Nothing for every way the search can come back without a start, none of them distinguished: no probe configured, an
   *   answer of nothing, a rejection, one that outlived {@link timelineStartTimeout}, or a version no V2 variant owns.
   *   Each leaves the start to {@link probedStart}, as if no probe were configured. All but the first two are logged,
   *   because what follows is a replay the application asked to be spared, which can take hours.
   */
  const timelineStart: Effect.Effect<Option.Option<TimelineStart>> =
    configuration.dustTimelineStartProbe === undefined
      ? Effect.succeedNone
      : pipe(
          Effect.tryPromise(configuration.dustTimelineStartProbe),
          Effect.timeout(timelineStartTimeout),
          Effect.tapError((error) =>
            Effect.logWarning(
              `A fresh start could not skip the ledger-v8 dust history: ${error.message}`,
              Cause.fail(error),
            ),
          ),
          Effect.orElseSucceed(() => Option.none<DustTimelineStart>()),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeedNone,
              onSome: (start) =>
                pipe(
                  BaseWallet.variantFor(start.version),
                  Option.filter((variant) => Variant.getVersionedVariantTag(variant) === V2Tag),
                  Option.map((variant): TimelineStart => ({ start, variant })),
                  Effect.succeed,
                  Effect.tap((found) =>
                    Option.isNone(found)
                      ? Effect.logWarning(
                          `A fresh start could not skip the ledger-v8 dust history: it was told to start at protocol ` +
                            `version ${start.version}, which the V2 variant does not own.`,
                        )
                      : Effect.void,
                  ),
                ),
            }),
          ),
        );

  /**
   * The state the hand-over at the boundary leaves a wallet in, at the version and cursor the timeline search found.
   *
   * @remarks
   *   Built by the V2 variant's own migration, from what the V1 variant would hand it there without the ledger-v8 replay
   *   that preceded it: an empty state at the boundary's version, its cursor on the last event below it. Asking the
   *   migration, rather than building its result here, is what values the state against the dust parameters a wallet
   *   crossing the boundary is valued against: they are the migration's, and a composition states them nowhere else.
   *   The ledger-v8 state is valued against the rates the start was called with, which the migration discards along
   *   with the rest of it.
   */
  const parkedStateAt = (
    keys: DustKeysByEpoch,
    rates: DustGenerationRates,
    start: DustTimelineStart,
  ): Effect.Effect<CoreWallet, WalletRuntimeError> =>
    registered[V2Tag].variant.migrateState(
      V1CoreWallet.updateProgress(
        V1CoreWallet.withProtocolVersion(
          V1CoreWallet.initEmpty(asV8DustParameters(rates), keys.v8, configuration.networkId),
          start.version,
        ),
        { appliedIndex: start.cursor },
      ),
    );

  /**
   * A fresh state of the variant a probed start begins at, recording the version the chain reported.
   *
   * @remarks
   *   Built exactly as the head-variant boot path builds its own — an empty state of that variant, valued against that
   *   ledger version's rebuild of the rates the caller named — and then annotated with the observed version, which is
   *   what keeps a variant from starting outside its own activation range and signalling backwards on sight.
   */
  const freshStateAt = (
    variant: HList.Each<Variants>,
    keys: DustKeysByEpoch,
    rates: DustGenerationRates,
    version: ProtocolVersion.ProtocolVersion,
  ): V1CoreWallet | CoreWallet | V3CoreWallet =>
    Match.value(Variant.getVersionedVariantTag(variant)).pipe(
      Match.when(V3Tag, () =>
        V3CoreWallet.withProtocolVersion(
          V3CoreWallet.initEmpty(asV10DustParameters(rates), keys.v10, configuration.networkId),
          version,
        ),
      ),
      Match.when(V2Tag, () =>
        CoreWallet.withProtocolVersion(
          CoreWallet.initEmpty(asV9DustParameters(rates), keys.v9, configuration.networkId),
          version,
        ),
      ),
      Match.orElse(() =>
        V1CoreWallet.withProtocolVersion(
          V1CoreWallet.initEmpty(asV8DustParameters(rates), keys.v8, configuration.networkId),
          version,
        ),
      ),
    );

  return class ForkingDustWalletImplementation extends BaseWallet implements ForkingDustWallet<SyncUpdates> {
    static readonly configuration: TConfiguration = configuration;

    /**
     * Starts where the dust event timeline reaches the boundary, else at the variant the chain says it is on, else at
     * the head variant.
     *
     * @remarks
     *   The first is reached only by a wallet configured with a timeline search that found the boundary, and parks the V2
     *   variant there with nothing read below it. A migration that fails to build the parked state leaves the start to
     *   the other two, as a search that found nothing does.
     *
     *   The last is the whole of this wallet's previous behaviour, unchanged and reached whenever the chain was not asked
     *   or did not answer: the V1 variant, an empty state valued against the ledger-v8 rebuild of the rates the caller
     *   named, and a hand-over on the first batch that reports a version it does not own.
     * @param keys One ledger version's dust key per epoch, since any of them may be the one that runs.
     * @param rates The rates the caller named, which the empty state of a start at a variant is valued against. A start
     *   at the timeline's boundary hands them only to the ledger-v8 state its migration discards, as
     *   {@link parkedStateAt} explains.
     * @returns The started wallet.
     */
    static #startProbed(keys: DustKeysByEpoch, rates: DustGenerationRates): Promise<ForkingDustWalletImplementation> {
      const fromChainVersion = pipe(
        probedStart,
        Effect.map(
          Option.match({
            onNone: () =>
              ForkingDustWalletImplementation.startFirst(
                ForkingDustWalletImplementation,
                // Valued against the same rates the caller named, rebuilt by the ledger version that owns this state —
                // see {@link asV8DustParameters}.
                V1CoreWallet.initEmpty(asV8DustParameters(rates), keys.v8, configuration.networkId),
              ),
            onSome: ({ version, variant }) =>
              ForkingDustWalletImplementation.startAtVariant(
                ForkingDustWalletImplementation,
                variant,
                freshStateAt(variant, keys, rates, version),
              ),
          }),
        ),
      );

      return pipe(
        timelineStart,
        Effect.flatMap(
          Option.match({
            onNone: () => fromChainVersion,
            onSome: ({ start, variant }) =>
              pipe(
                parkedStateAt(keys, rates, start),
                Effect.map((parked) =>
                  ForkingDustWalletImplementation.startAtVariant(ForkingDustWalletImplementation, variant, parked),
                ),
                Effect.orElse(() => fromChainVersion),
              ),
          }),
        ),
        Effect.runPromise,
      );
    }

    static async startWithSeed(
      seed: Uint8Array,
      dustParameters: DustGenerationRates = defaultRates,
    ): Promise<ForkingDustWalletImplementation> {
      const derived = keysFromSeed(WalletSeed.WalletSeed(seed));
      const wallet = await ForkingDustWalletImplementation.#startProbed(derived, dustParameters);
      // Every epoch's key derived here and now, and the seed reference dropped with this frame: from this point the wallet
      // holds key objects only, which is strictly less than it held before and does the same work.
      wallet.#retainKeys(derived);
      return wallet;
    }

    static async startWithKeys(
      keys: DustKeysByEpoch,
      dustParameters: DustGenerationRates = defaultRates,
    ): Promise<ForkingDustWalletImplementation> {
      const wallet = await ForkingDustWalletImplementation.#startProbed(keys, dustParameters);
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
    ): ReturnType<typeof ForkingDustWalletImplementation.variantFor> {
      // Exhaustive on purpose: a writer added to `SNAPSHOT_WRITERS` must fail here at compile time, never fall
      // through to a variant that did not write the snapshot.
      const tag = Match.value(writer).pipe(
        Match.when(SnapshotFormat.V1_SNAPSHOT_WRITER, () => V1Tag),
        Match.when(SnapshotFormat.V2_SNAPSHOT_WRITER, () => V2Tag),
        Match.when(SnapshotFormat.V3_SNAPSHOT_WRITER, () => V3Tag),
        Match.exhaustive,
      );
      return Option.fromNullable(
        ForkingDustWalletImplementation.allVariants().find(
          (variant) => Variant.getVersionedVariantTag(variant) === tag,
        ),
      );
    }

    static tryRestore(serializedState: string): Either.Either<ForkingDustWalletImplementation, DustRestoreError> {
      const headVariant = HList.head(ForkingDustWalletImplementation.allVariants());
      return variantForSnapshot(
        serializedState,
        (version) => ForkingDustWalletImplementation.variantFor(version),
        headVariant,
        (writer) => ForkingDustWalletImplementation.variantWrittenBy(writer),
        // Each variant's activation as registered here, so a writer never takes a snapshot from below its own range.
        (variant) => variant.sinceVersion,
      ).pipe(
        // Stated with its result type because the resolved variant is any of the registered ones, so its deserializer
        // is any of theirs: what comes back is a state of whichever one wrote the snapshot, which is what
        // `startAtVariant` takes.
        Either.flatMap((variant): Either.Either<ForkingDustWalletImplementation, DustRestoreError> => {
          // Annotated rather than inferred because the resolved variant is any of the registered ones, so its
          // deserializer is any of theirs: what comes back is a state of whichever one wrote the snapshot, which is
          // what `startAtVariant` takes.
          const deserialized: Either.Either<V1CoreWallet | CoreWallet | V3CoreWallet, DustRestoreError> =
            variant.variant.deserializeState(serializedState);
          return Either.map(deserialized, (state) =>
            ForkingDustWalletImplementation.startAtVariant(ForkingDustWalletImplementation, variant, state),
          );
        }),
      );
    }

    static restore(serializedState: string): ForkingDustWalletImplementation {
      return Either.getOrThrowWith(ForkingDustWalletImplementation.tryRestore(serializedState), (error) => error);
    }

    readonly state: rx.Observable<DustWalletState<string>>;

    /**
     * What the application started this wallet with, kept so synchronization can be started again.
     *
     * @remarks
     *   A migration starts a fresh variant whose sync has never run, and sync needs key material that is deliberately
     *   absent from anything the wallet serializes — so every epoch's key is kept, the one the next variant takes among
     *   them. Cleared by {@link stop} so a stopped wallet cannot be resurrected by a late activation.
     */
    readonly #retainedKeys = Ref.unsafeMake<RetainedKeys>(Option.none());

    /** Remembers key material for every epoch. */
    #retainKeys(keys: DustKeysByEpoch): void {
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
          // the producing variant is known. The variants' capability types are structurally identical, so a
          // capability of one would type-check against a state of another and be wrong at runtime.
          emission.variantTag === V3Tag
            ? DustWalletState.fromVariant(registered[V3Tag].variant, emission)
            : emission.variantTag === V2Tag
              ? DustWalletState.fromVariant(registered[V2Tag].variant, emission)
              : DustWalletState.fromVariant(registered[V1Tag].variant, emission),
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
     *   Every branch of the dispatch resolves its key from what was retained rather than from what the caller passed,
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
     * Starts background synchronization on whichever variant is current, and keeps the keys for the next ones.
     *
     * @remarks
     *   Every epoch's key is retained, replacing whatever the wallet held before: the variant that is current takes its
     *   own now, and the others are there for the hand-overs. A wallet restored from a snapshot written below
     *   `forks.v9` is on the V1 variant whatever its caller holds, so the ledger-v8 key is what lets it finish that
     *   stretch.
     * @param keys One ledger version's dust secret key per epoch.
     */
    start(keys: DustKeysByEpoch): Promise<void> {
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
     * Runs one synchronization step on whichever variant is current.
     *
     * @remarks
     *   From `forks.v9` only. Below it the wallet is on its V1 variant, which has no stepped synchronization whatever
     *   keys the wallet holds, and the step is refused with a {@link ManualSyncUnsupportedError}: there the wallet
     *   synchronizes in the background once started. A refusal rejects with the error itself, so `instanceof` tells it
     *   apart. From it, the V2 variant steps with the ledger-v9 key, and from `forks.v10` the V3 variant with the
     *   ledger-v10 one.
     * @param keys One ledger version's dust secret key per epoch.
     */
    stepSync(keys: DustKeysByEpoch): Promise<void> {
      return runPromiseThrowingFailure(
        this.runtime.dispatch<void, WalletError | V3WalletError | ManualSyncUnsupportedError | WalletRuntimeError>({
          [V1Tag]: () => this.#refuseStep(),
          [V2Tag]: (v2) => v2.sync(keys.v9),
          [V3Tag]: (v3) => v3.sync(keys.v10),
        }),
      );
    }

    /** The refusal a step meets on the V1 variant, naming the protocol version the wallet is at. */
    #refuseStep(): Effect.Effect<never, ManualSyncUnsupportedError | WalletRuntimeError> {
      return pipe(
        this.runtime.stateChanges,
        Stream.take(1),
        Stream.runHead,
        Effect.flatMap(
          Option.match({
            // The runtime's state is a ref, so its changes open on the state it holds; ending first is not a refusal.
            onNone: () => Effect.dieMessage('The wallet runtime ended its state changes before emitting any'),
            onSome: ({ state: { protocolVersion } }) =>
              Effect.fail(
                new ManualSyncUnsupportedError({
                  message:
                    `This dust wallet is at protocol version ${protocolVersion}, below forks.v9, where it cannot be ` +
                    `synchronized by hand: its V1 variant has no stepped synchronization, whatever sync service it ` +
                    `was built with. Start the wallet instead, and it synchronizes in the background.`,
                  protocolVersion,
                }),
              ),
          }),
        ),
      );
    }

    /**
     * The key material the variant that is current can use, from what this wallet retained.
     *
     * @remarks
     *   Fee payment selects dust the wallet owns, so it needs the same secret synchronization does. A wallet that was
     *   never started, or has been stopped, has none and says so by name.
     */
    #requireAux<TAux>(
      keysFor: (retained: RetainedKeys) => Either.Either<TAux, StartMaterial.MissingStartAuxError>,
    ): Effect.Effect<TAux, StartMaterial.MissingStartAuxError> {
      return Ref.get(this.#retainedKeys).pipe(Effect.flatMap((retained) => EitherOps.toEffect(keysFor(retained))));
    }

    createDustGenerationTransaction(
      currentTime: Date | undefined,
      ttl: Date,
      nightUtxos: Array<UtxoWithMeta>,
      nightVerifyingKey: ledgerV9.SignatureVerifyingKey,
      dustReceiverAddress: DustAddress | undefined,
    ): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            EitherOps.toEffect(Signatures.lowerSignatureVerifyingKey(nightVerifyingKey)).pipe(
              Effect.flatMap((key) =>
                v1.createDustGenerationTransaction(currentTime, ttl, nightUtxos, key, dustReceiverAddress),
              ),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v8Stamp)),
            ),
          [V2Tag]: (v2) =>
            v2
              .createDustGenerationTransaction(currentTime, ttl, nightUtxos, nightVerifyingKey, dustReceiverAddress)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v9Stamp))),
          [V3Tag]: (v3) =>
            v3
              .createDustGenerationTransaction(currentTime, ttl, nightUtxos, nightVerifyingKey, dustReceiverAddress)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v10Stamp))),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Splits Night UTxOs into the ones a registration puts in its guaranteed and fallible sections.
     *
     * @remarks
     *   Available in every epoch, and deliberately not part of the seam above: it takes and returns plain data — UTxOs,
     *   dust generation readings, a fee amount — and touches no transaction at all, so there is nothing here that needs
     *   proving and nothing the V1 variant cannot answer.
     */
    splitNightUtxosForDustRegistration(
      currentTime: Date,
      nightUtxos: ReadonlyArray<UtxoWithMeta>,
      isRegistration: boolean,
    ): Promise<NightUtxoSplitForDustRegistration> {
      return this.runtime
        .dispatch<NightUtxoSplitForDustRegistration, WalletError | V3WalletError>({
          [V1Tag]: (v1) => v1.splitNightUtxosForDustRegistration(currentTime, nightUtxos, isRegistration),
          [V2Tag]: (v2) => v2.splitNightUtxosForDustRegistration(currentTime, nightUtxos, isRegistration),
          [V3Tag]: (v3) => v3.splitNightUtxosForDustRegistration(currentTime, nightUtxos, isRegistration),
        })
        .pipe(Effect.runPromise);
    }

    attachDustRegistration(
      transaction: UnprovenTx,
      currentTime: Date,
      nightVerifyingKey: ledgerV9.SignatureVerifyingKey,
      dustReceiverAddress: DustAddress | undefined,
      feePayment: bigint,
    ): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            Effect.all([
              v8Tx<ledgerV8.UnprovenTransaction>(transaction),
              EitherOps.toEffect(Signatures.lowerSignatureVerifyingKey(nightVerifyingKey)),
            ]).pipe(
              Effect.flatMap(([tx, key]) =>
                v1.attachDustRegistration(tx, currentTime, key, dustReceiverAddress, feePayment),
              ),
              Effect.map(resealAs(transaction)),
            ),
          [V2Tag]: (v2) =>
            v9Tx<ledgerV9.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((tx) =>
                v2.attachDustRegistration(tx, currentTime, nightVerifyingKey, dustReceiverAddress, feePayment),
              ),
              Effect.map(resealAs(transaction)),
            ),
          [V3Tag]: (v3) =>
            v10Tx<ledgerV10.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((tx) =>
                v3.attachDustRegistration(tx, currentTime, nightVerifyingKey, dustReceiverAddress, feePayment),
              ),
              Effect.map(resealAs(transaction)),
            ),
        })
        .pipe(Effect.runPromise);
    }

    addDustGenerationSignature(transaction: UnprovenTx, signature: ledgerV9.Signature): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            Effect.all([
              v8Tx<ledgerV8.UnprovenTransaction>(transaction),
              EitherOps.toEffect(Signatures.lowerSignature(signature)),
            ]).pipe(
              Effect.flatMap(([tx, lowered]) => v1.addDustGenerationSignature(tx, lowered)),
              Effect.map(resealAs(transaction)),
            ),
          [V2Tag]: (v2) =>
            v9Tx<ledgerV9.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((tx) => v2.addDustGenerationSignature(tx, signature)),
              Effect.map(resealAs(transaction)),
            ),
          [V3Tag]: (v3) =>
            v10Tx<ledgerV10.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((tx) => v3.addDustGenerationSignature(tx, signature)),
              Effect.map(resealAs(transaction)),
            ),
        })
        .pipe(Effect.runPromise);
    }

    addDustRegistrationSignature(transaction: UnprovenTx, signature: ledgerV9.Signature): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            Effect.all([
              v8Tx<ledgerV8.UnprovenTransaction>(transaction),
              EitherOps.toEffect(Signatures.lowerSignature(signature)),
            ]).pipe(
              Effect.flatMap(([tx, lowered]) => v1.addDustRegistrationSignature(tx, lowered)),
              Effect.map(resealAs(transaction)),
            ),
          [V2Tag]: (v2) =>
            v9Tx<ledgerV9.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((tx) => v2.addDustRegistrationSignature(tx, signature)),
              Effect.map(resealAs(transaction)),
            ),
          [V3Tag]: (v3) =>
            v10Tx<ledgerV10.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((tx) => v3.addDustRegistrationSignature(tx, signature)),
              Effect.map(resealAs(transaction)),
            ),
        })
        .pipe(Effect.runPromise);
    }

    calculateFee(transactions: ReadonlyArray<AnyTx>): Promise<bigint> {
      return this.runtime
        .dispatch<bigint, TransactingError>({
          [V1Tag]: (v1) =>
            Effect.forEach(transactions, v8Tx<V1AnyTransaction>).pipe(Effect.flatMap((txs) => v1.calculateFee(txs))),
          [V2Tag]: (v2) =>
            Effect.forEach(transactions, v9Tx<AnyTransaction>).pipe(Effect.flatMap((txs) => v2.calculateFee(txs))),
          [V3Tag]: (v3) =>
            Effect.forEach(transactions, v10Tx<V3AnyTransaction>).pipe(Effect.flatMap((txs) => v3.calculateFee(txs))),
        })
        .pipe(Effect.runPromise);
    }

    estimateFee(transactions: ReadonlyArray<AnyTx>, ttl?: Date, currentTime?: Date): Promise<bigint> {
      const effectiveTtl = ttl ?? new Date(Date.now() + 60 * 60 * 1000);
      return this.runtime
        .dispatch<bigint, TransactingError>({
          [V1Tag]: (v1) =>
            Effect.all([this.#requireAux(v8Aux), Effect.forEach(transactions, v8Tx<V1AnyTransaction>)]).pipe(
              Effect.flatMap(([key, txs]) => v1.estimateFee(key, txs, effectiveTtl, currentTime)),
            ),
          [V2Tag]: (v2) =>
            Effect.all([this.#requireAux(v9Aux), Effect.forEach(transactions, v9Tx<AnyTransaction>)]).pipe(
              Effect.flatMap(([key, txs]) => v2.estimateFee(key, txs, effectiveTtl, currentTime)),
            ),
          [V3Tag]: (v3) =>
            Effect.all([this.#requireAux(v10Aux), Effect.forEach(transactions, v10Tx<V3AnyTransaction>)]).pipe(
              Effect.flatMap(([key, txs]) => v3.estimateFee(key, txs, effectiveTtl, currentTime)),
            ),
        })
        .pipe(Effect.runPromise);
    }

    balanceTransactions(
      transactions: ReadonlyArray<AnyTx>,
      ttl: Date,
      currentTime?: Date,
    ): Promise<{ transaction: UnprovenTx; blockData: PricedBlockData<AnyLedgerParameters> }> {
      return this.runtime
        .dispatch<{ transaction: UnprovenTx; blockData: PricedBlockData<AnyLedgerParameters> }, TransactingError>({
          [V1Tag]: (v1) =>
            Effect.all([this.#requireAux(v8Aux), Effect.forEach(transactions, v8Tx<V1AnyTransaction>)]).pipe(
              Effect.flatMap(([key, txs]) => v1.balanceTransactions(key, txs, ttl, currentTime)),
              Effect.map(({ transaction, blockData }) => ({
                transaction: WalletTransaction.adopt('Unproven', transaction, v8Stamp),
                blockData,
              })),
            ),
          [V2Tag]: (v2) =>
            Effect.all([this.#requireAux(v9Aux), Effect.forEach(transactions, v9Tx<AnyTransaction>)]).pipe(
              Effect.flatMap(([key, txs]) => v2.balanceTransactions(key, txs, ttl, currentTime)),
              Effect.map(({ transaction, blockData }) => ({
                transaction: WalletTransaction.adopt('Unproven', transaction, v9Stamp),
                blockData,
              })),
            ),
          [V3Tag]: (v3) =>
            Effect.all([this.#requireAux(v10Aux), Effect.forEach(transactions, v10Tx<V3AnyTransaction>)]).pipe(
              Effect.flatMap(([key, txs]) => v3.balanceTransactions(key, txs, ttl, currentTime)),
              Effect.map(({ transaction, blockData }) => ({
                transaction: WalletTransaction.adopt('Unproven', transaction, v10Stamp),
                blockData,
              })),
            ),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Un-records a transaction this wallet paid the fee for, releasing the dust it had booked.
     *
     * @remarks
     *   A transaction built in another epoch than the current variant's cannot have had its fee paid by it, so there is
     *   no dust of it to release and this resolves having done nothing. That is the one place a version mismatch is not
     *   an error: the facade reverts all three wallets together when a submission fails in a way that proves no block
     *   holds the transaction, and a refusal here would strand that whole path over a transaction this wallet was never
     *   holding anything for.
     * @param transaction The transaction to un-record.
     */
    revertTransaction(transaction: AnyTx): Promise<void> {
      return this.runtime
        .dispatch<void, TransactingError>({
          [V1Tag]: (v1) =>
            Either.match(WalletTransaction.unwrapWithin<V1AnyTransaction>(transaction, v8Epoch), {
              onLeft: () => Effect.void,
              onRight: (tx) => v1.revertTransaction(tx),
            }),
          [V2Tag]: (v2) =>
            Either.match(WalletTransaction.unwrapWithin<AnyTransaction>(transaction, v9Epoch), {
              onLeft: () => Effect.void,
              onRight: (tx) => v2.revertTransaction(tx),
            }),
          [V3Tag]: (v3) =>
            Either.match(WalletTransaction.unwrapWithin<V3AnyTransaction>(transaction, v10Epoch), {
              onLeft: () => Effect.void,
              onRight: (tx) => v3.revertTransaction(tx),
            }),
        })
        .pipe(Effect.runPromise);
    }

    ensureFeeCoverage(
      currentTime: Date,
      nightUtxos: ReadonlyArray<UtxoWithMeta>,
      feePayment: bigint,
      fee: bigint,
    ): Promise<void> {
      return runPromiseThrowingFailure(
        this.runtime.dispatch<void, WalletError | V1WalletError | V3WalletError>({
          [V1Tag]: (v1) => v1.ensureFeeCoverage(currentTime, nightUtxos, feePayment, fee),
          [V2Tag]: (v2) => v2.ensureFeeCoverage(currentTime, nightUtxos, feePayment, fee),
          [V3Tag]: (v3) => v3.ensureFeeCoverage(currentTime, nightUtxos, feePayment, fee),
        }),
      );
    }

    waitForSyncedState(allowedGap: bigint = 0n): Promise<DustWalletState<string>> {
      return rx.firstValueFrom(this.state.pipe(rx.filter((state) => state.progress.isCompleteWithin(allowedGap))));
    }

    async waitForGeneratedDust(
      nightUtxos: ReadonlyArray<UtxoWithMeta>,
      requiredAmount: bigint,
      clock: Clock.Clock,
      opts?: { timeoutMs?: number },
    ): Promise<void> {
      if (nightUtxos.length === 0) {
        throw Error('At least one Night UTXO is required.');
      }
      if (requiredAmount <= 0n) {
        return;
      }
      const timeoutMs = opts?.timeoutMs ?? 300_000;
      // Combine the dust state stream with a 1 s tick — the dust state only emits when sync updates apply, but the
      // generation projection depends on a current-time reading, which advances continuously.
      await rx.firstValueFrom(
        rx.combineLatest([this.state, rx.timer(0, 1000)]).pipe(
          rx.filter(([dustState]) => claimableFeePayment(dustState, nightUtxos, clock.now()) >= requiredAmount),
          rx.timeout({ first: timeoutMs }),
        ),
      );
    }

    serializeState(): Promise<string> {
      return rx.firstValueFrom(this.state).then((state) => state.serialize());
    }

    getAddress(): Promise<DustAddress> {
      return rx.firstValueFrom(this.state).then((state) => state.address);
    }
  };
}

/** The sync updates of the variants {@link DustWallet} registers, keyed like them. */
export type DustSyncUpdates = Readonly<{ v1: V1SyncUpdate; v2: V2SyncUpdate; v3: V3SyncUpdate }>;

/** A dust wallet built the way this package ships it: one variant for every ledger epoch. */
export type DustWallet = ForkingDustWallet<DustSyncUpdates>;

/** The class {@link DustWallet} builds. */
export type DustWalletClass = ForkingDustWalletClass<DustSyncUpdates, DefaultDustConfiguration>;

/**
 * The probes `DustWallet` asks before it chooses where a fresh start begins: which protocol version the chain is on,
 * and, with `skipLedgerV8DustHistory`, where the dust timeline reaches `forks.v9`.
 *
 * @remarks
 *   Exported so that a composition with its own variants, such as one whose V2 variant syncs from projections, starts
 *   from the same place `DustWallet` does without restating how the probes are made. A `chainVersionProbe` already in
 *   the configuration is kept; otherwise the wallet's own indexer is asked. The timeline probe is set only when
 *   `skipLedgerV8DustHistory` is `true`. It answers with the configuration's `dustTimelineStart` when there is one, and
 *   otherwise searches the indexer, which is best-effort: when it finds nothing, the start is the one without it.
 * @example
 *   ```ts
 *   const wallet = CustomForkingDustWallet(
 *     { ...configuration, ...dustWalletProbes(configuration) },
 *     {
 *       v1: { builder: new V1Builder().withDefaults(), configuration: v1 },
 *       v2: { builder: new V2Builder().withDefaults().withMigration(migration), configuration: v2 },
 *       v3: {
 *         builder: new V3Builder().withDefaults().withMigration(() => V3Migration.makeCrossLedgerMigration()),
 *         configuration: v3,
 *       },
 *     },
 *   );
 *   ```;
 *
 * @param configuration The wallet's configuration: its indexer, its fork schedule and whether to skip the ledger-v8
 *   dust history.
 * @param findTimelineStart The search for where the timeline reaches a boundary. Defaults to the indexer search
 *   `DustWallet` uses; a test can pass its own.
 * @returns The probe fields to spread into a forking dust wallet's configuration.
 */
export const dustWalletProbes = (
  configuration: DefaultDustConfiguration,
  findTimelineStart: typeof findDustTimelineStart = findDustTimelineStart,
): Pick<ForkingDustConfiguration, 'chainVersionProbe' | 'dustTimelineStartProbe'> => ({
  chainVersionProbe: configuration.chainVersionProbe ?? makeIndexerChainVersionProbe(configuration),
  ...(configuration.skipLedgerV8DustHistory === true
    ? {
        dustTimelineStartProbe: (signal) =>
          configuration.dustTimelineStart !== undefined
            ? Promise.resolve(Option.some(configuration.dustTimelineStart))
            : Effect.runPromise(findTimelineStart(configuration, configuration.forks.v9), { signal }),
      }
    : {}),
});

/**
 * Builds the dust wallet this package ships: the default variant for every epoch of `configuration.forks`.
 *
 * @remarks
 *   Every variant reads the chain through the indexer's dust event subscription and records transaction history in the
 *   same storage. Each is built from the same application configuration, because what they ask for happens to coincide
 *   — with one exception: `dustParameters` is plain rates, and each variant is handed its own ledger version's
 *   `DustParameters` made from them.
 *
 *   **The V1 variant syncs by event replay only.** The projections fast-sync path is a capability from ledger-v9 on: it
 *   needs four `DustLocalState` APIs that no published ledger-v8 has. That is a permanent property of the V1 variant,
 *   not a gap to be closed.
 *
 *   **Fee-paying operations work in every epoch**: the active variant answers with its own ledger's objects, and every
 *   result travels as a handle stamped with the epoch that built it.
 *
 *   **The chain is asked where it is before a variant is chosen.** The indexer this wallet already syncs from answers
 *   which protocol version the chain's timeline starts under, so a start on a chain born past a fork begins on that
 *   fork's variant rather than handing over immediately. An application that would rather ask something else — a cache,
 *   a value it already holds — supplies its own `chainVersionProbe`; one whose chain cannot be reached loses nothing,
 *   because the answer is best-effort and its absence is the behaviour this wallet had before.
 *
 *   **With `skipLedgerV8DustHistory`, a fresh start first searches for where the dust timeline reaches the boundary**,
 *   and on a chain that has crossed it starts the V2 variant there, without reading the ledger-v8 dust history. The
 *   search is best-effort too: when it finds nothing, the start is the one described above.
 * @param configuration What the wallet and every variant are built from, including where the forks lie.
 * @returns The wallet class.
 */
export function DustWallet(configuration: DefaultDustConfiguration): DustWalletClass {
  const { v1, v2, v3, migration } = dustVariantConfigurations(configuration);
  const withProbes: DefaultDustConfiguration & ForkingDustConfiguration = {
    ...configuration,
    ...dustWalletProbes(configuration),
  };

  return CustomForkingDustWallet(withProbes, {
    v1: { builder: new V1Builder().withDefaults(), configuration: v1 },
    v2: { builder: new V2Builder().withDefaults().withMigration(migration), configuration: v2 },
    v3: {
      builder: new V3Builder().withDefaults().withMigration(() => V3Migration.makeCrossLedgerMigration()),
      configuration: v3,
    },
  });
}
