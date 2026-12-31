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
 * The shipped forking dust wallet, driven over an in-memory timeline, with the channels a fork proof needs to watch it.
 *
 * @remarks
 *   Everything here is observation and simulated infrastructure. The wallet itself is the one the package ships —
 *   {@link CustomForkingDustWallet}, the same composition `DustWallet(configuration)` uses — with each variant's sync
 *   _service_ replaced by a numbered, version-tagged event log instead of a WebSocket to an indexer, and the ledger-v9
 *   variant's migration wrapped so both ends of the hand-over can be recorded as plain data. The capability that folds
 *   an update into the wallet, boundary rule and all, is the real one.
 *
 *   Both sides sync through the **events** path, because that is the path the fork design is written against: its cursor
 *   is an indexer event id, which is the thing the migration parks and the replay counts on from. (The projections path
 *   cannot do any of this and says so in `v2/Sync.ts`: a projections update is a folded snapshot with no protocol
 *   version anywhere in it, so there is nothing to split at a boundary.)
 *
 *   So neither side watches a chain: each is served a numbered, version-tagged event log, which is what an indexer serves
 *   and the only thing that exists after a fork anyway. The events in it are real, produced by a real ledger-v8 dust
 *   chain in `v1/test/dustEvents.ts` — recorded rather than streamed, because a wallet crossing a boundary has to be
 *   handed the same history twice.
 *
 *   The ledger-v9 source does not exist when the wallet is built — the replay only happens once the fork has — so it
 *   reaches its variant as an effect awaited at the first sync, carried in that variant's own configuration.
 */

import {
  type DustParameters as V8Parameters,
  DustSecretKey as V8SecretKey,
  LedgerParameters as V8LedgerParameters,
} from '@midnightntwrk/ledger-v8';
import {
  type DustParameters as V9Parameters,
  DustSecretKey as V9SecretKey,
  LedgerParameters as V9LedgerParameters,
} from '@midnightntwrk/ledger-v9';
import { DustSecretKey as V10SecretKey, LedgerParameters as V10LedgerParameters } from '@midnightntwrk/ledger-v10';
import { type NetworkId, type ProtocolState, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { type WalletRuntimeError } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { Deferred, Effect, FiberId, Option, Stream, pipe } from 'effect';
import {
  CustomForkingDustWallet,
  type DustTimelineStartProbe,
  type ForkingDustConfiguration,
  type ForkingDustWallet,
  type ForkingDustWalletClass,
} from '../DustWallet.js';
import { CustomDustWallet, type CustomizedDustWallet } from '../SingleVariantDustWallet.js';
import { type CoreWallet as V1CoreWallet } from '../v1/CoreWallet.js';
import * as V1Sync from '../v1/Sync.js';
import { type TransactionHistoryService as V1TransactionHistoryService } from '../v1/TransactionHistory.js';
import { V1Builder } from '../v1/V1Builder.js';
import { type CoreWallet as V2CoreWallet } from '../v2/CoreWallet.js';
import * as V2Migration from '../v2/Migration.js';
import * as V2Sync from '../v2/Sync.js';
import { type BlockData as V9BlockData, WalletSyncUpdate as V2Update } from '../v2/SyncSchema.js';
import { type TransactionHistoryService as V2TransactionHistoryService } from '../v2/TransactionHistory.js';
import { V2Builder } from '../v2/V2Builder.js';
import { type CoreWallet as V3CoreWallet } from '../v3/CoreWallet.js';
import * as V3Migration from '../v3/Migration.js';
import * as V3Sync from '../v3/Sync.js';
import { type BlockData as V10BlockData, WalletSyncUpdate as V3Update } from '../v3/SyncSchema.js';
import { type TransactionHistoryService as V3TransactionHistoryService } from '../v3/TransactionHistory.js';
import { V3Builder } from '../v3/V3Builder.js';
import { type ChainFraming, asWireItems, framingAcross, ledgerV9Throughout, type TimelineEvent } from './forkReplay.js';

// =============================================================================
// Observation channels
// =============================================================================

/**
 * Both ends of a migration, as plain data, taken at the moment it happened.
 *
 * @remarks
 *   Recorded as plain data rather than by keeping the wallets themselves: the ledger-v8 state is built on the other
 *   ledger's WASM objects, whose lifetime ends with the variant scope the migration closes.
 *
 *   The `from` side is what the projection was allowed to see; the `to` side is what it produced. Under the replay design
 *   the interesting claim is on the `to` side — that a wallet crossing a fork starts with no dust at all and re-earns
 *   it by syncing, keeping only its identity and the cursor it inherited. `appliedIndex` is captured on both sides
 *   because comparing them is the only place the parked cursor is directly observable: once sync runs, a wallet that
 *   had rewound instead would read the same replay anyway and converge on the same state.
 */
export type CapturedMigration = Readonly<{
  from: Readonly<{
    dustPublicKey: bigint;
    networkId: string;
    protocolVersion: bigint;
    appliedIndex: bigint;
    /** The transactions the wallet owed its history, by hash, oldest first. */
    owedHashes: readonly string[];
  }>;
  to: Readonly<{
    dustPublicKey: bigint;
    networkId: string;
    protocolVersion: bigint;
    appliedIndex: bigint;
    /** The transactions the wallet owes its history, by hash, oldest first. */
    owedHashes: readonly string[];
    dustCount: number;
    pendingDustCount: number;
    commitmentTreeRoot: bigint | undefined;
    generationTreeRoot: bigint | undefined;
    /**
     * The night-to-dust ratio the produced state is parameterised by.
     *
     * @remarks
     *   Captured because it is the one thing dust's migration has to supply that shielded's does not: `DustLocalState`
     *   carries the generation and decay rates it values dust against, and they belong to whichever ledger module
     *   produced them, so the ledger-v9 parameters are handed in rather than carried across.
     */
    nightDustRatio: bigint;
  }>;
}>;

const owedHashesOf = <TEntry extends { readonly hash: string }>(
  backlog: HistoryBacklog.HistoryBacklog<TEntry> | undefined,
): readonly string[] => HistoryBacklog.entries(backlog ?? HistoryBacklog.empty<TEntry>()).map((owed) => owed.hash);

const captureInput = (previousState: V2Migration.PreviousLedgerWallet): CapturedMigration['from'] => ({
  dustPublicKey: previousState.publicKey.publicKey,
  networkId: previousState.networkId,
  protocolVersion: previousState.protocolVersion,
  appliedIndex: previousState.progress.appliedIndex,
  owedHashes: owedHashesOf(previousState.historyBacklog),
});

const captureOutput = (migrated: V2CoreWallet): CapturedMigration['to'] => ({
  dustPublicKey: migrated.publicKey.publicKey,
  networkId: migrated.networkId,
  protocolVersion: migrated.protocolVersion,
  appliedIndex: migrated.progress.appliedIndex,
  owedHashes: owedHashesOf(migrated.historyBacklog),
  dustCount: migrated.state.utxos.length,
  pendingDustCount: migrated.pendingDust.length,
  commitmentTreeRoot: migrated.state.commitmentTreeRoot(),
  generationTreeRoot: migrated.state.generatingTreeRoot(),
  nightDustRatio: migrated.state.params.nightDustRatio,
});

/** The real cross-ledger migration, with both ends recorded on the way through. */
const capturingCrossLedgerMigration = (
  dustParameters: V9Parameters,
  captured: Deferred.Deferred<CapturedMigration>,
): V2Migration.StateMigration<V2Migration.PreviousLedgerWallet> => {
  const inner = V2Migration.makeCrossLedgerMigration({ dustParameters });
  return {
    migrate: (previousState) =>
      pipe(
        inner.migrate(previousState),
        Effect.tap((migrated) =>
          Deferred.succeed(captured, { from: captureInput(previousState), to: captureOutput(migrated) }),
        ),
      ),
  };
};

// =============================================================================
// Stand-ins for services the proof does not exercise
// =============================================================================

const transactionDetails = (hash: string) => ({
  hash,
  block: { hash: '', height: 0, timestamp: 0 },
  status: 'SUCCESS' as const,
  identifiers: [] as readonly string[],
  fees: null,
});

/**
 * Transaction history reduced to nothing.
 *
 * @remarks
 *   The real services need indexer configuration or a storage instance, neither of which says anything about crossing a
 *   fork. Written out once per variant because the two `TransactionHistoryService` types name their own ledger's
 *   `DustStateChanges`.
 */
const noOpV1History: V1TransactionHistoryService = {
  put: () => Effect.void,
  getTransactionDetails: (hash: string) => Effect.succeed(transactionDetails(hash)),
};

export const noOpV3History: V3TransactionHistoryService = {
  put: () => Effect.void,
  getTransactionDetails: (hash: string) => Effect.succeed(transactionDetails(hash)),
};

const noOpV2History: V2TransactionHistoryService = {
  put: () => Effect.void,
  getTransactionDetails: (hash: string) => Effect.succeed(transactionDetails(hash)),
};

/**
 * Block data nothing in the proof reads.
 *
 * @remarks
 *   `blockData` serves fee estimation and transaction balancing, neither of which a fork proof exercises — but it is part
 *   of `SyncService`, so both stand-ins have to answer it. A fixed, well-formed reading is returned rather than a
 *   failure: a defect here would surface as a sync error and read like a fork that went wrong.
 */
const v8BlockData = (timestamp: Date): V1Sync.BlockData => ({
  hash: '',
  height: 0,
  protocolVersion: 0,
  ledgerParameters: V8LedgerParameters.initialParameters(),
  timestamp,
});

const v9BlockData = (timestamp: Date): V9BlockData => ({
  hash: '',
  height: 0,
  protocolVersion: 0,
  ledgerParameters: V9LedgerParameters.initialParameters(),
  timestamp,
  zswapEndIndex: 0,
  dustCommitmentEndIndex: 0,
  dustGenerationEndIndex: 0,
  dustCommitmentMerkleTreeRoot: '',
  dustGenerationMerkleTreeRoot: '',
});

/**
 * How far back a subscription opens, given where the wallet stopped applying.
 *
 * @remarks
 *   The rule the real indexer service uses, restated over an in-memory timeline: the cursor is inclusive and must stay at
 *   or below `appliedIndex`, so a wallet already at the tip is still delivered something and its apply loop still runs.
 *   Modelled rather than skipped because it is what makes the migrated wallet's parked cursor _do_ anything: the replay
 *   is filtered against it, exactly as the indexer would filter its stream.
 */
const resumeFrom = (appliedIndex: bigint): number => Number(appliedIndex) - 1;

/** What the V1 variant is configured with, on top of what its builder already asks for. */
type V1SourceConfiguration = Readonly<{
  /** The ledger-v8 wire, one batch per emission. */
  batches: Stream.Stream<readonly TimelineEvent[]>;
  /** Which ledger framed each event on the wire. */
  framing: ChainFraming;
  /** The instant every batch is valued at, which has to be at or after the last event's block time. */
  syncTime: Date;
}>;

/** What the V2 and V3 variants are configured with: a source that does not exist yet. */
type ReplaySourceConfiguration = Readonly<{
  /**
   * The replay — the indexer's re-emission of the timeline — which only exists once the fork has happened.
   *
   * The V3 variant reads it on: the v10 fork re-emits nothing, so the events from `forks.v10` continue the replay.
   */
  replayed: Effect.Effect<readonly TimelineEvent[], never>;
  /** Which ledger framed each event on the wire. */
  framing: ChainFraming;
  syncTime: Date;
}>;

/** The ledger-v8 sync service: batches of a timeline the test controls, filtered by the wallet's cursor. */
const v1SyncService = (
  configuration: V1SourceConfiguration,
): V1Sync.SyncService<V1CoreWallet, V8SecretKey, V1Sync.WalletSyncUpdate> => ({
  backgroundRepeat: V1Sync.BackgroundRepeat.Once(),
  updates: (state, secretKey) => {
    const from = resumeFrom(state.progress.appliedIndex);
    return pipe(
      configuration.batches,
      Stream.map((batch) => batch.filter((event) => event.id > from)),
      Stream.filter((batch) => batch.length > 0),
      Stream.map((batch) =>
        V1Sync.WalletSyncUpdate.create(asWireItems(batch, configuration.framing), secretKey, configuration.syncTime),
      ),
    );
  },
  blockData: () => Effect.succeed(v8BlockData(configuration.syncTime)),
});

/**
 * The ledger-v9 sync service: the indexer's replay, deferred until it exists.
 *
 * @remarks
 *   A replay that never arrives is a broken harness rather than a wallet error — there is no `WalletError` that means
 *   "the simulated replay did not happen" — so failures are raised as defects instead of being folded into the sync
 *   error channel.
 */
const v2SyncService = (
  configuration: ReplaySourceConfiguration,
): V2Sync.SyncService<V2CoreWallet, V9SecretKey, V2Update> => ({
  backgroundRepeat: V2Sync.BackgroundRepeat.Once(),
  updates: (state, secretKey) =>
    pipe(
      replayFrom(configuration, state.progress.appliedIndex),
      Effect.map((items) => V2Update.create(items, secretKey, configuration.syncTime)),
      Stream.fromEffect,
    ),
  blockData: () => Effect.succeed(v9BlockData(configuration.syncTime)),
});

/** The replay from the wallet's cursor on, framed for whichever variant reads it. */
const replayFrom = (configuration: ReplaySourceConfiguration, appliedIndex: bigint) => {
  const from = resumeFrom(appliedIndex);
  return pipe(
    configuration.replayed,
    Effect.orDie,
    Effect.map((replay) =>
      asWireItems(
        replay.filter((event) => event.id > from),
        configuration.framing,
      ),
    ),
  );
};

/**
 * The V2 variant's builder: the shipped one, reading the replay instead of an indexer.
 *
 * @remarks
 *   Left without a migration so that a single-variant wallet can be built from it too; the forking wallet below adds the
 *   migration it watches the hand-over through.
 */
const timelineV2Builder = (history: V2TransactionHistoryService = noOpV2History) =>
  new V2Builder()
    .withDefaultTransactionType()
    .withSync(v2SyncService, () => V2Sync.makeDefaultSyncCapability())
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => history)
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults();

/** A ledger-v10 reading for `blockData`, for the same reason as the other two. */
export const v10BlockData = (timestamp: Date): V10BlockData => ({
  hash: '',
  height: 0,
  protocolVersion: 0,
  ledgerParameters: V10LedgerParameters.initialParameters(),
  timestamp,
  zswapEndIndex: 0,
  dustCommitmentEndIndex: 0,
  dustGenerationEndIndex: 0,
  dustCommitmentMerkleTreeRoot: '',
  dustGenerationMerkleTreeRoot: '',
});

/**
 * The ledger-v10 sync service: the replay read on past `forks.v10`, where the V2 variant handed over.
 *
 * @remarks
 *   On a timeline that never reaches `forks.v10` the variant is registered, as the shipped wallet registers it, and never
 *   runs.
 */
const v3SyncService = (
  configuration: ReplaySourceConfiguration,
): V3Sync.SyncService<V3CoreWallet, V10SecretKey, V3Update> => ({
  backgroundRepeat: V3Sync.BackgroundRepeat.Once(),
  updates: (state, secretKey) =>
    pipe(
      replayFrom(configuration, state.progress.appliedIndex),
      Effect.map((items) => V3Update.create(items, secretKey, configuration.syncTime)),
      Stream.fromEffect,
    ),
  blockData: () => Effect.succeed(v10BlockData(configuration.syncTime)),
});

/** Both ends of the hand-over to the V3 variant, as plain data. */
export type CapturedV3Migration = Readonly<{
  from: Readonly<{ appliedIndex: bigint; protocolVersion: bigint; dustCount: number }>;
  to: Readonly<{
    appliedIndex: bigint;
    protocolVersion: bigint;
    dustCount: number;
    commitmentTreeRoot: bigint | undefined;
    generationTreeRoot: bigint | undefined;
  }>;
}>;

/** The V3 variant's cross-ledger migration, with both ends recorded on the way through. */
export const capturingV3Migration = (
  captured: Deferred.Deferred<CapturedV3Migration>,
): V3Migration.StateMigration<V2CoreWallet> => {
  const inner = V3Migration.makeCrossLedgerMigration();
  return {
    migrate: (previousState) =>
      pipe(
        inner.migrate(previousState),
        Effect.tap((migrated) =>
          Deferred.succeed(captured, {
            from: {
              appliedIndex: previousState.progress.appliedIndex,
              protocolVersion: previousState.protocolVersion,
              dustCount: previousState.state.utxos.length,
            },
            to: {
              appliedIndex: migrated.progress.appliedIndex,
              protocolVersion: migrated.protocolVersion,
              dustCount: migrated.state.utxos.length,
              commitmentTreeRoot: migrated.state.commitmentTreeRoot(),
              generationTreeRoot: migrated.state.generatingTreeRoot(),
            },
          }),
        ),
      ),
  };
};

const timelineV3Builder = (captured: Deferred.Deferred<CapturedV3Migration>) =>
  new V3Builder()
    .withDefaultTransactionType()
    .withSync(v3SyncService, () => V3Sync.makeDefaultSyncCapability())
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => noOpV3History)
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults()
    .withMigration(() => capturingV3Migration(captured));

// =============================================================================
// The wallet
// =============================================================================

/** Everything needed to point the shipped forking dust wallet at a timeline that forks. */
export type ForkWalletConfig = Readonly<{
  /** The ledger-v8 wire, one batch per emission. */
  v8: Stream.Stream<readonly TimelineEvent[]>;
  /** The replay — the indexer's re-emission of the timeline — which only exists once the fork has happened. */
  replayed: Effect.Effect<readonly TimelineEvent[], never>;
  networkId: NetworkId.NetworkId;
  /**
   * The version at which the V2 variant is registered.
   *
   * The single source of truth for the boundary (D5): the V1 variant's activation range ends here, and so does the
   * point at which its sync stops applying. Deliberately not a production constant — the real fork version is not
   * final.
   */
  forkVersion: ProtocolVersion.ProtocolVersion;
  /**
   * The version at which the V3 variant is registered, the wallet's `forks.v10`.
   *
   * Absent means {@link ProtocolVersion.V10NativeForkVersion}, which no timeline about the v9 fork alone reaches.
   */
  v10ForkVersion?: ProtocolVersion.ProtocolVersion;
  /** The seed every variant derives its dust key from. */
  seed: Uint8Array;
  /**
   * Which class-level start the wallet is built through.
   *
   * Absent means the seed, which is what every proof here wants unless the escape hatch itself is the subject: a wallet
   * built from `startWithKeys` holds the same two dust keys a seed would have derived, and nothing else about it
   * differs.
   */
  startFrom?: 'seed' | 'keys';
  /**
   * The dust parameters each side values dust against.
   *
   * @remarks
   *   Two of them, because `DustLocalState` is parameterised and the parameters are a WASM object of whichever ledger
   *   module produced them. The shipped wallet rebuilds the ledger-v8 set from the ledger-v9 one it is handed; this
   *   harness states both so a proof can assert what the migration was given.
   *
   *   The variants' configuration only: neither the wallet layer's configuration nor the start names rates, so a fresh
   *   start values its empty state against the ledger's initial ones. `configuration.test.ts` covers configured rates
   *   reaching a start.
   */
  dustParameters: Readonly<{ v8: V8Parameters; v9: V9Parameters }>;
  /** The instant sync updates are valued at — at or after the last event's block time. */
  syncTime: Date;
  /**
   * How the wallet asks the chain which protocol version it is on before choosing a variant to start at.
   *
   * Absent means it does not ask, which is the behaviour of every wallet built without one: it starts at the head
   * variant and learns the version from the first event it sees.
   */
  chainVersionProbe?: ChainVersionProbe;
  /**
   * Where a fresh start is told the chain's dust event timeline reaches the boundary.
   *
   * Absent means it is not told, which is every wallet built without `skipLedgerV8DustHistory`.
   */
  dustTimelineStartProbe?: DustTimelineStartProbe;
  /** How long a fresh start waits for that answer. Absent means the wallet's own limits. */
  dustTimelineSearch?: ForkingDustConfiguration['dustTimelineSearch'];
  /** The V1 variant's transaction history. Absent means history reduced to nothing. */
  v1History?: V1TransactionHistoryService;
  /** The V2 variant's transaction history. Absent means history reduced to nothing. */
  v2History?: V2TransactionHistoryService;
}>;

/** A state emission, whichever variant produced it. */
export type ForkedState = ProtocolState.ProtocolState<V1CoreWallet | V2CoreWallet | V3CoreWallet>;

/** The sync update each variant of the harness's wallet reads its timeline as. */
export type TimelineUpdates = Readonly<{ v1: V1Sync.WalletSyncUpdate; v2: V2Update; v3: V3Update }>;

/** A running forking dust wallet, plus the channels a fork proof needs to observe it. */
export type ForkWallet = Readonly<{
  /** The wallet itself, exactly as an application would hold it. */
  dust: ForkingDustWallet<TimelineUpdates>;
  /**
   * The class the wallet was started from, so a snapshot can be restored through the same registration that wrote it.
   *
   * @remarks
   *   Restoring is a class-level entry point, not an instance one — it is how an application gets a wallet in the first
   *   place — so a proof about restoring needs the class and not merely the running wallet.
   */
  walletClass: ForkingDustWalletClass<TimelineUpdates>;
  /** A dust key of each ledger version, derived from the same seed. */
  keys: Readonly<{ v8: V8SecretKey; v9: V9SecretKey; v10: V10SecretKey }>;
  /** Starts background sync through the wallet's own API, which resolves the key material each variant can use. */
  start: Effect.Effect<void>;
  /** Resolves when the hand-over happens, with both ends of it. */
  awaitMigration: Effect.Effect<CapturedMigration>;
  /** Both ends of the migration, or `None` if none has happened yet. */
  migration: Effect.Effect<Option.Option<CapturedMigration>>;
  /** Resolves when the hand-over to the V3 variant happens, with both ends of it. */
  awaitV3Migration: Effect.Effect<CapturedV3Migration>;
  /** The tag of the variant currently running — `V1Tag` before a migration, `V2Tag` after one. */
  activeTag: Effect.Effect<string | symbol>;
  /** The wallet's current state, whichever variant produced it. */
  currentState: Effect.Effect<ForkedState, WalletRuntimeError>;
  /**
   * Resolves once the wallet's state satisfies `predicate`, failing the test's timeout if it never does.
   *
   * Use monotone predicates only: the runtime's state stream keeps just the latest value, so a state that satisfies a
   * transient predicate can legitimately be skipped.
   */
  awaitState: (predicate: (state: ForkedState) => boolean) => Effect.Effect<ForkedState, WalletRuntimeError>;
  /** Tears the wallet down. */
  stop: Effect.Effect<void>;
}>;

/**
 * Builds and starts the shipped forking dust wallet over an in-memory timeline that forks.
 *
 * @remarks
 *   Effectful because starting one is: a wallet that spans a boundary may ask the chain which version it is on before it
 *   can choose a variant, and that question is answered over the network. A harness that hid it behind a synchronous
 *   call would be hiding the very thing these proofs are about.
 * @param config - The two sources, the boundary version, the network, the seed, the parameters each side values dust
 *   against, and how the chain is asked its version.
 * @returns The running wallet and its observation channels.
 */
export const makeForkWallet = (config: ForkWalletConfig): Effect.Effect<ForkWallet> => {
  const {
    v8,
    replayed,
    networkId,
    forkVersion,
    v10ForkVersion = ProtocolVersion.V10NativeForkVersion,
    seed,
    startFrom,
    dustParameters,
    syncTime,
    chainVersionProbe,
    dustTimelineStartProbe,
    dustTimelineSearch,
    v1History,
    v2History,
  } = config;

  const v8Key = V8SecretKey.fromSeed(seed);
  const v9Key = V9SecretKey.fromSeed(seed);
  const v10Key = V10SecretKey.fromSeed(seed);
  const keys = { v8: v8Key, v9: v9Key, v10: v10Key };

  const captured = Deferred.unsafeMake<CapturedMigration>(FiberId.none);
  const capturedV3 = Deferred.unsafeMake<CapturedV3Migration>(FiberId.none);

  const v1Builder = new V1Builder()
    .withDefaultTransactionType()
    .withSync(v1SyncService, () => V1Sync.makeDefaultSyncCapability())
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => v1History ?? noOpV1History)
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults();

  const v2Builder = timelineV2Builder(v2History).withMigration(() =>
    capturingCrossLedgerMigration(dustParameters.v9, captured),
  );

  const forks = { v9: forkVersion, v10: v10ForkVersion };
  // The timeline is one chain's, so every subscription is handed it as that chain framed it.
  const framing = framingAcross(forks);

  const WalletClass = CustomForkingDustWallet(
    {
      networkId,
      forks,
      ...(chainVersionProbe !== undefined ? { chainVersionProbe } : {}),
      ...(dustTimelineStartProbe !== undefined ? { dustTimelineStartProbe } : {}),
      ...(dustTimelineSearch !== undefined ? { dustTimelineSearch } : {}),
    },
    {
      v1: {
        builder: v1Builder,
        configuration: {
          networkId,
          costParameters: { feeBlocksMargin: 5 },
          dustParameters: dustParameters.v8,
          batches: v8,
          framing,
          syncTime,
        },
      },
      v2: {
        builder: v2Builder,
        configuration: {
          networkId,
          costParameters: { feeBlocksMargin: 5 },
          dustParameters: dustParameters.v9,
          replayed,
          framing,
          syncTime,
        },
      },
      v3: {
        builder: timelineV3Builder(capturedV3),
        configuration: { networkId, costParameters: { feeBlocksMargin: 5 }, replayed, framing, syncTime },
      },
    },
  );

  return Effect.promise(() =>
    startFrom === 'keys' ? WalletClass.startWithKeys(keys) : WalletClass.startWithSeed(seed),
  ).pipe(
    Effect.map((wallet) => {
      const runtime = wallet.runtime;

      const currentState = pipe(runtime.stateChanges, Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow));

      return {
        dust: wallet,

        walletClass: WalletClass,

        keys,

        // One ledger version's key per epoch: the variant running now takes its own, and the others are kept for the
        // hand-overs — the seam a wallet crossing a fork rests on.
        start: Effect.promise(() => wallet.start(keys)),

        awaitMigration: Deferred.await(captured),

        awaitV3Migration: Deferred.await(capturedV3),

        migration: Deferred.poll(captured).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.succeedNone, onSome: Effect.asSome })),
        ),

        activeTag: pipe(
          runtime.currentVariant,
          Effect.map((current) => current.runningVariant.__polyTag__),
        ),

        currentState,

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

/** Everything needed to point the shipped single-variant dust wallet at a replay. */
export type SingleVariantWalletConfig = Readonly<{
  /** What the one variant reads: the same shape the V2 variant of a forking wallet reads its replay in. */
  replayed: Effect.Effect<readonly TimelineEvent[], never>;
  networkId: NetworkId.NetworkId;
  seed: Uint8Array;
  dustParameters: V9Parameters;
  /** The instant everything delivered is valued at. */
  syncTime: Date;
}>;

/**
 * Builds the shipped single-variant dust wallet over an in-memory replay: the V2 variant alone, answering for the whole
 * protocol timeline.
 *
 * @param config The replay, the seed to start from, and what the wallet is valued against.
 * @returns The wallet, started from the seed and not yet synchronizing — `start` is the caller's.
 */
export const makeSingleVariantWallet = (config: SingleVariantWalletConfig): CustomizedDustWallet =>
  CustomDustWallet(
    {
      networkId: config.networkId,
      costParameters: { feeBlocksMargin: 5 },
      dustParameters: config.dustParameters,
      replayed: config.replayed,
      framing: ledgerV9Throughout,
      syncTime: config.syncTime,
    },
    timelineV2Builder(),
  ).startWithSeed(config.seed, config.dustParameters);
