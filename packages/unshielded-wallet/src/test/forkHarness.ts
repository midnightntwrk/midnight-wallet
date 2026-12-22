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
 * The shipped forking unshielded wallet, driven over an in-memory timeline, with the channels a fork proof needs.
 *
 * @remarks
 *   Everything here is observation and simulated infrastructure. The wallet itself is the one the package ships —
 *   {@link CustomForkingUnshieldedWallet}, the same composition `UnshieldedWallet(configuration)` uses — with each
 *   variant's sync _service_ replaced by a numbered, version-tagged timeline instead of a WebSocket to an indexer, and
 *   the V2 variant's migration wrapped so both ends of the hand-over can be recorded as plain data. The capability that
 *   folds a message into the wallet, boundary rule and all, is the real one.
 *
 *   This harness is markedly simpler than the shielded and dust equivalents, and the reason is the point of the whole
 *   unshielded increment: there is no key to retain. Unshielded synchronization is watch-only — the address is public
 *   and signing is supplied per call by the caller — so `startSyncInBackground` takes no argument on either variant,
 *   the activation watcher re-dispatches with nothing, and none of the start-aux machinery those wallets need applies
 *   here. What the wallet is started with is an identity, and the harness hands it the one an application holds: a
 *   {@link PublicKey}, in the SDK's shape.
 */
import {
  IndexerLiveness,
  NetworkId,
  type ProtocolState,
  ProtocolVersion,
  type VariantState,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { type WalletRuntimeError } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import * as Variants from '@midnightntwrk/wallet-sdk-utilities/testing/variants';
import { Deferred, Effect, FiberId, HashMap, Option, Stream, pipe } from 'effect';
import {
  CustomForkingUnshieldedWallet,
  type ForkingUnshieldedWallet,
  type ForkingUnshieldedWalletClass,
} from '../UnshieldedWallet.js';
import { type PublicKey } from '../types/UnshieldedWalletTypes.js';
import { CustomUnshieldedWallet, type CustomizedUnshieldedWallet } from '../SingleVariantUnshieldedWallet.js';
import { type CoreWallet as V1CoreWallet } from '../v1/CoreWallet.js';
import { coreStateOf as v1CoreStateOf } from '../v1/RunningV1Variant.js';
import * as V1Migration from '../v1/Migration.js';
import * as V1Sync from '../v1/Sync.js';
import { type SyncUpdate as V1Update } from '../v1/SyncSchema.js';
import { type TransactionHistoryService as V1History } from '../v1/TransactionHistory.js';
import { V1Builder } from '../v1/V1Builder.js';
import { type CoreWallet as V2CoreWallet } from '../v2/CoreWallet.js';
import { coreStateOf as v2CoreStateOf } from '../v2/RunningV2Variant.js';
import * as V2Migration from '../v2/Migration.js';
import * as V2Sync from '../v2/Sync.js';
import { type IndexerLivenessUpdate, type SyncUpdate as V2Update } from '../v2/SyncSchema.js';
import { type TransactionHistoryService as V2History } from '../v2/TransactionHistory.js';
import { V2Builder } from '../v2/V2Builder.js';
import { type CoreWallet as V3CoreWallet } from '../v3/CoreWallet.js';
import { coreStateOf as v3CoreStateOf } from '../v3/RunningV3Variant.js';
import * as V3Migration from '../v3/Migration.js';
import * as V3Sync from '../v3/Sync.js';
import { type SyncUpdate as V3Update } from '../v3/SyncSchema.js';
import { type TransactionHistoryService as V3History } from '../v3/TransactionHistory.js';
import { V3Builder } from '../v3/V3Builder.js';
import { type TimelineItem } from './forkTimeline.js';

// =============================================================================
// Observation channels
// =============================================================================

/**
 * A migration captured as plain data.
 *
 * @remarks
 *   Captured rather than inspected live so assertions can be made after the crossing, when the V1 variant's scope has
 *   closed.
 */
export type CapturedMigration = {
  readonly from: MigrationSide;
  readonly to: MigrationSide;
};

/** The version-agnostic view of a wallet on either side of a fork. */
export type MigrationSide = {
  readonly utxos: readonly CarriedUtxo[];
  readonly appliedId: bigint;
  readonly protocolVersion: bigint;
  readonly networkId: string;
  readonly address: string;
  /** The hash of each transaction the wallet owes its history, oldest first. */
  readonly owedHashes: readonly string[];
};

/** A UTXO as plain data, comparable across ledger versions. */
export type CarriedUtxo = {
  readonly value: bigint;
  readonly owner: string;
  readonly type: string;
  readonly intentHash: string;
  readonly outputNo: number;
  readonly ctime: number;
  /** Whether the wallet holds it as registered for Dust generation. */
  readonly registeredForDustGeneration: boolean;
};

/** A core state, whichever variant holds it. */
type AnyCoreWallet = V1CoreWallet | V2CoreWallet | V3CoreWallet;

const sideOf = (wallet: AnyCoreWallet): MigrationSide => ({
  utxos: utxosOf(wallet),
  appliedId: wallet.progress.appliedId,
  protocolVersion: wallet.protocolVersion,
  networkId: wallet.networkId,
  address: wallet.publicKey.address,
  owedHashes: owedHashesOf(wallet.historyBacklog),
});

const owedHashesOf = <TEntry extends { readonly transaction: { readonly hash: string } }>(
  backlog: HistoryBacklog.HistoryBacklog<TEntry> | undefined,
): readonly string[] =>
  HistoryBacklog.entries(backlog ?? HistoryBacklog.empty<TEntry>()).map((owed) => owed.transaction.hash);

/** A held UTXO reduced to plain data, comparable across ledger versions. */
const plainUtxo = (held: {
  readonly utxo: {
    readonly value: bigint;
    readonly owner: string;
    readonly type: string;
    readonly intentHash: string;
    readonly outputNo: number;
  };
  readonly meta: { readonly ctime: Date; readonly registeredForDustGeneration: boolean };
}): CarriedUtxo => ({
  value: held.utxo.value,
  owner: held.utxo.owner,
  type: held.utxo.type,
  intentHash: held.utxo.intentHash,
  outputNo: held.utxo.outputNo,
  ctime: held.meta.ctime.getTime(),
  registeredForDustGeneration: held.meta.registeredForDustGeneration,
});

const sortedCarried = (utxos: readonly CarriedUtxo[]): readonly CarriedUtxo[] =>
  [...utxos].sort((a, b) => (a.value === b.value ? a.outputNo - b.outputNo : Number(a.value - b.value)));

/** Every available UTXO, as plain data, in a stable order so two sides can be compared directly. */
export const utxosOf = (wallet: AnyCoreWallet): readonly CarriedUtxo[] =>
  sortedCarried(Array.from(HashMap.values(wallet.state.availableUtxos), plainUtxo));

/**
 * Every _booked_ UTXO, as plain data, in the same stable order.
 *
 * @remarks
 *   The sibling of {@link utxosOf}, and the one a proof about the crossing needs: a UTXO that is neither released nor
 *   spent is still held by the wallet and would pass any assertion made only about totals. Only reading the booked map
 *   separately distinguishes "returned to the available set" from "still reserved for a transaction that cannot land".
 */
export const bookedUtxosOf = (wallet: AnyCoreWallet): readonly CarriedUtxo[] =>
  sortedCarried(Array.from(HashMap.values(wallet.state.pendingUtxos), ({ utxo }) => plainUtxo(utxo)));

/** The core state an unshielded wallet state carries, read back by whichever variant produced it. */
export const eitherCoreStateOf = (walletState: Readonly<{ state: VariantState }>): AnyCoreWallet =>
  Option.getOrElse(v3CoreStateOf(walletState), () =>
    Variants.eitherCoreStateOf(walletState, v2CoreStateOf, v1CoreStateOf),
  );

/** What a cross-ledger migration reads off the wallet it replaces, whichever variant's migration it is. */
type PreviousWallet = V2Migration.PreviousLedgerWallet | V3Migration.PreviousLedgerWallet;

/** Wraps a real cross-ledger migration so the test can see exactly what crossed. */
const capturingCrossLedgerMigration = <TPrevious extends PreviousWallet, TMigrated extends AnyCoreWallet, TError>(
  inner: { migrate: (previousState: TPrevious) => Effect.Effect<TMigrated, TError> },
  captured: Deferred.Deferred<CapturedMigration>,
): { migrate: (previousState: TPrevious) => Effect.Effect<TMigrated, TError> } => {
  return {
    migrate: (previousState) =>
      pipe(
        inner.migrate(previousState),
        Effect.tap((migrated) =>
          Deferred.succeed(captured, {
            from: {
              utxos: sortedCarried(Array.from(HashMap.values(previousState.state.availableUtxos), plainUtxo)),
              appliedId: previousState.progress.appliedId,
              protocolVersion: previousState.protocolVersion,
              networkId: previousState.networkId,
              address: previousState.publicKey.address,
              owedHashes: owedHashesOf(previousState.historyBacklog),
            },
            to: sideOf(migrated),
          }),
        ),
      ),
  };
};

// =============================================================================
// Stand-ins for services the proof does not exercise
// =============================================================================

/**
 * Transaction history reduced to nothing.
 *
 * @remarks
 *   The real service needs an indexer connection and a storage instance, neither of which says anything about crossing a
 *   fork. Written out once per variant because the two `TransactionHistoryService` types name their own ledger
 *   version's update.
 */
const noOpV1History: V1History = { put: () => Effect.void };
const noOpV2History: V2History = { put: () => Effect.void };
const noOpV3History: V3History = { put: () => Effect.void };

/** What each variant is configured with, on top of what its builder already asks for. */
type SourceConfiguration = Readonly<{
  networkId: NetworkId.NetworkId;
  /** The single timeline both variants read, each decoding it as its own ledger version's update. */
  timeline: readonly TimelineItem[];
  /**
   * The verdicts the liveness feed reports, in place of the single `Skipped` an in-memory timeline gives by default.
   *
   * @remarks
   *   Replayed as given, whatever verdict the wallet starts from: unlike the shipped feed, it is not seeded from the
   *   wallet's own state. Both variants also share this one stream, so a verdict offered while one variant hands over
   *   to the other can reach either.
   */
  liveness?: Stream.Stream<IndexerLiveness.IndexerLiveness>;
  /** Whether the source stays open after the timeline, as a live subscription does, instead of ending. */
  openEnded?: boolean;
  /** Holds back every message from `id` on until `until` completes, whichever variant asks for it. */
  holdFrom?: TimelineHold;
}>;

/** Messages from `id` on, held back until `until` completes. */
export type TimelineHold = Readonly<{ id: number; until: Effect.Effect<void> }>;

/** The one liveness verdict an in-memory timeline can give on its own. */
const noLivenessCheck = IndexerLiveness.Skipped({ reason: 'no-liveness-feed' });

/**
 * A sync service over an in-memory timeline, honouring the wallet's cursor.
 *
 * @remarks
 *   This is the whole fidelity of the model, and it is deliberately the one thing not stubbed away: the source is asked
 *   for everything _after_ the cursor the wallet presents, exactly as the indexer subscription is
 *   (`subscription(transactionId: appliedId)`). A V2 variant that resumes from a parked cursor therefore really does
 *   re-fetch the boundary transaction, and one that resumed from a bumped cursor really would miss it.
 */
const timelineSyncService = <TUpdate>(
  configuration: SourceConfiguration,
  toUpdate: (item: TimelineItem) => TUpdate,
  toLivenessUpdate: (verdict: IndexerLiveness.IndexerLiveness) => TUpdate,
) => ({
  // A source that ends is one the variant treats as dropped: it clears `isConnected` and reconnects. Tests that need a
  // wallet to stay connected at the tip ask for the source to stay open, as a live indexer subscription does.
  updates: (state: AnyCoreWallet) => {
    const unread = configuration.timeline.filter((item) => BigInt(item.id) > state.progress.appliedId);
    const hold = configuration.holdFrom;
    const served =
      hold === undefined
        ? Stream.fromIterable(unread.map(toUpdate))
        : Stream.fromIterable(unread.filter((item) => item.id < hold.id).map(toUpdate)).pipe(
            Stream.concat(
              Stream.fromEffect(hold.until).pipe(
                Stream.flatMap(() => Stream.fromIterable(unread.filter((item) => item.id >= hold.id).map(toUpdate))),
              ),
            ),
          );
    return served.pipe(Stream.concat(configuration.openEnded === true ? Stream.never : Stream.empty));
  },
  // An in-memory timeline has no node to cross-check against. Unless a test supplies verdicts of its own, it says so
  // once, as the simulator does, because a wallet whose liveness stays `Unknown` never reports itself synchronized.
  livenessUpdates: () => (configuration.liveness ?? Stream.make(noLivenessCheck)).pipe(Stream.map(toLivenessUpdate)),
});

/** A liveness verdict as the sync stream carries it, identical in shape for every ledger version. */
const livenessUpdate = (verdict: IndexerLiveness.IndexerLiveness): IndexerLivenessUpdate => ({
  type: 'IndexerLiveness',
  verdict,
});

/**
 * The V2 variant's builder: the shipped one, reading the timeline instead of an indexer.
 *
 * @remarks
 *   Left without a migration so that a single-variant wallet can be built from it too; the forking wallet below adds the
 *   migration it watches the hand-over through.
 */
const timelineV2Builder = (history: V2History = noOpV2History) =>
  new V2Builder()
    .withSync(
      (configuration: SourceConfiguration) =>
        timelineSyncService<V2Update>(configuration, (item) => item.update as V2Update, livenessUpdate),
      (_configuration: SourceConfiguration, getContext: () => { transactionHistoryService: V2History }) =>
        V2Sync.makeDefaultSyncCapability({ indexerClientConnection: { indexerHttpUrl: 'http://unused' } }, () =>
          getContext(),
        ),
    )
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withSigningDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => history)
    .withKeysDefaults()
    .withCoinSelectionDefaults();

/** The V3 variant's builder: the shipped one, reading the timeline instead of an indexer. */
const timelineV3Builder = (history: V3History = noOpV3History) =>
  new V3Builder()
    .withSync(
      (configuration: SourceConfiguration) =>
        timelineSyncService<V3Update>(configuration, (item) => item.update as V3Update, livenessUpdate),
      (_configuration: SourceConfiguration, getContext: () => { transactionHistoryService: V3History }) =>
        V3Sync.makeDefaultSyncCapability({ indexerClientConnection: { indexerHttpUrl: 'http://unused' } }, () =>
          getContext(),
        ),
    )
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withSigningDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => history)
    .withKeysDefaults()
    .withCoinSelectionDefaults();

// =============================================================================
// The wallet
// =============================================================================

/** Everything needed to point the shipped forking unshielded wallet at a timeline that forks. */
export type ForkWalletConfig = {
  /** The single timeline both variants read, each decoding it as its own ledger version's update. */
  readonly timeline: readonly TimelineItem[];
  /**
   * The version at which the V2 variant is registered.
   *
   * The single source of truth for the boundary: the V1 variant's activation range ends here, and so does the point at
   * which its sync stops applying. Deliberately not a production constant — the real fork version is not final.
   */
  readonly forkVersion: ProtocolVersion.ProtocolVersion;
  /**
   * The version at which the V3 variant is registered. Absent means the native one, which no timeline here reaches
   * unless it says so.
   */
  readonly v10ForkVersion?: ProtocolVersion.ProtocolVersion;
  /** The identity the wallet is started with, in the shape an application holds it: ledger-v9's. */
  readonly publicKey: PublicKey;
  readonly networkId?: NetworkId.NetworkId;
  /**
   * How the wallet asks the chain which protocol version it is on before choosing a variant to start at.
   *
   * Absent means it does not ask, which is the behaviour of every wallet built without one: it starts at the head
   * variant and learns the version from the first message it sees.
   */
  readonly chainVersionProbe?: ChainVersionProbe;
  /**
   * The verdicts the liveness feed reports. Absent means the single `Skipped` an in-memory timeline gives.
   *
   * @remarks
   *   Only for a wallet that stays on one variant. The feed is not seeded from the verdict a migration carries, and both
   *   variants read the one stream, so a test that crosses `forkVersion` cannot observe what the hand-over does to a
   *   verdict through it. That carry is pinned link by link instead: the migration keeps the verdict
   *   (`migration.test.ts`), the running variant hands the state it holds to the sync service when sync starts
   *   (`runningV1Variant.test.ts`, `runningV2Variant.test.ts`), and the sync service seeds its feed from that state
   *   (`Sync.liveness.test.ts`).
   */
  readonly liveness?: Stream.Stream<IndexerLiveness.IndexerLiveness>;
  /** Whether the source stays open after the timeline, as a live subscription does. Absent means it ends. */
  readonly openEnded?: boolean;
  /** Holds back every message from `id` on until `until` completes, whichever variant asks for it. */
  readonly holdFrom?: TimelineHold;
  /**
   * Run each time a V1 sync stream ends, however it ends. Closing the V1 variant at a hand-over stops its sync before
   * it waits on anything else it runs, so this marks the moment a hand-over has begun.
   */
  readonly onV1SyncEnd?: Effect.Effect<void>;
  /** The V1 variant's transaction history service. Absent means one that records nothing. */
  readonly v1History?: V1History;
  /** The V2 variant's transaction history service. Absent means one that records nothing. */
  readonly v2History?: V2History;
};

/** A state emission, whichever variant produced it. */
export type ForkedState = ProtocolState.ProtocolState<AnyCoreWallet>;

/** The sync update each variant of the harness's wallet reads its timeline as. */
export type TimelineUpdates = Readonly<{ v1: V1Update; v2: V2Update; v3: V3Update }>;

/** A running forking unshielded wallet, plus the channels a fork proof needs to observe it. */
export type ForkWallet = {
  /** The wallet itself, exactly as an application would hold it. */
  readonly unshielded: ForkingUnshieldedWallet<TimelineUpdates>;
  /**
   * The class the wallet was started from, so a snapshot can be restored through the same registration that wrote it.
   *
   * @remarks
   *   Restoring is a class-level entry point, not an instance one — it is how an application gets a wallet in the first
   *   place — so a proof about restoring needs the class and not merely the running wallet.
   */
  readonly walletClass: ForkingUnshieldedWalletClass<TimelineUpdates>;
  /** Starts background synchronization through the wallet's own API. */
  readonly start: Effect.Effect<void>;
  /** Resolves when the hand-over to the V2 variant happens, with both ends of it. */
  readonly awaitMigration: Effect.Effect<CapturedMigration>;
  /** Resolves when the hand-over to the V3 variant happens, with both ends of it. */
  readonly awaitV3Migration: Effect.Effect<CapturedMigration>;
  /** Both ends of the hand-over to the V3 variant, or `None` if none has happened yet. */
  readonly v3Migration: Effect.Effect<Option.Option<CapturedMigration>>;
  /** Both ends of the migration, or `None` if none has happened yet. */
  readonly migration: Effect.Effect<Option.Option<CapturedMigration>>;
  /** The tag of the variant currently running. */
  readonly activeTag: Effect.Effect<string | symbol>;
  /** The wallet's current state, whichever variant produced it. */
  readonly currentState: Effect.Effect<ForkedState, WalletRuntimeError>;
  /**
   * Resolves once the wallet's state satisfies `predicate`, failing the test's timeout if it never does.
   *
   * Use monotone predicates only: the runtime's state stream keeps just the latest value, so a state that satisfies a
   * transient predicate can legitimately be skipped.
   */
  readonly awaitState: (predicate: (state: ForkedState) => boolean) => Effect.Effect<ForkedState, WalletRuntimeError>;
  /** Tears the wallet down. */
  readonly stop: Effect.Effect<void>;
};

/**
 * Builds and starts the shipped forking unshielded wallet over an in-memory timeline that forks.
 *
 * @remarks
 *   Effectful because starting one is: a wallet that spans a boundary may ask the chain which version it is on before it
 *   can choose a variant, and that question is answered over the network. A harness that hid it behind a synchronous
 *   call would be hiding the very thing these proofs are about.
 * @param config The timeline, the boundary version, the identity to start with, and how the chain is asked its version.
 * @returns The running wallet and its observation channels.
 */
export const makeForkWallet = (config: ForkWalletConfig): Effect.Effect<ForkWallet> => {
  const networkId = config.networkId ?? NetworkId.NetworkId.Undeployed;
  const captured = Deferred.unsafeMake<CapturedMigration>(FiberId.none);
  const capturedV3 = Deferred.unsafeMake<CapturedMigration>(FiberId.none);
  const variantConfiguration: SourceConfiguration = {
    networkId,
    timeline: config.timeline,
    ...(config.liveness !== undefined ? { liveness: config.liveness } : {}),
    ...(config.openEnded !== undefined ? { openEnded: config.openEnded } : {}),
    ...(config.holdFrom !== undefined ? { holdFrom: config.holdFrom } : {}),
  };

  const v1Builder = new V1Builder()
    .withSync(
      (configuration: SourceConfiguration) => {
        const source = timelineSyncService<V1Update>(configuration, (item) => item.update as V1Update, livenessUpdate);
        return {
          ...source,
          updates: (state: V1CoreWallet) =>
            source.updates(state).pipe(Stream.ensuring(config.onV1SyncEnd ?? Effect.void)),
        };
      },
      // The REAL capability, boundary rule and all — only the service that would open a WebSocket is substituted.
      (_configuration: SourceConfiguration, getContext: () => { transactionHistoryService: V1History }) =>
        V1Sync.makeDefaultSyncCapability({ indexerClientConnection: { indexerHttpUrl: 'http://unused' } }, () =>
          getContext(),
        ),
    )
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withSigningDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => config.v1History ?? noOpV1History)
    .withKeysDefaults()
    .withCoinSelectionDefaults()
    .withMigration((configuration: SourceConfiguration) =>
      V1Migration.makeEmptyWalletMigration({ networkId: configuration.networkId }),
    );

  const v2Builder = timelineV2Builder(config.v2History).withMigration(() =>
    capturingCrossLedgerMigration(V2Migration.makeCrossLedgerMigration(), captured),
  );
  const v3Builder = timelineV3Builder().withMigration(() =>
    capturingCrossLedgerMigration(V3Migration.makeCrossLedgerMigration(), capturedV3),
  );

  const WalletClass = CustomForkingUnshieldedWallet(
    {
      networkId,
      forks: { v9: config.forkVersion, v10: config.v10ForkVersion ?? ProtocolVersion.V10NativeForkVersion },
      ...(config.chainVersionProbe !== undefined ? { chainVersionProbe: config.chainVersionProbe } : {}),
    },
    {
      v1: { builder: v1Builder, configuration: variantConfiguration },
      v2: { builder: v2Builder, configuration: variantConfiguration },
      v3: { builder: v3Builder, configuration: variantConfiguration },
    },
  );

  return Effect.promise(() => WalletClass.startWithPublicKey(config.publicKey)).pipe(
    Effect.map((wallet) => {
      const runtime = wallet.runtime;

      return {
        unshielded: wallet,

        walletClass: WalletClass,

        start: Effect.promise(() => wallet.start()),

        awaitMigration: Deferred.await(captured),

        awaitV3Migration: Deferred.await(capturedV3),

        v3Migration: Deferred.poll(capturedV3).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.succeedNone, onSome: Effect.asSome })),
        ),

        migration: Deferred.poll(captured).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.succeedNone, onSome: Effect.asSome })),
        ),

        activeTag: pipe(
          runtime.currentVariant,
          Effect.map((current) => current.runningVariant.__polyTag__),
        ),

        currentState: pipe(runtime.stateChanges, Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow)),

        awaitState: (predicate: (state: ForkedState) => boolean) =>
          pipe(
            runtime.stateChanges,
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          ),

        stop: Effect.promise(() => wallet.stop()),
      };
    }),
  );
};

/** Everything needed to point the shipped single-variant unshielded wallet at a timeline. */
export type SingleVariantWalletConfig = {
  /** The timeline the one variant reads, whatever versions it is reported at. */
  readonly timeline: readonly TimelineItem[];
  /** The identity the wallet is started with. */
  readonly publicKey: PublicKey;
  readonly networkId?: NetworkId.NetworkId;
  /** The verdicts the liveness feed reports. Absent means the single `Skipped` an in-memory timeline gives. */
  readonly liveness?: Stream.Stream<IndexerLiveness.IndexerLiveness>;
  /** Whether the source stays open after the timeline, as a live subscription does. Absent means it ends. */
  readonly openEnded?: boolean;
};

/**
 * Builds the shipped single-variant unshielded wallet over an in-memory timeline: the V2 variant alone, answering for
 * the whole protocol timeline.
 *
 * @param config The timeline and the identity to start with.
 * @returns The wallet, started with that identity and not yet synchronizing — `start` is the caller's.
 */
export const makeSingleVariantWallet = (config: SingleVariantWalletConfig): CustomizedUnshieldedWallet<V2Update> =>
  CustomUnshieldedWallet(
    {
      networkId: config.networkId ?? NetworkId.NetworkId.Undeployed,
      timeline: config.timeline,
      ...(config.liveness !== undefined ? { liveness: config.liveness } : {}),
      ...(config.openEnded !== undefined ? { openEnded: config.openEnded } : {}),
    },
    timelineV2Builder(),
  ).startWithPublicKey(config.publicKey);
