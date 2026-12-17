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
 * An unshielded wallet that registers a variant for each epoch of the fork schedule and follows the chain across them.
 *
 * @remarks
 *   One wallet, three ledger versions. Below `forks.v9` the V1 variant reads the chain with the ledger version that
 *   produced it; from `forks.v9` the V2 variant does, and from `forks.v10` the V3 variant, each having been handed
 *   everything the one before held — which for unshielded is everything, because its UTXOs are public ledger data the
 *   wallet keeps as plain records. Nothing is re-earned from a replay, so the wallet never passes through a state in
 *   which it has forgotten what it owns; `test/forkSimulation.test.ts` and `test/v10Crossing.test.ts` prove that, and
 *   prove the boundary transaction is applied exactly once, by the new variant. Which variant is running is the
 *   runtime's business, not the application's: the wallet's public API speaks the SDK's own types
 *   (`UnshieldedWalletTypes`) throughout.
 *
 *   This wallet retains nothing, and that is the honest difference from the shielded and dust wallets. Unshielded
 *   synchronization is watch-only — the address is public and signing is supplied per call by the caller — so
 *   `startSyncInBackground` takes no argument on any variant and there is no key material for a migration to strand.
 *   The one place the ledger versions genuinely disagree is the _shape_ of a ledger-v8 verifying key, and that is
 *   resolved once, at start, by {@link asV1PublicKey}.
 *
 *   `UnshieldedWallet(configuration)` at the bottom is how this package ships it. `CustomForkingUnshieldedWallet` is the
 *   same wallet over builders the caller chooses, and `SingleVariantUnshieldedWallet.ts` is the composition that gives
 *   up the crossing to run one variant only.
 */
import type * as ledgerV10 from '@midnightntwrk/ledger-v10';
import type * as ledgerV8 from '@midnightntwrk/ledger-v8';
import type * as ledgerV9 from '@midnightntwrk/ledger-v9';
import {
  type AnyTx,
  type NetworkId,
  ProtocolVersion,
  type WalletTransactionUnwrapError,
  type UnboundTx,
  type UnprovenTx,
  WalletTransaction,
  SnapshotFormat,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type UnshieldedAddress } from '@midnightntwrk/wallet-sdk-address-format';
import {
  type ChainVersionProbe,
  makeIndexerChainVersionProbe,
} from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import * as Signatures from '@midnightntwrk/wallet-sdk-capabilities/signatures';
import { type Runtime, WalletBuilder } from '@midnightntwrk/wallet-sdk-runtime';
import { Variant, type VariantBuilder, type WalletLike } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { EitherOps, HList } from '@midnightntwrk/wallet-sdk-utilities';
import { Duration, Effect, Either, Match, Option, Ref, type Scope, pipe } from 'effect';
import * as rx from 'rxjs';
import { type UnsupportedSnapshotVersionError, variantForSnapshot } from './Restore.js';
import {
  type DefaultUnshieldedConfiguration,
  type UnshieldedWalletAPI,
  UnshieldedWalletState,
} from './UnshieldedWalletAPI.js';
import { CoreWallet as V1CoreWallet, V1Builder, V1Tag, type V1Variant } from './v1/index.js';
import { type PublicKey as V1PublicKey } from './v1/KeyStore.js';
import { type SyncUpdate as V1SyncUpdate } from './v1/SyncSchema.js';
import { CoreWallet as V2CoreWallet, Migration as V2Migration, V2Builder, V2Tag, type V2Variant } from './v2/index.js';
import { type SignSegment as V1SignSegment } from './v1/Signing.js';
import { type UnboundTransaction as V1UnboundTransaction } from './v1/TransactionOps.js';
import { type SyncUpdate as V2SyncUpdate } from './v2/SyncSchema.js';
import { type UnboundTransaction as V2UnboundTransaction } from './v2/TransactionOps.js';
import { CoreWallet as V3CoreWallet, Migration as V3Migration, V3Builder, V3Tag, type V3Variant } from './v3/index.js';
import { type SyncUpdate as V3SyncUpdate } from './v3/SyncSchema.js';
import { type UnboundTransaction as V3UnboundTransaction } from './v3/TransactionOps.js';
import {
  type PublicKey,
  type SignSegment,
  type TokenTransfer,
  type UnshieldedKeystore,
  type UnshieldedSecretKey,
  type UtxoHash,
  type UtxoWithMeta,
} from './types/UnshieldedWalletTypes.js';
import { createKeystore as createV2Keystore } from './v2/KeyStore.js';
import { type WalletError as V1WalletError } from './v1/WalletError.js';
import { type WalletError as V2WalletError } from './v2/WalletError.js';
import { type WalletError as V3WalletError } from './v3/WalletError.js';

/**
 * What restoring a unshielded wallet from a snapshot can fail with.
 *
 * @remarks
 *   Two failures, and they mean different things. The snapshot may declare a protocol version no registered variant
 *   reads, which is a fact about this build of the SDK rather than about the snapshot; or the variant that owns it may
 *   be unable to make sense of the bytes, which is a fact about the snapshot. Either is an ordinary thing to meet when
 *   restoring something a user supplied, which is why `tryRestore` reports them rather than throwing.
 */
export type UnshieldedRestoreError = UnsupportedSnapshotVersionError | V1WalletError | V2WalletError | V3WalletError;

/**
 * What a transacting call can fail with.
 *
 * @remarks
 *   Two failures beyond the variant's own: a transaction handed in may have been built in another epoch than the current
 *   variant's, and a signature the caller's signer returns may name a scheme ledger-v8 does not have.
 */
type TransactingError =
  V2WalletError | V3WalletError | WalletTransactionUnwrapError | Signatures.UnsupportedSignatureKindError;

/** What reverting can fail with, on whichever variant is running. */
type RevertingError = V2WalletError | V3WalletError;

/** The V1 variant a forking unshielded wallet registers: the one that reads the chain below `forks.v9`. */
export type V1UnshieldedVariant<TSyncUpdate> = V1Variant<string, TSyncUpdate>;

/** The V2 variant a forking unshielded wallet registers: the one the V1 wallet is migrated into at `forks.v9`. */
export type V2UnshieldedVariant<TSyncUpdate> = V2Variant<string, TSyncUpdate, V2Migration.PreviousLedgerWallet>;

/** The V3 variant a forking unshielded wallet registers: the one the V2 wallet is migrated into at `forks.v10`. */
export type V3UnshieldedVariant<TSyncUpdate> = V3Variant<string, TSyncUpdate, V3Migration.PreviousLedgerWallet>;

/**
 * The sync update each variant of a forking unshielded wallet reads the chain with, keyed by variant.
 *
 * @remarks
 *   A record rather than one type parameter per variant, keyed the way the variants are handed to
 *   {@link CustomForkingUnshieldedWallet}, so a variant added at a later fork adds a key rather than a position.
 */
export type ForkingUnshieldedSyncUpdates = Readonly<{ v1: unknown; v2: unknown; v3: unknown }>;

/** The variants a forking unshielded wallet runs, in registration order. */
export type ForkingUnshieldedVariants<TSyncUpdates extends ForkingUnshieldedSyncUpdates> = [
  Variant.VersionedVariant<V1UnshieldedVariant<TSyncUpdates['v1']>>,
  Variant.VersionedVariant<V2UnshieldedVariant<TSyncUpdates['v2']>>,
  Variant.VersionedVariant<V3UnshieldedVariant<TSyncUpdates['v3']>>,
];

/**
 * A variant builder registered together with the configuration it alone is built from.
 *
 * @remarks
 *   Per-variant rather than shared, because variants in different epochs can mean different and mutually unassignable
 *   things by the same configuration key — a simulator or a transaction-history service belonging to one ledger version
 *   or another. A wallet-wide intersection of those is a configuration no single variant can consume.
 */
export type SelfConfiguredUnshieldedVariant<
  TVariant extends Variant.AnyVariant,
  TConfiguration extends object,
> = Readonly<{
  builder: VariantBuilder.VariantBuilder<TVariant, TConfiguration>;
  configuration: TConfiguration;
}>;

/** What a forking unshielded wallet needs to know about itself, whatever its variants are built from. */
export type ForkingUnshieldedConfiguration = {
  networkId: NetworkId.NetworkId;
  /** Where each ledger version begins on this chain — see {@link ProtocolVersion.ForkSchedule}. */
  forks: ProtocolVersion.ForkSchedule;
  /**
   * How the wallet asks the chain which protocol version it is on, before it chooses a variant to start at.
   *
   * @remarks
   *   Optional, and best-effort where present: a wallet with no probe — or one whose probe does not answer in time —
   *   starts on the lowest variant that can hold its identity, the V1 variant for a schnorr key and the V2 variant for
   *   an ecdsa one, and learns the version from the first message it sees, which is what a wallet with no history has
   *   always done. What a probe buys is the two things that guess costs: a hand-over per fork on every start on a chain
   *   already past it, and, on a chain that has shown this wallet no messages at all, an epoch that never gets
   *   corrected.
   *
   *   It resolves where a wallet may start, never where it can: an identity ledger-v8 cannot hold never starts on the V1
   *   variant, so a chain reported below `forks.v9` starts it on the V2 variant, exactly as no answer would.
   *
   *   Nothing about it can make a start fail. A rejection, a timeout, a version no registered variant covers: each leaves
   *   the wallet exactly where a wallet that never asked would be.
   */
  chainVersionProbe?: ChainVersionProbe;
};

/** A running unshielded wallet that spans the epochs of a fork schedule. */
export type ForkingUnshieldedWallet<TSyncUpdates extends ForkingUnshieldedSyncUpdates> = UnshieldedWalletAPI<string> &
  WalletLike.WalletLike<ForkingUnshieldedVariants<TSyncUpdates>>;

/** The class a forking unshielded wallet is started from. */
export interface ForkingUnshieldedWalletClass<
  TSyncUpdates extends ForkingUnshieldedSyncUpdates,
  TConfiguration extends ForkingUnshieldedConfiguration = ForkingUnshieldedConfiguration,
> extends WalletLike.BaseWalletClass<ForkingUnshieldedVariants<TSyncUpdates>, TConfiguration> {
  /**
   * Builds a wallet that watches the chain for an identity.
   *
   * @remarks
   *   There is no secret here and none is wanted: an unshielded wallet reads public UTXO data addressed to an address
   *   anybody could compute, and signing is supplied per call by the caller. What the wallet does have to settle is
   *   which variant can _hold_ the identity, and that turns on the signature scheme — see {@link asV1PublicKey}. An
   *   ecdsa identity never begins on the V1 variant, because ledger-v8 has no way to express it.
   *
   *   The second question is where the chain is. Asynchronous because answering that can mean asking: with a
   *   {@link ForkingUnshieldedConfiguration.chainVersionProbe} configured, the wallet starts at the variant that owns
   *   the version the chain reports, from the first moment. Without one, or when the question goes unanswered, a
   *   schnorr identity begins on the V1 variant and an ecdsa one on the V2 variant at `forks.v9`, and each follows the
   *   chain across every later fork.
   * @param publicKey The identity to watch, in ledger-v9's shape, which is the one this wallet's public API speaks.
   * @returns A started wallet, on the variant that can hold the identity and — where both can — the one the chain says
   *   it is on.
   */
  startWithPublicKey(publicKey: PublicKey): Promise<ForkingUnshieldedWallet<TSyncUpdates>>;
  /**
   * Restores a wallet from a snapshot, into whichever registered variant wrote it.
   *
   * @param serializedState The serialized wallet state.
   * @returns A wallet started from that state, on the variant that owns its protocol version.
   * @throws UnsupportedSnapshotVersionError if the snapshot declares a version no registered variant reads.
   */
  restore(serializedState: string): ForkingUnshieldedWallet<TSyncUpdates>;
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
   *   {@link UnshieldedRestoreError}.
   */
  tryRestore(serializedState: string): Either.Either<ForkingUnshieldedWallet<TSyncUpdates>, UnshieldedRestoreError>;
}

/**
 * The same identity, as ledger-v8 has it.
 *
 * @remarks
 *   Unshielded's one genuine version break, and the whole of it. A ledger-v9 verifying key is a `{tag, value}` record
 *   naming a signature scheme; a ledger-v8 one is the bare hex, with no room to name anything, because that ledger
 *   version had exactly one scheme. So a schnorr identity narrows losslessly — dropping a tag whose value was never in
 *   doubt — and the cross-ledger migration widens it back on the way over, which is where its `schnorr` default comes
 *   from.
 *
 *   An ecdsa identity does not narrow at all, and `None` says so rather than dropping the tag and producing a ledger-v8
 *   wallet claiming an identity it does not have: an ecdsa key derives a _different_ address, and the migration back
 *   would relabel it `schnorr`, so the round trip is not merely lossy but wrong. The address itself is a scheme-less
 *   hash and is carried, not re-derived, which is why the schnorr narrowing needs no ledger call at all.
 * @param publicKey The identity in ledger-v9's shape.
 * @returns The same identity as ledger-v8 has it, or `None` when that version cannot express it.
 */
export const asV1PublicKey = (publicKey: PublicKey): Option.Option<V1PublicKey> =>
  publicKey.publicKey.tag === 'schnorr'
    ? Option.some({
        publicKey: publicKey.publicKey.value,
        addressHex: publicKey.addressHex,
        address: publicKey.address,
      })
    : Option.none();

/**
 * Makes the keystore an unshielded wallet signs with, in every epoch of the fork schedule, from a secret key.
 *
 * @remarks
 *   The keys are derived by ledger-v9, whose keys name their signature scheme as ledger-v10's do: the V2 and V3 variants
 *   read them as they are, and the V1 variant reaches the same identity through {@link asV1PublicKey}. The keystore is
 *   stated in the SDK's own shapes, so no ledger version's key type reaches the package root.
 * @example
 *   ```typescript
 *   const keystore = createKeystore({ kind: 'schnorr', secret }, NetworkId.NetworkId.Undeployed);
 *   const wallet = await UnshieldedWallet(configuration).startWithPublicKey(PublicKey.fromKeyStore(keystore));
 *   ```;
 *
 * @param secretKey The secret key, and the signature scheme it signs under.
 * @param networkId The network the Bech32m address is encoded for.
 * @returns The keystore over that key.
 */
export const createKeystore = (secretKey: UnshieldedSecretKey, networkId: NetworkId.NetworkId): UnshieldedKeystore =>
  createV2Keystore(secretKey, networkId);

/**
 * Builds an unshielded wallet class over a variant for each epoch of the fork schedule.
 *
 * @remarks
 *   The epochs are `configuration.forks` and nothing else: the V1 variant is registered from the minimum supported
 *   version, the V2 variant from `forks.v9` and the V3 variant from `forks.v10`, so the version at which the runtime
 *   hands over and the version at which each variant stops applying are the same number, taken from one place.
 *
 *   The variants are handed in as a record keyed by variant, the way `forks` is keyed by ledger version, so a variant
 *   added at a later fork adds a key rather than a position. Each is built from its own configuration — see
 *   {@link SelfConfiguredUnshieldedVariant}.
 * @example
 *   ```typescript
 *   const Wallet = CustomForkingUnshieldedWallet(
 *     { networkId, forks },
 *     {
 *       v1: { builder: new V1Builder().withDefaults(), configuration: v1Configuration },
 *       v2: { builder: new V2Builder().withDefaults().withMigration(...), configuration: v2Configuration },
 *       v3: { builder: new V3Builder().withDefaults().withMigration(...), configuration: v3Configuration },
 *     },
 *   );
 *   const wallet = await Wallet.startWithPublicKey(publicKey);
 *   ```;
 *
 * @param configuration What the wallet layer needs: the network, and where the forks lie.
 * @param variants Each variant, keyed by variant, with the configuration it is built from.
 * @returns The wallet class.
 */
export function CustomForkingUnshieldedWallet<
  TV1SyncUpdate,
  TV2SyncUpdate,
  TV3SyncUpdate,
  TV1Config extends object,
  TV2Config extends object,
  TV3Config extends object,
  TConfiguration extends ForkingUnshieldedConfiguration = ForkingUnshieldedConfiguration,
>(
  configuration: TConfiguration,
  variants: Readonly<{
    /** The variant that reads the chain below `forks.v9`, on ledger-v8. */
    v1: SelfConfiguredUnshieldedVariant<V1UnshieldedVariant<TV1SyncUpdate>, TV1Config>;
    /** The variant that reads it from `forks.v9` until `forks.v10`, on ledger-v9. */
    v2: SelfConfiguredUnshieldedVariant<V2UnshieldedVariant<TV2SyncUpdate>, TV2Config>;
    /** The variant that reads it from `forks.v10`, on ledger-v10. */
    v3: SelfConfiguredUnshieldedVariant<V3UnshieldedVariant<TV3SyncUpdate>, TV3Config>;
  }>,
): ForkingUnshieldedWalletClass<Readonly<{ v1: TV1SyncUpdate; v2: TV2SyncUpdate; v3: TV3SyncUpdate }>, TConfiguration> {
  // One type parameter per variant rather than the record the result is keyed by, because each is inferred from the
  // builder handed in under its key, and TypeScript does not infer a type parameter through an indexed access into it.
  type SyncUpdates = Readonly<{ v1: TV1SyncUpdate; v2: TV2SyncUpdate; v3: TV3SyncUpdate }>;
  type Variants = ForkingUnshieldedVariants<SyncUpdates>;

  // Registered through the shape the builder states rather than through the one this function was handed. The two are
  // the same builder; what is dropped is the configuration *type*, which the parameter types have already paired with
  // its builder — and which, left generic, keeps `build`'s "nothing further is owed" argument list unresolvable.
  const v1Builder: VariantBuilder.VariantBuilder<V1UnshieldedVariant<TV1SyncUpdate>, object> = variants.v1.builder;
  const v2Builder: VariantBuilder.VariantBuilder<V2UnshieldedVariant<TV2SyncUpdate>, object> = variants.v2.builder;
  const v3Builder: VariantBuilder.VariantBuilder<V3UnshieldedVariant<TV3SyncUpdate>, object> = variants.v3.builder;

  const BaseWallet: WalletLike.BaseWalletClass<Variants> = WalletBuilder.init()
    .withVariant(ProtocolVersion.MinSupportedVersion, v1Builder, variants.v1.configuration)
    .withVariant(configuration.forks.v9, v2Builder, variants.v2.configuration)
    .withVariant(configuration.forks.v10, v3Builder, variants.v3.configuration)
    .build();

  const registered = BaseWallet.allVariantsRecord();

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

  /** Reads a transaction built below `forks.v9`, refusing one built in any other epoch. */
  const v8Tx = <T>(handle: AnyTx): Effect.Effect<T, WalletTransactionUnwrapError> =>
    EitherOps.toEffect(WalletTransaction.unwrapWithin<T>(handle, v8Epoch));

  /** Reads a transaction built from `forks.v9` until `forks.v10`, refusing one built in any other epoch. */
  const v9Tx = <T>(handle: AnyTx): Effect.Effect<T, WalletTransactionUnwrapError> =>
    EitherOps.toEffect(WalletTransaction.unwrapWithin<T>(handle, v9Epoch));

  /** Reads a transaction built from `forks.v10`, refusing one built in any other epoch. */
  const v10Tx = <T>(handle: AnyTx): Effect.Effect<T, WalletTransactionUnwrapError> =>
    EitherOps.toEffect(WalletTransaction.unwrapWithin<T>(handle, v10Epoch));

  /** Seals a balancing result, which is absent when the wallet had nothing of its own to add. */
  const sealV8 = (result: ledgerV8.UnprovenTransaction | undefined): UnprovenTx | undefined =>
    result === undefined ? undefined : WalletTransaction.adopt('Unproven', result, v8Stamp);

  const sealV9 = (result: ledgerV9.UnprovenTransaction | undefined): UnprovenTx | undefined =>
    result === undefined ? undefined : WalletTransaction.adopt('Unproven', result, v9Stamp);

  const sealV10 = (result: ledgerV10.UnprovenTransaction | undefined): UnprovenTx | undefined =>
    result === undefined ? undefined : WalletTransaction.adopt('Unproven', result, v10Stamp);

  /**
   * Re-seals a transaction this wallet changed in place, at the stamp of the handle it was handed.
   *
   * @remarks
   *   Signing a transaction, or balancing it by adding inputs and change to it, adds to bytes whoever built it fixed; it
   *   does not make this wallet their author. So what goes back out carries the stamp that came in — the floor this
   *   wallet stamps its own transactions with would change it whenever the caller's was any other version of the
   *   epoch.
   */
  const resealAs =
    <TStage extends WalletTransaction.Stage>(handed: AnyTx, stage: TStage) =>
    (changed: { serialize: () => Uint8Array }): WalletTransaction<TStage> =>
      WalletTransaction.adopt(stage, changed, handed.protocolVersion);

  /**
   * Adapts the caller's signer to ledger-v8's signature shape.
   *
   * @remarks
   *   The SDK's signing callback speaks ledger-v9's signature — a scheme and its bytes — because that is the shape an
   *   application writes against once. What ledger-v8 reads is the bytes alone, and only of the one scheme it has, so a
   *   signer that answers with any other is refused by name here rather than at the WASM boundary.
   */
  const loweredSigner =
    (signSegment: SignSegment): V1SignSegment =>
    (data: Uint8Array) =>
      signSegment(data).then((signature) =>
        Either.getOrThrowWith(Signatures.lowerSignature(signature), (error) => error),
      );

  /**
   * How long a start waits for the chain to say which version it is on.
   *
   * @remarks
   *   Short, because what is being bought is small: the alternative to an answer is the hand-over this wallet has always
   *   done, which costs one migration and no correctness on a chain that produces messages. It is a ceiling rather than
   *   a typical cost — an unreachable indexer refuses a connection long before this — and it exists so that a probe
   *   which neither answers nor fails cannot hold a start open indefinitely.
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
   * A fresh state of the variant a probed start begins at, recording the version the chain reported, or nothing when
   * that variant cannot hold the identity.
   *
   * @remarks
   *   Built exactly as the head-variant boot path builds its own — the identity, in the shape that variant holds it — and
   *   then annotated with the observed version, which is what keeps a variant from starting outside its own activation
   *   range and signalling backwards on sight.
   * @param variant The variant the chain's version resolved to.
   * @param publicKey The identity in the shape this wallet's API speaks.
   * @param v1PublicKey The same identity as ledger-v8 has it, which only a schnorr identity has.
   * @param version The version the chain reported.
   */
  const freshStateAt = (
    variant: HList.Each<Variants>,
    publicKey: PublicKey,
    v1PublicKey: Option.Option<V1PublicKey>,
    version: ProtocolVersion.ProtocolVersion,
  ): Option.Option<V1CoreWallet | V2CoreWallet | V3CoreWallet> =>
    Match.value(Variant.getVersionedVariantTag(variant)).pipe(
      Match.when(V3Tag, () =>
        Option.some(V3CoreWallet.withProtocolVersion(V3CoreWallet.init(publicKey, configuration.networkId), version)),
      ),
      Match.when(V2Tag, () =>
        Option.some(V2CoreWallet.withProtocolVersion(V2CoreWallet.init(publicKey, configuration.networkId), version)),
      ),
      Match.orElse(() =>
        Option.map(v1PublicKey, (key) =>
          V1CoreWallet.withProtocolVersion(V1CoreWallet.init(key, configuration.networkId), version),
        ),
      ),
    );

  return class ForkingUnshieldedWalletImplementation
    extends BaseWallet
    implements ForkingUnshieldedWallet<SyncUpdates>
  {
    static readonly configuration: TConfiguration = configuration;

    static startWithPublicKey(publicKey: PublicKey): Promise<ForkingUnshieldedWalletImplementation> {
      const v1PublicKey = asV1PublicKey(publicKey);
      return pipe(
        probedStart,
        Effect.map((probed) =>
          pipe(
            probed,
            // Where the chain says it is, provided the variant there can hold the identity: one the chain places below
            // `forks.v9` is no start for an identity ledger-v8 cannot express.
            Option.flatMap(({ version, variant }) =>
              Option.map(freshStateAt(variant, publicKey, v1PublicKey, version), (state) => ({ variant, state })),
            ),
            Option.match({
              onSome: ({ variant, state }) =>
                ForkingUnshieldedWalletImplementation.startAtVariant(
                  ForkingUnshieldedWalletImplementation,
                  variant,
                  state,
                ),
              onNone: () =>
                Option.match(v1PublicKey, {
                  // The chain was not asked or did not answer: below `forks.v9`, where a wallet with no history
                  // belongs, letting the runtime hand over each time the chain says so.
                  onSome: (key) =>
                    ForkingUnshieldedWalletImplementation.startFirst(
                      ForkingUnshieldedWalletImplementation,
                      V1CoreWallet.init(key, configuration.networkId),
                    ),
                  // An identity ledger-v8 cannot express starts on the V2 variant, the lowest that can hold it, and
                  // follows the chain from there. Stamped with `forks.v9` rather than left at the minimum: a variant
                  // that starts from a state outside its own activation range reports that on sight and would migrate
                  // away from itself. The state does belong to this variant, so it says so.
                  onNone: () =>
                    ForkingUnshieldedWalletImplementation.startAtVariant(
                      ForkingUnshieldedWalletImplementation,
                      registered[V2Tag],
                      V2CoreWallet.withProtocolVersion(
                        V2CoreWallet.init(publicKey, configuration.networkId),
                        configuration.forks.v9,
                      ),
                    ),
                }),
            }),
          ),
        ),
        Effect.runPromise,
      );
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
    ): ReturnType<typeof ForkingUnshieldedWalletImplementation.variantFor> {
      // Exhaustive on purpose: a writer added to `SNAPSHOT_WRITERS` must fail here at compile time, never fall
      // through to a variant that did not write the snapshot.
      const tag = Match.value(writer).pipe(
        Match.when(SnapshotFormat.V1_SNAPSHOT_WRITER, () => V1Tag),
        Match.when(SnapshotFormat.V2_SNAPSHOT_WRITER, () => V2Tag),
        Match.when(SnapshotFormat.V3_SNAPSHOT_WRITER, () => V3Tag),
        Match.exhaustive,
      );
      return Option.fromNullable(
        ForkingUnshieldedWalletImplementation.allVariants().find(
          (variant) => Variant.getVersionedVariantTag(variant) === tag,
        ),
      );
    }

    static tryRestore(
      serializedState: string,
    ): Either.Either<ForkingUnshieldedWalletImplementation, UnshieldedRestoreError> {
      const headVariant = HList.head(ForkingUnshieldedWalletImplementation.allVariants());
      return variantForSnapshot(
        serializedState,
        (version) => ForkingUnshieldedWalletImplementation.variantFor(version),
        headVariant,
        (writer) => ForkingUnshieldedWalletImplementation.variantWrittenBy(writer),
        // Each variant's activation as registered here, so a writer never takes a snapshot from below its own range.
        (variant) => variant.sinceVersion,
      ).pipe(
        // Stated with its result type because the resolved variant is any of the registered ones, so its deserializer
        // is any of theirs: what comes back is a state of whichever one wrote the snapshot, which is what
        // `startAtVariant` takes.
        Either.flatMap((variant): Either.Either<ForkingUnshieldedWalletImplementation, UnshieldedRestoreError> => {
          const deserialized: Either.Either<V1CoreWallet | V2CoreWallet | V3CoreWallet, UnshieldedRestoreError> =
            variant.variant.deserializeState(serializedState);
          return Either.map(deserialized, (state) =>
            ForkingUnshieldedWalletImplementation.startAtVariant(ForkingUnshieldedWalletImplementation, variant, state),
          );
        }),
      );
    }

    static restore(serializedState: string): ForkingUnshieldedWalletImplementation {
      return Either.getOrThrowWith(ForkingUnshieldedWalletImplementation.tryRestore(serializedState), (error) => error);
    }

    readonly state: rx.Observable<UnshieldedWalletState<string>>;

    /**
     * Whether the activation watcher has been registered.
     *
     * @remarks
     *   Registration is per wallet, not per `start`: watchers accumulate, so registering on every call would restart sync
     *   once per historical `start` on the next activation. Flipped with `getAndSet` so concurrent `start` calls cannot
     *   both observe it unset.
     */
    readonly #watcherRegistered = Ref.unsafeMake(false);

    /**
     * Whether the wallet is currently started.
     *
     * @remarks
     *   The unshielded counterpart of the retained start material the shielded and dust wallets hold. This wallet is
     *   watch-only — sync needs nothing secret, and signing is supplied per call by the caller — so there is no key to
     *   keep and the restart needs no argument. All the watcher has to know is whether a stopped wallet should be left
     *   stopped, which is what this records; `stop` clears it so a stopped wallet cannot be resurrected by a late
     *   activation.
     */
    readonly #started = Ref.unsafeMake(false);

    constructor(runtime: Runtime.Runtime<Variants>, scope: Scope.CloseableScope) {
      super(runtime, scope);
      this.state = this.rawState.pipe(
        rx.map((emission) =>
          // The capabilities that understand a state and the state itself are chosen together, in the branch where
          // the producing variant is known. The variants' capability types are structurally identical, so a capability
          // of one would type-check against a state of another and be wrong at runtime.
          emission.variantTag === V3Tag
            ? UnshieldedWalletState.fromVariant(registered[V3Tag].variant, emission)
            : emission.variantTag === V2Tag
              ? UnshieldedWalletState.fromVariant(registered[V2Tag].variant, emission)
              : UnshieldedWalletState.fromVariant(registered[V1Tag].variant, emission),
        ),
        rx.shareReplay({ refCount: true, bufferSize: 1 }),
      );
    }

    /**
     * Starts background synchronization on whichever variant is current.
     *
     * @remarks
     *   Takes no argument, in any epoch, and that is the shape of the whole wallet: an unshielded wallet watches an
     *   address, and an address is public. A migration therefore strands nothing — the new variant is simply told to
     *   start, exactly as the old one was.
     */
    start(): Promise<void> {
      return Effect.gen(this, function* () {
        yield* Ref.set(this.#started, true);

        // Registered before the first dispatch, and only once: `onVariantActivation` resolves only after its
        // subscription is live, so an activation racing this call is queued rather than missed.
        const alreadyRegistered = yield* Ref.getAndSet(this.#watcherRegistered, true);
        if (!alreadyRegistered) {
          yield* this.runtime.onVariantActivation({
            [V1Tag]: (v1) => this.#resumeSyncOn(v1),
            [V2Tag]: (v2) => this.#resumeSyncOn(v2),
            [V3Tag]: (v3) => this.#resumeSyncOn(v3),
          });
        }

        yield* this.runtime.dispatch({
          [V1Tag]: (v1) => v1.startSyncInBackground(),
          [V2Tag]: (v2) => v2.startSyncInBackground(),
          [V3Tag]: (v3) => v3.startSyncInBackground(),
        });
      }).pipe(Effect.runPromise);
    }

    /** Starts synchronization on a variant that has just become current, unless the wallet has been stopped. */
    #resumeSyncOn(running: { startSyncInBackground: () => Effect.Effect<void> }): Effect.Effect<void> {
      return Ref.get(this.#started).pipe(
        // Stopped, or never started: there is nothing to resume.
        Effect.flatMap((started) => (started ? running.startSyncInBackground() : Effect.void)),
      );
    }

    override async stop(): Promise<void> {
      // Cleared before the runtime is torn down, so a stopped wallet cannot be resurrected by an in-flight activation.
      Ref.set(this.#started, false).pipe(Effect.runSync);
      await super.stop();
    }

    balanceFinalizedTransaction(tx: AnyTx): Promise<UnprovenTx | undefined> {
      return this.runtime
        .dispatch<UnprovenTx | undefined, TransactingError>({
          [V1Tag]: (v1) =>
            v8Tx<ledgerV8.FinalizedTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v1.balanceFinalizedTransaction(unwrapped)),
              Effect.map(sealV8),
            ),
          [V2Tag]: (v2) =>
            v9Tx<ledgerV9.FinalizedTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v2.balanceFinalizedTransaction(unwrapped)),
              Effect.map(sealV9),
            ),
          [V3Tag]: (v3) =>
            v10Tx<ledgerV10.FinalizedTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v3.balanceFinalizedTransaction(unwrapped)),
              Effect.map(sealV10),
            ),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Balances an unbound transaction, which happens in place rather than by producing a second transaction.
     *
     * @returns The transaction with this wallet's inputs added, or nothing when it needed none.
     */
    balanceUnboundTransaction(tx: AnyTx): Promise<UnboundTx | undefined> {
      return this.runtime
        .dispatch<UnboundTx | undefined, TransactingError>({
          [V1Tag]: (v1) =>
            v8Tx<V1UnboundTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v1.balanceUnboundTransaction(unwrapped)),
              Effect.map((result) => (result === undefined ? undefined : resealAs(tx, 'Unbound')(result))),
            ),
          [V2Tag]: (v2) =>
            v9Tx<V2UnboundTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v2.balanceUnboundTransaction(unwrapped)),
              Effect.map((result) => (result === undefined ? undefined : resealAs(tx, 'Unbound')(result))),
            ),
          [V3Tag]: (v3) =>
            v10Tx<V3UnboundTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v3.balanceUnboundTransaction(unwrapped)),
              Effect.map((result) => (result === undefined ? undefined : resealAs(tx, 'Unbound')(result))),
            ),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Balances an unproven transaction, which happens in place rather than by producing a second transaction.
     *
     * @returns The transaction with this wallet's inputs added, or nothing when it needed none.
     */
    balanceUnprovenTransaction(tx: AnyTx): Promise<UnprovenTx | undefined> {
      return this.runtime
        .dispatch<UnprovenTx | undefined, TransactingError>({
          [V1Tag]: (v1) =>
            v8Tx<ledgerV8.UnprovenTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v1.balanceUnprovenTransaction(unwrapped)),
              Effect.map((result) => (result === undefined ? undefined : resealAs(tx, 'Unproven')(result))),
            ),
          [V2Tag]: (v2) =>
            v9Tx<ledgerV9.UnprovenTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v2.balanceUnprovenTransaction(unwrapped)),
              Effect.map((result) => (result === undefined ? undefined : resealAs(tx, 'Unproven')(result))),
            ),
          [V3Tag]: (v3) =>
            v10Tx<ledgerV10.UnprovenTransaction>(tx).pipe(
              Effect.flatMap((unwrapped) => v3.balanceUnprovenTransaction(unwrapped)),
              Effect.map((result) => (result === undefined ? undefined : resealAs(tx, 'Unproven')(result))),
            ),
        })
        .pipe(Effect.runPromise);
    }

    transferTransaction(outputs: readonly TokenTransfer[], ttl: Date): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            v1
              .transferTransaction(outputs, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v8Stamp))),
          [V2Tag]: (v2) =>
            v2
              .transferTransaction(outputs, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v9Stamp))),
          [V3Tag]: (v3) =>
            v3
              .transferTransaction(outputs, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v10Stamp))),
        })
        .pipe(Effect.runPromise);
    }

    rotateUtxos(
      guaranteedUtxos: readonly UtxoWithMeta[],
      fallibleUtxos: readonly UtxoWithMeta[],
      nightVerifyingKey: Signatures.Signing.SignatureVerifyingKey,
      ttl: Date,
    ): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            EitherOps.toEffect(Signatures.lowerSignatureVerifyingKey(nightVerifyingKey)).pipe(
              Effect.flatMap((key) => v1.rotateUtxos(guaranteedUtxos, fallibleUtxos, key, ttl)),
              Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v8Stamp)),
            ),
          [V2Tag]: (v2) =>
            v2
              .rotateUtxos(guaranteedUtxos, fallibleUtxos, nightVerifyingKey, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v9Stamp))),
          [V3Tag]: (v3) =>
            v3
              .rotateUtxos(guaranteedUtxos, fallibleUtxos, nightVerifyingKey, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v10Stamp))),
        })
        .pipe(Effect.runPromise);
    }

    initSwap(
      desiredInputs: Record<ledgerV9.RawTokenType, bigint>,
      desiredOutputs: readonly TokenTransfer[],
      ttl: Date,
    ): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            v1
              .initSwap(desiredInputs, desiredOutputs, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v8Stamp))),
          [V2Tag]: (v2) =>
            v2
              .initSwap(desiredInputs, desiredOutputs, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v9Stamp))),
          [V3Tag]: (v3) =>
            v3
              .initSwap(desiredInputs, desiredOutputs, ttl)
              .pipe(Effect.map((tx) => WalletTransaction.adopt('Unproven', tx, v10Stamp))),
        })
        .pipe(Effect.runPromise);
    }

    signUnprovenTransaction(transaction: AnyTx, signSegment: SignSegment): Promise<UnprovenTx> {
      return this.runtime
        .dispatch<UnprovenTx, TransactingError>({
          [V1Tag]: (v1) =>
            v8Tx<ledgerV8.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((unwrapped) => v1.signUnprovenTransaction(unwrapped, loweredSigner(signSegment))),
              Effect.map(resealAs(transaction, 'Unproven')),
            ),
          [V2Tag]: (v2) =>
            v9Tx<ledgerV9.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((unwrapped) => v2.signUnprovenTransaction(unwrapped, signSegment)),
              Effect.map(resealAs(transaction, 'Unproven')),
            ),
          [V3Tag]: (v3) =>
            v10Tx<ledgerV10.UnprovenTransaction>(transaction).pipe(
              Effect.flatMap((unwrapped) => v3.signUnprovenTransaction(unwrapped, signSegment)),
              Effect.map(resealAs(transaction, 'Unproven')),
            ),
        })
        .pipe(Effect.runPromise);
    }

    signUnboundTransaction(transaction: AnyTx, signSegment: SignSegment): Promise<UnboundTx> {
      return this.runtime
        .dispatch<UnboundTx, TransactingError>({
          [V1Tag]: (v1) =>
            v8Tx<V1UnboundTransaction>(transaction).pipe(
              Effect.flatMap((unwrapped) => v1.signUnboundTransaction(unwrapped, loweredSigner(signSegment))),
              Effect.map(resealAs(transaction, 'Unbound')),
            ),
          [V2Tag]: (v2) =>
            v9Tx<V2UnboundTransaction>(transaction).pipe(
              Effect.flatMap((unwrapped) => v2.signUnboundTransaction(unwrapped, signSegment)),
              Effect.map(resealAs(transaction, 'Unbound')),
            ),
          [V3Tag]: (v3) =>
            v10Tx<V3UnboundTransaction>(transaction).pipe(
              Effect.flatMap((unwrapped) => v3.signUnboundTransaction(unwrapped, signSegment)),
              Effect.map(resealAs(transaction, 'Unbound')),
            ),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Un-books the UTxOs a transaction of this wallet's had reserved, returning them to the available set.
     *
     * @remarks
     *   A transaction built in another epoch has nothing booked in the running variant to release, so this resolves
     *   having done nothing. That is a fact about the crossing rather than an assumption made here: each cross-ledger
     *   migration ({@link V2Migration.makeCrossLedgerMigration}, {@link V3Migration.makeCrossLedgerMigration}) restores
     *   every UTxO the variant before it had booked as _available_, precisely because a transaction of one ledger
     *   version can never be included past the fork that ends it — so by the time a variant is running, no handle of an
     *   earlier epoch is holding anything. Doing nothing is therefore the whole of the correct behaviour, not a release
     *   quietly skipped.
     *
     *   It is also the one place a version mismatch is not an error: the facade reverts all three wallets together when a
     *   submission fails in a way that proves no block holds the transaction, and a refusal here would strand that
     *   whole path over a transaction this wallet was never holding anything for.
     * @param transaction The transaction to un-book.
     */
    revertTransaction(transaction: AnyTx): Promise<void> {
      return this.runtime
        .dispatch<void, RevertingError>({
          [V1Tag]: (v1) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV8.Transaction<ledgerV8.SignatureEnabled, ledgerV8.Proofish, ledgerV8.Bindingish>
              >(transaction, v8Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v1.revertTransaction(unwrapped) },
            ),
          [V2Tag]: (v2) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV9.Transaction<ledgerV9.SignatureEnabled, ledgerV9.Proofish, ledgerV9.Bindingish>
              >(transaction, v9Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v2.revertTransaction(unwrapped) },
            ),
          [V3Tag]: (v3) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV10.Transaction<ledgerV10.SignatureEnabled, ledgerV10.Proofish, ledgerV10.Bindingish>
              >(transaction, v10Epoch),
              { onLeft: () => Effect.void, onRight: (unwrapped) => v3.revertTransaction(unwrapped) },
            ),
        })
        .pipe(Effect.runPromise);
    }

    /**
     * Un-books the UTxOs that the failed fallible segments of a partially successful transaction had reserved,
     * returning them to the available set.
     *
     * @remarks
     *   A partial success applied every intent's guaranteed offer (all in segment 0) and every fallible segment not in
     *   `failedSegments`; the intent at segment `s` runs its fallible offer in segment `s`. So only the own inputs of
     *   the fallible offers of the intents in `failedSegments` are released. Coins the guaranteed offers and the
     *   successful segments spent stay pending until sync settles them.
     *
     *   As with {@link revertTransaction}, a transaction built in another epoch has nothing booked in the running variant,
     *   so this resolves having done nothing rather than failing.
     * @param transaction The transaction that landed as a partial success.
     * @param failedSegments Ids of the fallible segments the chain did not apply.
     */
    revertFailedSegments(transaction: AnyTx, failedSegments: ReadonlyArray<number>): Promise<void> {
      return this.runtime
        .dispatch<void, RevertingError>({
          [V1Tag]: (v1) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV8.Transaction<ledgerV8.SignatureEnabled, ledgerV8.Proofish, ledgerV8.Bindingish>
              >(transaction, v8Epoch),
              {
                onLeft: () => Effect.void,
                onRight: (unwrapped) => v1.revertFailedSegments(unwrapped, failedSegments),
              },
            ),
          [V2Tag]: (v2) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV9.Transaction<ledgerV9.SignatureEnabled, ledgerV9.Proofish, ledgerV9.Bindingish>
              >(transaction, v9Epoch),
              {
                onLeft: () => Effect.void,
                onRight: (unwrapped) => v2.revertFailedSegments(unwrapped, failedSegments),
              },
            ),
          [V3Tag]: (v3) =>
            Either.match(
              WalletTransaction.unwrapWithin<
                ledgerV10.Transaction<ledgerV10.SignatureEnabled, ledgerV10.Proofish, ledgerV10.Bindingish>
              >(transaction, v10Epoch),
              {
                onLeft: () => Effect.void,
                onRight: (unwrapped) => v3.revertFailedSegments(unwrapped, failedSegments),
              },
            ),
        })
        .pipe(Effect.runPromise);
    }

    revertUtxos(utxoIds: ReadonlyArray<UtxoHash>): Promise<void> {
      return this.runtime
        .dispatch<void, RevertingError>({
          [V1Tag]: (v1) => v1.revertUtxos(utxoIds),
          [V2Tag]: (v2) => v2.revertUtxos(utxoIds),
          [V3Tag]: (v3) => v3.revertUtxos(utxoIds),
        })
        .pipe(Effect.runPromise);
    }

    releaseRestoredPending(coveredIds: ReadonlyArray<UtxoHash>): Promise<void> {
      return this.runtime
        .dispatch<void, RevertingError>({
          [V1Tag]: (v1) => v1.releaseRestoredPending(coveredIds),
          [V2Tag]: (v2) => v2.releaseRestoredPending(coveredIds),
          [V3Tag]: (v3) => v3.releaseRestoredPending(coveredIds),
        })
        .pipe(Effect.runPromise);
    }

    waitForSyncedState(allowedGap: bigint = 0n): Promise<UnshieldedWalletState<string>> {
      return rx.firstValueFrom(this.state.pipe(rx.filter((state) => state.progress.isCompleteWithin(allowedGap))));
    }

    /**
     * Serializes the most recent state. It's preferable to use [[UnshieldedWalletState.serialize]] instead, to know
     * exactly which state is serialized.
     */
    serializeState(): Promise<string> {
      return rx.firstValueFrom(this.state).then((state) => state.serialize());
    }

    getAddress(): Promise<UnshieldedAddress> {
      return rx.firstValueFrom(this.state).then((state) => state.address);
    }
  };
}

/** The sync update each variant of the wallet this package ships reads the chain with. */
export type UnshieldedSyncUpdates = Readonly<{ v1: V1SyncUpdate; v2: V2SyncUpdate; v3: V3SyncUpdate }>;

/** An unshielded wallet built the way this package ships it: one variant for each epoch of the fork schedule. */
export type UnshieldedWallet = ForkingUnshieldedWallet<UnshieldedSyncUpdates>;

/** The class {@link UnshieldedWallet} builds. */
export type UnshieldedWalletClass = ForkingUnshieldedWalletClass<UnshieldedSyncUpdates, DefaultUnshieldedConfiguration>;

/**
 * Builds the unshielded wallet this package ships: the default variant for each epoch of `configuration.forks`.
 *
 * @remarks
 *   Every variant reads the chain through the indexer's unshielded-transaction subscription and records transaction
 *   history in the same storage, and all are built from the same application configuration, because what they ask for
 *   is identical — unshielded sync carries no ledger object in either direction, only public UTXO records as JSON.
 *
 *   Transacting, synchronization, balances, coins, addresses, serialization, restore and reverting all work in every
 *   epoch: each variant builds with its own ledger version, and what it produces says which version built it.
 *
 *   **The chain is asked where it is before a variant is chosen.** The indexer this wallet already syncs from answers
 *   which protocol version the chain is on, so a start on a chain past a fork begins on the variant that owns it rather
 *   than handing over immediately. An application that would rather ask something else — a cache, a value it already
 *   holds — supplies its own `chainVersionProbe`; one whose chain cannot be reached loses nothing, because the answer
 *   is best-effort and its absence is the behaviour this wallet had before.
 * @param configuration What the wallet and all its variants are built from, including where the forks lie.
 * @returns The wallet class.
 */
export function UnshieldedWallet(configuration: DefaultUnshieldedConfiguration): UnshieldedWalletClass {
  const withProbe: DefaultUnshieldedConfiguration = {
    ...configuration,
    chainVersionProbe: configuration.chainVersionProbe ?? makeIndexerChainVersionProbe(configuration),
  };
  return CustomForkingUnshieldedWallet(withProbe, {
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
