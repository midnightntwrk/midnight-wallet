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
//
// The hard-fork crossings, as a test. One facade wallet syncs a chain whose genesis carries the
// ledger-v8 (ledger 8) runtime, and both forks the live networks cross are enacted through governance
// while it watches: the wallet has to cross to its V2 variants at the v9 fork and on to its V3
// variants at the v10 fork, with the same money it had before each.
//
// It is the automated form of the scenario first run by hand: the wallet half, plus the chain-level
// checks that run's `hardfork.sh verify` step made. It is its own vitest project (`fork`) rather than
// an `*.undeployed.test.ts`, because it needs a different stack and must never be retried: a retry
// would re-run against an already-forked chain and fail for an unrelated reason.
import * as rx from 'rxjs';
import { Buffer } from 'node:buffer';
import { inspect, isDeepStrictEqual } from 'node:util';
import { Cause, Either, Option, Runtime } from 'effect';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
// All three ledgers, because this file authors on each side of both boundaries: the spend before the v9 fork is
// ledger-v8's transaction, everything from `re-registers its NIGHT` up to the v10 fork is ledger-v9's, and everything
// after it is ledger-v10's.
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { type AnyTx, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type WalletSeeds as WalletSeedsType, WalletSeeds } from '@midnightntwrk/wallet-sdk-hd';
import { ShieldedWallet } from '@midnightntwrk/wallet-sdk-shielded';
import {
  createKeystore,
  PublicKey,
  type UnshieldedKeystore,
  UnshieldedWallet,
} from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import {
  CustomForkingDustWallet,
  type DefaultDustConfiguration,
  type DustKeysByEpoch,
  dustVariantConfigurations,
  DustWallet,
  type DustWalletAPI,
} from '@midnightntwrk/wallet-sdk-dust-wallet';
import { V1Builder } from '@midnightntwrk/wallet-sdk-dust-wallet/v1';
import { SyncService as V2SyncService, V2Builder } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import {
  Migration as V3Migration,
  SyncService as V3SyncService,
  V3Builder,
} from '@midnightntwrk/wallet-sdk-dust-wallet/v3';
import {
  type DefaultConfiguration,
  type FacadeState,
  isAwaiting,
  type WalletEntry,
  WalletFacade,
} from '@midnightntwrk/wallet-sdk-facade';
import { BlockHash } from '@midnightntwrk/wallet-sdk-indexer-client';
import { QueryRunner } from '@midnightntwrk/wallet-sdk-indexer-client/effect';
import { type ForkFixture, useForkFixture } from './fork-fixture.js';
import * as utils from './utils.js';
import { carried } from './helpers/transactions.js';
import {
  type EncodedDustTreeRoots,
  encodedDustTreeRoots,
  rootsEqual,
  sameDustCoins,
  dustLocalStateOf,
} from './helpers/dustComparison.js';
import { logger } from './logger.js';
import { failingAfter, firstStateWhere, within } from './helpers/stateWaiters.js';

/** The dev preset's funded account. */
const FUNDED_SEED = '0000000000000000000000000000000000000000000000000000000000000001';

/** An account with nothing on it, which is what makes the ledger-v9 spends' arrival assertions exact. */
const RECEIVER_SEED = 'b7d32a5094ec502af45aa913b196530e155f17ef05bbf5d75e743c17c3824a82';

/** A second empty account, for the spend made before the boundary: the ledger-v9 receiver must still start at zero. */
const V8_RECEIVER_SEED = '4c1d1e0e9a2a4a3f8b5c6d7e8f90112233445566778899aabbccddeeff001122';

/** A third empty account, for the spends after the v10 fork, so their arrival assertions are exact too. */
const V10_RECEIVER_SEED = '8e3c5f0f850a0b8543e3d188beac74e652a0ef48839515f1e025bb345672b8b0';

/**
 * Native NIGHT. Written out rather than read from a ledger binding on purpose: the wallet holds this balance on both
 * sides of the boundary, so the assertion must not be phrased in either ledger's terms.
 */
const NIGHT = '0000000000000000000000000000000000000000000000000000000000000000';

/** The spec version the `1.0.1` runtime reports, and therefore what genesis must be carrying. */
const V8_SPEC_VERSION = 1_000_000;

/** How long the wallet is given to notice the fork, migrate all three sub-wallets, and re-sync. */
const CROSSING_TIMEOUT_MS = 8 * 60 * 1000;

/** How long the re-registration is given to settle and the first ledger-v9 dust to appear. */
const DUST_TIMEOUT_MS = 4 * 60 * 1000;

/** How long to leave between attempts at a transaction the wallet could not yet pay for. */
const DUST_POLL_MS = 5 * 1000;

/** How long a ledger-v9 spend is given to be proven, included, and observed by both sides. */
const SPEND_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * What each ledger-v9 spend moves. Deliberately tiny: the question these tests ask is whether money that crossed the
 * boundary can be spent at all, not how much of it.
 */
const TRANSFER_AMOUNT = 1_000n;

/** How long a transaction these tests build stays valid. */
const TTL_MS = 60 * 60 * 1000;

/**
 * How long the chain is left to produce ledger-v9 blocks with the wallet idle. Long enough for a stall in following the
 * chain to show — a couple of dozen blocks — and short enough not to dominate a lane that already runs for the better
 * part of an hour.
 */
const QUIET_PERIOD_MS = 2 * 60 * 1000;

/** How long a wallet that is already following the chain is given to report itself synced again. */
const RESYNC_TIMEOUT_MS = 60 * 1000;

/** A state reading together with the phase sequence observed up to it. */
type Tracked = Readonly<{ state: FacadeState | undefined; phases: readonly string[] }>;

const asJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? `${item}n` : item));

const phaseOf = (state: FacadeState): string =>
  state.protocol._tag === 'Settled'
    ? `Settled@${state.protocol.version}`
    : `Crossing ${state.protocol.from}->${state.protocol.to} behind=[${state.protocol.behind.join(',')}]`;

/**
 * A shielded or dust wallet's sync position: how far it has applied, how far the source says there is, and whether it
 * is connected.
 */
const syncPositionOf = (
  progress: Readonly<{ appliedIndex: bigint; highestRelevantWalletIndex: bigint; isConnected: boolean }>,
) => ({
  applied: progress.appliedIndex,
  highest: progress.highestRelevantWalletIndex,
  connected: progress.isConnected,
});

const summarize = (state: FacadeState): string =>
  asJson({
    phase: phaseOf(state),
    versions: state.protocolVersion,
    active: state.activeProtocolVersion,
    synced: state.isSynced,
    coins: {
      shielded: state.shielded.totalCoins.length,
      unshielded: state.unshielded.totalCoins.length,
      dust: state.dust.totalCoins.length,
    },
    shieldedBalances: state.shielded.balances,
    unshieldedBalances: state.unshielded.balances,
    awaiting: state.lifecycle.filter(isAwaiting).length,
    // Each wallet's own sync position, because `synced` is the conjunction of all three: when it stays false, these say
    // which wallet is behind, and whether the gap is in what it has applied or in what it has been told exists.
    progress: {
      shielded: syncPositionOf(state.shielded.progress),
      unshielded: {
        applied: state.unshielded.progress.appliedId,
        highest: state.unshielded.progress.highestTransactionId,
        connected: state.unshielded.progress.isConnected,
        liveness: state.unshielded.progress.indexerLiveness._tag,
      },
      dust: syncPositionOf(state.dust.progress),
    },
  });

/** How a UTxO is named in both the wallet's state and a transaction's inputs. */
const utxoKey = (utxo: Readonly<{ intentHash: string; outputNo: number }>): string =>
  `${utxo.intentHash}#${utxo.outputNo}`;

/** An unshielded input as both ledger-v9 and ledger-v10 spell it. */
type UnshieldedInput = Readonly<{ intentHash: string; outputNo: number; value: bigint; type: string }>;

type UnshieldedInputs = Readonly<{ inputs: readonly UnshieldedInput[] }> | undefined;

/** Every unshielded input a finalized transaction spends, across all its intents and both offers. */
const unshieldedInputsOf = (
  transaction: Readonly<{
    intents?:
      | ReadonlyMap<
          number,
          Readonly<{ guaranteedUnshieldedOffer?: UnshieldedInputs; fallibleUnshieldedOffer?: UnshieldedInputs }>
        >
      | undefined;
  }>,
): readonly UnshieldedInput[] =>
  Array.from(transaction.intents?.values() ?? []).flatMap((intent) => [
    ...(intent.guaranteedUnshieldedOffer?.inputs ?? []),
    ...(intent.fallibleUnshieldedOffer?.inputs ?? []),
  ]);

/**
 * The hash of a finalized transaction, read by the ledger that built it: ledger-v9's below `forks.v10`, ledger-v10's
 * from it. Every transaction this file hashes is built after the v9 fork.
 */
const transactionHashOf = (handle: AnyTx): string =>
  handle.protocolVersion >= ProtocolVersion.V10NativeForkVersion
    ? carried<ledgerV10.FinalizedTransaction>(handle).transactionHash()
    : carried<ledgerV9.FinalizedTransaction>(handle).transactionHash();

/** Whether each of a wallet's NIGHT UTxOs is registered for dust generation, as the wallet records it, by UTxO. */
const nightRegistrationsOf = (state: FacadeState): Readonly<Record<string, boolean>> =>
  Object.fromEntries(
    state.unshielded.availableCoins
      .filter(({ utxo }) => utxo.type === NIGHT)
      .map(({ utxo, meta }) => [utxoKey(utxo), meta.registeredForDustGeneration]),
  );

/**
 * A failure as the record needs it. Inspected rather than stringified: what a submission refusal is worth reading is
 * the reason the node gave, and that travels as a field of the wallet's error, which no `toString` reaches.
 */
const describeFailure = (error: unknown): string => inspect(error, { depth: 6, breakLength: 160 });

/**
 * Whether a failure is the wallet saying it has not been given enough dust to pay for something.
 *
 * @remarks
 *   Matched by tag rather than by class: each wallet raises its own class under this tag on each side of the boundary, so
 *   `instanceof` would name one of six and treat the other five as something else. The failure arrives wrapped, because
 *   the facade's balancing runs on an Effect runtime.
 */
const isDustShortfall = (error: unknown): boolean => {
  const reported: unknown = Runtime.isFiberFailure(error)
    ? Option.getOrElse(Cause.failureOption(error[Runtime.FiberFailureCauseId]), () => error)
    : error;
  return (
    typeof reported === 'object' &&
    reported !== null &&
    '_tag' in reported &&
    reported._tag === 'Wallet.InsufficientFunds'
  );
};

/**
 * Builds a transaction once the wallet has accrued enough dust to pay for it.
 *
 * @param build The build to attempt, afresh each time.
 * @returns What `build` produced once it could be paid for.
 */
const onceEnoughDustHasBeenGenerated = <T>(build: () => Promise<T>): Promise<T> =>
  rx.firstValueFrom(
    rx.defer(build).pipe(
      rx.retry({
        delay: (error: unknown) =>
          isDustShortfall(error) ? rx.timer(DUST_POLL_MS) : rx.throwError(() => error as Error),
      }),
      failingAfter('enough dust to have been generated for a ledger-v8 transfer', DUST_TIMEOUT_MS),
    ),
  );

/** The first state satisfying `settled`, or a failure naming what never happened. */
const stateWhere = (
  label: string,
  wallet: WalletFacade,
  settled: (state: FacadeState) => boolean,
  milliseconds: number = SPEND_TIMEOUT_MS,
): Promise<FacadeState> => firstStateWhere(label, wallet, settled, milliseconds);

/**
 * A wallet's states, each paired with the sequence of protocol phases observed up to it.
 *
 * @remarks
 *   Replayed and reference-counted off, so a later subscriber sees the phases that were observed before it arrived — a
 *   crossing that has already happened must still be readable by the test that asserts it.
 */
const trackPhases = (facade: WalletFacade): rx.Observable<Tracked> =>
  facade.state().pipe(
    rx.scan<FacadeState, Tracked>(
      (accumulated, state) => {
        const phase = phaseOf(state);
        return {
          state,
          phases: accumulated.phases.at(-1) === phase ? accumulated.phases : [...accumulated.phases, phase],
        };
      },
      { state: undefined, phases: [] },
    ),
    rx.shareReplay({ bufferSize: 1, refCount: false }),
  );

/**
 * The dust wallet the projections twin runs: the shipped composition, with the V2 and V3 variants' synchronization
 * swapped for the projections fast sync.
 *
 * @remarks
 *   The one composition no other suite reaches. `projectionsBasedSync.undeployed.test.ts` exercises projections on a
 *   chain that is on ledger-v10 from its first block, so it never crosses anything; the shipped `DustWallet` crosses
 *   but syncs by events on both sides. This one does both: the V1 variant reads the chain by event replay, hands its
 *   state to the V2 variant's cross-ledger migration, and everything after the boundary is read by
 *   `makeEventLessSyncService` — which means a synced ledger-v9 state _is_ the proof that the projections path ran on a
 *   migrated state.
 *
 *   It crosses the v10 fork the same way, by projections on both sides. `dustVariantConfigurations` bounds the V2
 *   variant's ledger-parameter codecs at `forks.v10`, so its first pass that meets a ledger-v10 block fetches nothing,
 *   signals that block's version, and the wallet hands over; the V3 variant's pass reads on from the same trees.
 *
 *   No `chainVersionProbe` is configured, deliberately: this chain's genesis carries the ledger-v8 runtime, so the probe
 *   the shipped wallet defaults to would answer "ledger-v8" and choose exactly the variant a wallet with no probe
 *   starts on. Leaving it out keeps the crossing this test is about the only thing being tested.
 */
const projectionsTwinDustWallet = (configuration: DefaultDustConfiguration) => {
  // Each variant's own ledger version's dust parameters, made from the configured rates as the shipped composition makes
  // them.
  const { v1, v2, v3, migration } = dustVariantConfigurations(configuration);
  return CustomForkingDustWallet(configuration, {
    v1: { builder: new V1Builder().withDefaults(), configuration: v1 },
    v2: {
      builder: new V2Builder()
        .withDefaults()
        .withSync(V2SyncService.makeEventLessSyncService, V2SyncService.makeEventLessSyncCapability)
        // Restated because `withSync` drops it: a sync service names the key material it is started with, so choosing
        // one un-chooses whatever derivation the previous choice had. This service is started with the same
        // `DustSecretKey` the default one is, and a multi-variant wallet needs the derivation by name — it is how a
        // start from a seed answers for every epoch at once.
        .withStartAuxDefaults()
        .withMigration(migration),
      configuration: v2,
    },
    v3: {
      builder: new V3Builder()
        .withDefaults()
        .withSync(V3SyncService.makeEventLessSyncService, V3SyncService.makeEventLessSyncCapability)
        .withStartAuxDefaults()
        .withMigration(() => V3Migration.makeCrossLedgerMigration()),
      configuration: v3,
    },
  });
};

/**
 * The protocol version a wallet synchronized to a chain running `specVersion` reports.
 *
 * @remarks
 *   The node's runtime spec version is the protocol version the indexer reports blocks under, so it is the chain's own
 *   answer to what a wallet synchronized to it should say, read independently of the wallet. Asserting it exactly,
 *   rather than which side of `forks.v9` a version is on, is what tells a wallet that follows the chain from one that
 *   reports its variant's lower bound: the range checks hold for both.
 * @param specVersion A spec version read from the node.
 * @returns The protocol version the chain is at.
 */
const versionAt = (specVersion: number): ProtocolVersion.ProtocolVersion =>
  ProtocolVersion.ProtocolVersion(BigInt(specVersion));

/**
 * The protocol versions a facade reports when all three of its wallets are synchronized to a chain running
 * `specVersion`.
 *
 * @param specVersion A spec version read from the node.
 * @returns The version {@link versionAt} gives, once for each of the three wallets.
 */
const everyWalletAt = (specVersion: number) => {
  const version = versionAt(specVersion);
  return { shielded: version, unshielded: version, dust: version };
};

/** Whether a wallet has settled, synchronized, at or past a fork's version. */
const hasSettledFrom =
  (forkVersion: ProtocolVersion.ProtocolVersion) =>
  (state: FacadeState | undefined): boolean =>
    state !== undefined &&
    state.protocol._tag === 'Settled' &&
    state.activeProtocolVersion >= forkVersion &&
    state.isSynced;

const hasCrossedV9Fork = hasSettledFrom(ProtocolVersion.V9NativeForkVersion);

const hasCrossedV10Fork = hasSettledFrom(ProtocolVersion.V10NativeForkVersion);

describe.sequential('Hard fork crossing @fork', () => {
  const getFixture = useForkFixture();

  let fixture: ForkFixture;
  let seeds: WalletSeedsType;
  let wallet: WalletFacade;
  let restored: WalletFacade | undefined;
  let unshieldedKeystore: UnshieldedKeystore;
  let tracked: rx.Observable<Tracked>;
  let subscription: rx.Subscription;
  let v8State: FacadeState;
  let enactment: Awaited<ReturnType<ForkFixture['enactFork']>>;
  let v9State: FacadeState;
  let preV10State: FacadeState;
  let v10Enactment: Awaited<ReturnType<ForkFixture['enactFork']>>;
  let v10State: FacadeState;
  let receiver: utils.WalletInit | undefined;
  let v8Receiver: utils.WalletInit | undefined;
  let v10Receiver: utils.WalletInit | undefined;
  let fromGenesis: utils.WalletInit | undefined;
  let restoredOnV10: WalletFacade | undefined;
  let freshProjections: utils.WalletInit | undefined;
  let twin: utils.WalletInit;
  let twinTracked: rx.Observable<Tracked>;
  let twinSubscription: rx.Subscription;
  let withoutV8History: DustWalletAPI<DustKeysByEpoch> | undefined;

  /**
   * Both wallets' dust holdings at one of the comparison points, so a failure has the numbers next to it.
   *
   * @remarks
   *   `progress.highestIndex` is logged with them because it is the cursor the projections sync resumes from, read as a
   *   block height. Only the projections path ever writes it, so the value the twin carries while it is still on the
   *   event path — the one at the ledger-v8 comparison — is exactly what the migration parks and hands to the first
   *   ledger-v9 pass.
   */
  const logDustCounts = (label: string, eventsState: FacadeState, twinState: FacadeState): void => {
    logger.info(
      `${label} dust coins: events=${dustLocalStateOf(eventsState.dust).utxos.length}` +
        ` projections=${dustLocalStateOf(twinState.dust).utxos.length};` +
        ` seq events=[${dustLocalStateOf(eventsState.dust)
          .utxos.map((utxo) => utxo.seq)
          .join(',')}]` +
        ` projections=[${dustLocalStateOf(twinState.dust)
          .utxos.map((utxo) => utxo.seq)
          .join(',')}];` +
        ` highestIndex events=${eventsState.dust.progress.highestIndex}` +
        ` projections=${twinState.dust.progress.highestIndex}`,
    );
  };

  /** The twin, re-synced by hand: its ledger-v9 sync hands over one snapshot and ends, rather than following the chain. */
  const resyncTwin = async (): Promise<FacadeState> => {
    await twin.wallet.doSync(twin.seeds);
    return await twin.wallet.waitForSyncedState();
  };

  /**
   * The dust tree roots the indexer reports for its newest block, next to the ones the wallet holds once synced.
   *
   * @remarks
   *   One reading: the indexer's newest block, then the wallet's state once it reports itself synced. Read in that order
   *   so the wallet has had the chance to apply everything up to the block; the two can still be a block apart when the
   *   chain moves between the reads, which is why a disagreeing reading is retried rather than failed.
   * @param label The ledger the reading is taken on, which names it in the log.
   * @returns The first agreeing reading, or the last one taken before the deadline, so a failure shows both sides'
   *   roots.
   */
  const dustRootsReading = async (label: string) => {
    const readRoots = async () => {
      const { block } = await QueryRunner.runPromise(BlockHash, { offset: null }, { url: fixture.getIndexerUri() });
      if (block === null) throw new Error('the indexer reported no block');
      const state = await wallet.waitForSyncedState();
      return {
        height: block.height,
        protocolVersion: block.protocolVersion,
        walletDustVersion: state.protocolVersion.dust,
        wallet: encodedDustTreeRoots(dustLocalStateOf(state.dust)),
        indexer: {
          commitment: block.dustCommitmentMerkleTreeRoot ?? '',
          generation: block.dustGenerationMerkleTreeRoot ?? '',
        } satisfies EncodedDustTreeRoots,
      };
    };
    type Reading = Awaited<ReturnType<typeof readRoots>>;
    const agree = (reading: Reading): boolean =>
      reading.wallet.commitment === reading.indexer.commitment &&
      reading.wallet.generation === reading.indexer.generation;

    return await rx.firstValueFrom(
      rx.timer(0, DUST_POLL_MS).pipe(
        rx.concatMap(() => rx.defer(readRoots)),
        rx.tap((each) => logger.info(`${label} dust roots at block ${each.height}: ${asJson(each)}`)),
        rx.takeUntil(rx.timer(RESYNC_TIMEOUT_MS)),
        rx.takeWhile((each) => !agree(each), true),
        rx.last(),
      ),
    );
  };

  /**
   * The facade configuration this file's wallets are built with — afresh each call, so each facade gets its own
   * transaction history rather than sharing one with the wallet it is being compared against.
   */
  const makeConfiguration = () => ({
    ...fixture.getWalletConfig(),
    ...fixture.getDustWalletConfig(),
    // A backend per ledger version wins over the fixture's single `provingServerUrl`, and names one for each epoch,
    // because that is what an application crossing the forks actually has to configure: no proof server serves more
    // than one ledger version, so a wallet that spends in each epoch needs one per epoch.
    provers: {
      v8: { kind: 'server', url: new URL(fixture.getV8ProverUri()) },
      v9: { kind: 'server', url: new URL(fixture.getV9ProverUri()) },
      v10: { kind: 'server', url: new URL(fixture.getV10ProverUri()) },
    } satisfies DefaultConfiguration['provers'],
  });

  /**
   * Sends {@link TRANSFER_AMOUNT} of Night to the receiver and waits for the wallet to settle on the result.
   *
   * @param label What the transfer is for, which names it in the log and in a timeout.
   * @returns The wallet's first synced state that reflects the transfer.
   */
  const sendNightToReceiver = async (label: string): Promise<FacadeState> => {
    const before = await wallet.waitForSyncedState();
    const nightBefore = before.unshielded.balances[NIGHT];

    const recipe = await wallet.transferTransaction(
      [
        {
          type: 'unshielded',
          outputs: [
            {
              type: NIGHT,
              amount: TRANSFER_AMOUNT,
              receiverAddress: await receiver!.wallet.unshielded.getAddress(),
            },
          ],
        },
      ],
      { ttl: new Date(Date.now() + TTL_MS) },
    );
    const finalizedTx = await wallet.finalizeRecipe(await wallet.signRecipe(recipe, unshieldedKeystore.signDataAsync));
    const txId = await wallet.submitTransaction(finalizedTx);
    logger.info(`Night transfer ${label} submitted: ${txId}`);

    await within(
      `the Night transfer ${label} to be finalized`,
      SPEND_TIMEOUT_MS,
      utils.waitForTxInHistory(transactionHashOf(finalizedTx), wallet, {
        ready: (entry: WalletEntry) => entry.unshielded !== undefined,
      }),
    );
    return await stateWhere(
      `the wallet to settle on the Night transfer ${label}`,
      wallet,
      // Settled means every wallet has applied it: the unshielded balance moves first, while the dust wallet still holds
      // the coin the fee was paid from as booked until it reads the same block.
      (state) =>
        state.isSynced &&
        !state.lifecycle.some(isAwaiting) &&
        state.unshielded.balances[NIGHT] !== nightBefore &&
        state.dust.pendingCoins.length === 0,
    );
  };

  beforeAll(async () => {
    fixture = getFixture();

    seeds = WalletSeeds.fromMasterSeed(Buffer.from(FUNDED_SEED, 'hex'));
    const configuration = makeConfiguration();
    unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, fixture.getNetworkId());

    wallet = await WalletFacade.init({
      configuration,
      shielded: (config) => ShieldedWallet(config).startWithSeed(seeds.shielded),
      unshielded: (config) => UnshieldedWallet(config).startWithPublicKey(PublicKey.fromKeyStore(unshieldedKeystore)),
      dust: (config) => DustWallet(config).startWithSeed(seeds.dust),
    });
    await wallet.start(seeds);

    tracked = trackPhases(wallet);
    subscription = tracked
      .pipe(
        rx.map(({ state }) => (state === undefined ? '' : summarize(state))),
        rx.distinctUntilChanged(),
      )
      .subscribe((line) => logger.info(`STATE ${line}`));

    // Registered before the v9 fork, on the same funded seed, so that it genuinely crosses: a twin attached afterwards
    // would start on the V2 variant and prove nothing about the hand-over. It only reads — every transaction in
    // this file is built by the wallet above.
    twin = await utils.initWalletWithSeed(FUNDED_SEED, fixture, 'schnorr', {
      dustWallet: projectionsTwinDustWallet,
    });
    twinTracked = trackPhases(twin.wallet);
    twinSubscription = twinTracked
      .pipe(
        rx.map(({ state }) => (state === undefined ? '' : summarize(state))),
        rx.distinctUntilChanged(),
      )
      .subscribe((line) => logger.info(`TWIN STATE ${line}`));
  }, 300_000);

  afterAll(async () => {
    subscription?.unsubscribe();
    twinSubscription?.unsubscribe();
    await wallet?.stop();
    await restored?.stop();
    await twin?.wallet.stop();
    await receiver?.wallet.stop();
    await v8Receiver?.wallet.stop();
    await v10Receiver?.wallet.stop();
    await fromGenesis?.wallet.stop();
    await restoredOnV10?.stop();
    await withoutV8History?.stop();
    await freshProjections?.wallet.stop();
  }, 60_000);

  test('syncs to the ledger-v8 tip on ledger-v8', async () => {
    v8State = await wallet.waitForSyncedState();
    logger.info(`V8 SYNCED ${summarize(v8State)}`);

    expect(v8State.protocol._tag).toBe('Settled');
    expect(v8State.activeProtocolVersion).toBeLessThan(ProtocolVersion.V9NativeForkVersion);

    const specVersion = await fixture.specVersionAtHead();
    expect(specVersion).toBe(V8_SPEC_VERSION);

    // The shipped wallets ask the chain which version it starts under before they start, and every one of them is
    // stamped with the answer. Each must go on to report that answer, not the bottom of the V1 variant's range, which
    // is below every version a ledger-v8 chain has ever run and would still pass the range check above.
    expect(v8State.protocolVersion).toEqual(everyWalletAt(specVersion));

    expect(v8State.unshielded.balances[NIGHT]).toBeGreaterThan(0n);
    expect(Object.keys(v8State.shielded.balances).length).toBeGreaterThan(0);
  });

  test(
    'the projections twin holds the same dust on the ledger-v8 chain',
    async () => {
      // Both wallets read the chain by event replay here — the twin's projections sync belongs to its ledger-v9
      // variant, which no chain below the boundary activates. This is the baseline the later comparisons move from:
      // whatever the two disagree about after the v9 fork cannot be blamed on them having started out apart.
      const twinState = await within(
        'the projections twin to sync to the ledger-v8 tip',
        CROSSING_TIMEOUT_MS,
        twin.wallet.waitForSyncedState(),
      );
      const eventsState = await wallet.waitForSyncedState();
      logDustCounts('A ledger-v8', eventsState, twinState);
      logger.info(
        'A the cursor the twin will carry across the fork, and the one its first projections pass will resume from:' +
          ` ${twinState.dust.progress.highestIndex}`,
      );

      expect(twinState.protocolVersion.dust).toBeLessThan(ProtocolVersion.V9NativeForkVersion);
      expect(sameDustCoins(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust), new Date())).toBe(
        true,
      );
      expect(rootsEqual(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust))).toBe(true);
    },
    CROSSING_TIMEOUT_MS,
  );

  test(
    'spends before the v9 fork, proving at the ledger-v8 proof server',
    async () => {
      // The half of proving no other lane can reach. Below the boundary the wallet builds ledger-v8 bytes, and only the
      // ledger-v8 can frame a proving request for them and only a ledger-v8 proof server can answer it — so what
      // this proves is that the backends keyed by ledger version were honoured, not merely accepted by configuration.
      // The same wallet proves at the other server after the v9 fork, which is the acceptance criterion for the pair.
      v8Receiver = await utils.initWalletWithSeed(V8_RECEIVER_SEED, fixture);
      const receiverBefore = await within(
        'the ledger-v8 receiver to sync',
        CROSSING_TIMEOUT_MS,
        v8Receiver.wallet.waitForSyncedState(),
      );
      expect(receiverBefore.unshielded.balances[NIGHT] ?? 0n).toBe(0n);

      const before = await wallet.waitForSyncedState();
      expect(before.activeProtocolVersion).toBeLessThan(ProtocolVersion.V9NativeForkVersion);
      const nightBefore = before.unshielded.balances[NIGHT];

      // Dust accrues with time, and this chain is seconds old: for the first half-minute of it there is not enough for
      // the wallet to pay for anything, and it says so by refusing to balance. What a transfer costs cannot be asked
      // before there is a transfer to price, so "enough has accrued" is expressed as the build succeeding, retried
      // until it does. That the wallet leaves the inputs of a build it could not pay for booked is why the first
      // attempts cost it coins it does not get back — enough of them remain for the one that succeeds.
      const receiverAddress = await v8Receiver.wallet.unshielded.getAddress();
      const recipe = await onceEnoughDustHasBeenGenerated(() =>
        wallet.transferTransaction(
          [{ type: 'unshielded', outputs: [{ type: NIGHT, amount: TRANSFER_AMOUNT, receiverAddress }] }],
          { ttl: new Date(Date.now() + TTL_MS) },
        ),
      );
      // A recipe is stamped with the version the facade acts at, which is the chain's, not the V1 variant's lower bound.
      expect(recipe.protocolVersion).toBe(versionAt(V8_SPEC_VERSION));
      const signed = await wallet.signRecipe(recipe, unshieldedKeystore.signDataAsync);
      const finalizedTx = await wallet.finalizeRecipe(signed);

      // The proof came back as ledger-v8's transaction, which is only true if the ledger-v8 backend produced
      // it: ledger-v9's classes are a different type and would have been unwrapped as one.
      expect(carried<ledgerV8.FinalizedTransaction>(finalizedTx)).toBeInstanceOf(ledgerV8.Transaction);

      const txId = await wallet.submitTransaction(finalizedTx);
      logger.info(`ledger-v8 unshielded transfer submitted: ${txId}`);

      // The receiver's arrival, not the sender's bookkeeping, is what says the chain took the transaction: the sender
      // books a spend the moment it submits one, and the coins the earlier attempts booked make its own balances a
      // poor witness. An empty account seeing exactly what was sent to it is decided by inclusion and nothing else.
      const receiverAfter = await stateWhere(
        'the ledger-v8 receiver to see the transferred Night',
        v8Receiver.wallet,
        (state) => state.isSynced && (state.unshielded.balances[NIGHT] ?? 0n) > 0n,
      );
      logger.info(`AFTER V8 SPEND ${summarize(receiverAfter)}`);
      expect(receiverAfter.unshielded.balances[NIGHT]).toBe(TRANSFER_AMOUNT);
      expect(nightBefore).toBe(v8State.unshielded.balances[NIGHT]);
    },
    SPEND_TIMEOUT_MS + 5 * 60 * 1000,
  );

  test(
    'holds the dust tree roots the ledger-v8 indexer reports for a block it has synced to',
    async () => {
      // The dust wallet dates a fee spend only at a block whose roots it holds, matched in the encoding below. Were its
      // encoding of its own roots to differ from the indexer's, no ledger-v8 block would ever match and every
      // ledger-v8 fee would be refused.
      const reading = await dustRootsReading('ledger-v8');

      // A ledger-v8 block, read by the V1 variant: this is the encoding ledger-v8 fees are dated against.
      expect(reading.protocolVersion).toBe(V8_SPEC_VERSION);
      expect(reading.walletDustVersion).toBeLessThan(ProtocolVersion.V9NativeForkVersion);
      // The indexer must report roots for the comparison to say anything: two absent roots agree vacuously.
      expect(reading.indexer.commitment).not.toBe('');
      expect(reading.indexer.generation).not.toBe('');
      expect(reading.wallet).toEqual(reading.indexer);
    },
    RESYNC_TIMEOUT_MS + 60_000,
  );

  test('enacts the ledger 8 to 9 hard fork through governance', async () => {
    enactment = await fixture.enactFork('v9');
    logger.info(`FORK ENACTED ${JSON.stringify(enactment)}`);

    expect(enactment.newSpecVersion).toBeGreaterThan(enactment.oldSpecVersion);
    expect(enactment.appliedAt).toBeGreaterThan(1);
  });

  test('crosses the boundary and settles on the V2 variants', async () => {
    const observed = await rx.firstValueFrom(
      tracked.pipe(
        rx.filter(({ state }) => hasCrossedV9Fork(state)),
        rx.take(1),
        rx.timeout({ first: CROSSING_TIMEOUT_MS }),
      ),
    );
    v9State = observed.state!;
    logger.info(`V9 SETTLED ${summarize(v9State)}`);
    logger.info(`phase transitions observed: ${observed.phases.join('  ->  ')}`);

    expect(v9State.protocol._tag).toBe('Settled');
    expect(v9State.activeProtocolVersion).toBeGreaterThanOrEqual(ProtocolVersion.V9NativeForkVersion);
    // The version the new runtime reports, which need not be `forks.v9` itself: the V2 variants activate from that
    // boundary, and a chain may cross it at any version at or above it.
    expect(v9State.protocolVersion).toEqual(everyWalletAt(enactment.newSpecVersion));
    expect(v9State.isSynced).toBe(true);

    // The wallets do not cross together: each learns of the change when its own synchronization
    // reaches it, so the facade must report at least one window in which they disagreed.
    const firstCrossing = observed.phases.findIndex((phase) => phase.startsWith('Crossing'));
    expect(firstCrossing).toBeGreaterThanOrEqual(0);
    expect(firstCrossing).toBeLessThan(observed.phases.length - 1);
    expect(observed.phases.at(-1)).toBe(phaseOf(v9State));
  });

  test(
    'the projections twin crosses onto the projections sync',
    async () => {
      const observed = await rx.firstValueFrom(
        twinTracked.pipe(
          rx.filter(({ state }) => hasCrossedV9Fork(state)),
          rx.take(1),
          rx.timeout({ first: CROSSING_TIMEOUT_MS }),
        ),
      );
      const twinState = observed.state!;
      const eventsState = await wallet.waitForSyncedState();
      logger.info(`TWIN V9 SETTLED ${summarize(twinState)}`);
      logger.info(`twin phase transitions observed: ${observed.phases.join('  ->  ')}`);
      logDustCounts('B ledger-v9', eventsState, twinState);

      expect(twinState.protocol._tag).toBe('Settled');
      expect(twinState.activeProtocolVersion).toBeGreaterThanOrEqual(ProtocolVersion.V9NativeForkVersion);
      expect(twinState.isSynced).toBe(true);
      // The twin's V2 variant has exactly one synchronization — the projections one — so a settled ledger-v9
      // state is itself the proof that the projections path ran, and ran on a state produced by the migration.
      expect(sameDustCoins(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust), new Date())).toBe(
        true,
      );
    },
    CROSSING_TIMEOUT_MS + 60_000,
  );

  test('carries its balances across the boundary', () => {
    logger.info(
      `INFO dust: pre coins=${v8State.dust.totalCoins.length} balance=${v8State.dust.balance(new Date())};` +
        ` post coins=${v9State.dust.totalCoins.length} balance=${v9State.dust.balance(new Date())}`,
    );

    // Everything the wallet had at the ledger-v8 tip, less the one transfer it made below the boundary — which is the
    // only Night that legitimately left it there, and is stated rather than read back from the wallet so that what
    // crossed is compared against what the chain was asked for.
    expect(v9State.unshielded.balances).toEqual({
      ...v8State.unshielded.balances,
      [NIGHT]: v8State.unshielded.balances[NIGHT] - TRANSFER_AMOUNT,
    });
    expect(v9State.shielded.balances).toEqual(v8State.shielded.balances);
    expect(v9State.lifecycle.filter(isAwaiting)).toStrictEqual([]);
  });

  test('restores a V2 snapshot on the version it declares', async () => {
    const snapshot = await wallet.shielded.serializeState();
    const restored = ShieldedWallet(fixture.getWalletConfig()).tryRestore(snapshot);

    expect(Either.isRight(restored)).toBe(true);
    if (Either.isRight(restored)) {
      await restored.right.stop();
    }
  });

  test(
    're-registers its NIGHT for dust generation after the v9 fork',
    async () => {
      const before = await wallet.waitForSyncedState();
      logger.info(
        `V9 DUST before re-registration: available=${before.dust.availableCoins.length}` +
          ` total=${before.dust.totalCoins.length} balance=${before.dust.balance(new Date())}`,
      );
      logger.info(
        `V9 unshielded coins: ${asJson(
          before.unshielded.availableCoins.map(({ utxo, meta }) => ({
            utxo: utxoKey(utxo),
            value: utxo.value,
            type: utxo.type,
            ctime: meta.ctime,
            registeredForDustGeneration: meta.registeredForDustGeneration,
          })),
        )}`,
      );

      const nightUtxos = before.unshielded.availableCoins.filter(
        (coin) => coin.utxo.type === ledgerV9.nativeToken().raw,
      );
      expect(nightUtxos.length).toBeGreaterThan(0);

      const { fee } = await wallet.estimateRegistration(nightUtxos);
      logger.info(`registration fee estimate: ${fee}`);
      // A first-time registration pays its own fee out of the dust its still-unregistered Night has accrued, so
      // wait for that much (`designation.ts`). Night the chain already calls registered has no such allowance —
      // there is nothing to wait for, and waiting would only mean waiting forever.
      const unregistered = nightUtxos.filter(({ meta }) => !meta.registeredForDustGeneration);
      if (unregistered.length > 0) {
        await wallet.waitForGeneratedDust(nightUtxos, fee, { timeoutMs: DUST_TIMEOUT_MS });
      } else {
        logger.info(
          'every Night UTxO still reports registeredForDustGeneration=true after the v9 fork, so the registration' +
            ' has no generation allowance to draw its own fee from; submitting it as a re-registration',
        );
      }

      const recipe = await wallet.registerNightUtxosForDustGeneration(
        nightUtxos,
        unshieldedKeystore.getPublicKey(),
        unshieldedKeystore.signDataAsync,
      );
      const finalizedTx = await wallet.finalizeRecipe(recipe);
      const txId = await wallet.submitTransaction(finalizedTx).catch((error: unknown) => {
        // A refusal by the node says why in the error's cause, which the runner prints nothing of; the same
        // reason is in `reports/fork-logs/node.log`, but only if someone thinks to look there.
        logger.error(`registration submission refused: ${describeFailure(error)}`);
        throw error;
      });
      logger.info(`registration transaction submitted: ${txId}`);
      expect(txId).toBeTypeOf('string');

      const registrationHash = carried<ledgerV9.FinalizedTransaction>(finalizedTx).transactionHash();
      await within(
        'the re-registration to be finalized',
        DUST_TIMEOUT_MS,
        utils.waitForTxInHistory(registrationHash, wallet),
      );
      const registered = await stateWhere(
        'the re-registered Night to generate dust',
        wallet,
        (state) => state.isSynced && state.dust.availableCoins.length > 0,
        DUST_TIMEOUT_MS,
      );
      logger.info(`POST-REGISTRATION ${summarize(registered)}`);
      logger.info(
        `POST-REGISTRATION dust: available=${registered.dust.availableCoins.length}` +
          ` balance=${registered.dust.balance(new Date())}`,
      );

      expect(registered.dust.balance(new Date())).toBeGreaterThan(0n);
      expect(registered.unshielded.balances[NIGHT]).toBe(v9State.unshielded.balances[NIGHT]);
    },
    15 * 60 * 1000,
  );

  test(
    'the projections twin sees the re-registration on ledger-v9',
    async () => {
      // The first projections pass on a migrated state that has something to find. The registration is on ledger-v9, so
      // nothing the V1 variant ever applied accounts for this dust — the twin can only be holding it because the
      // projections path fetched it, resuming from whatever cursor the migration parked.
      const eventsState = await wallet.waitForSyncedState();
      const twinState = await within('the projections twin to re-sync', DUST_TIMEOUT_MS, resyncTwin());
      logDustCounts('C after the re-registration', eventsState, twinState);

      const now = new Date();
      logger.info(
        `C dust balances: events=${eventsState.dust.balance(now)} projections=${twinState.dust.balance(now)}`,
      );

      expect(dustLocalStateOf(eventsState.dust).utxos.length).toBeGreaterThan(0);
      expect(sameDustCoins(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust), now)).toBe(true);
      expect(rootsEqual(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust))).toBe(true);
      expect(twinState.dust.balance(now)).toBe(eventsState.dust.balance(now));
    },
    DUST_TIMEOUT_MS + 60_000,
  );

  test(
    'spends a carried unshielded coin after the v9 fork',
    async () => {
      receiver = await utils.initWalletWithSeed(RECEIVER_SEED, fixture);
      const receiverBefore = await within(
        'the receiver to sync across the boundary',
        CROSSING_TIMEOUT_MS,
        receiver.wallet.waitForSyncedState(),
      );
      expect(receiverBefore.unshielded.balances[NIGHT] ?? 0n).toBe(0n);

      const before = await wallet.waitForSyncedState();
      const nightBefore = before.unshielded.balances[NIGHT];
      const dustBefore = before.dust.balance(new Date());
      const carriedUtxos = new Set(v8State.unshielded.availableCoins.map(({ utxo }) => utxoKey(utxo)));

      const recipe = await wallet.transferTransaction(
        [
          {
            type: 'unshielded',
            outputs: [
              {
                type: ledgerV9.nativeToken().raw,
                amount: TRANSFER_AMOUNT,
                receiverAddress: await receiver.wallet.unshielded.getAddress(),
              },
            ],
          },
        ],
        { ttl: new Date(Date.now() + TTL_MS) },
      );
      const signed = await wallet.signRecipe(recipe, unshieldedKeystore.signDataAsync);
      const finalizedTx = await wallet.finalizeRecipe(signed);

      const inputs = unshieldedInputsOf(carried<ledgerV9.FinalizedTransaction>(finalizedTx));
      logger.info(
        `UNSHIELDED SPEND inputs: ${asJson(
          inputs.map((input) => ({
            utxo: utxoKey(input),
            value: input.value,
            type: input.type,
            carriedAcrossTheFork: carriedUtxos.has(utxoKey(input)),
          })),
        )}`,
      );

      const txId = await wallet.submitTransaction(finalizedTx);
      logger.info(`unshielded transfer submitted: ${txId}`);
      expect(txId).toBeTypeOf('string');

      const txHash = carried<ledgerV9.FinalizedTransaction>(finalizedTx).transactionHash();
      const senderEntry = await within(
        'the unshielded spend to be finalized for the sender',
        SPEND_TIMEOUT_MS,
        utils.waitForTxInHistory(txHash, wallet, { ready: (entry: WalletEntry) => entry.unshielded !== undefined }),
      );
      utils.expectSenderUnshieldedTxHistory(senderEntry);

      const afterUnshieldedSpend = await stateWhere(
        'the sender to settle after the unshielded spend',
        wallet,
        (state) =>
          state.isSynced &&
          state.unshielded.pendingCoins.length === 0 &&
          !state.lifecycle.some(isAwaiting) &&
          state.unshielded.balances[NIGHT] !== nightBefore,
      );
      logger.info(`AFTER UNSHIELDED SPEND ${summarize(afterUnshieldedSpend)}`);
      logger.info(`dust fees paid: ${dustBefore - afterUnshieldedSpend.dust.balance(new Date())}`);

      // Fees are dust, so the Night that left the wallet is exactly what was transferred.
      expect(afterUnshieldedSpend.unshielded.balances[NIGHT]).toBe(nightBefore - TRANSFER_AMOUNT);
      expect(afterUnshieldedSpend.unshielded.pendingCoins.length).toBe(0);
      expect(afterUnshieldedSpend.lifecycle.filter(isAwaiting)).toStrictEqual([]);

      const receiverAfter = await stateWhere(
        'the receiver to see the transferred Night',
        receiver.wallet,
        (state) => state.isSynced && (state.unshielded.balances[NIGHT] ?? 0n) > 0n,
      );
      expect(receiverAfter.unshielded.balances[NIGHT]).toBe(TRANSFER_AMOUNT);
    },
    20 * 60 * 1000,
  );

  test(
    'spends a carried shielded coin after the v9 fork',
    async () => {
      const shieldedToken = ledgerV9.shieldedToken().raw;
      const before = await wallet.waitForSyncedState();
      const shieldedBefore = before.shielded.balances[shieldedToken];
      const dustBefore = before.dust.balance(new Date());
      const carriedNonces = new Set(v8State.shielded.availableCoins.map(({ coin }) => coin.nonce));
      expect(shieldedBefore).toBeGreaterThan(TRANSFER_AMOUNT);

      const receiverWallet = receiver!.wallet;
      const receiverBefore = await receiverWallet.waitForSyncedState();
      expect(receiverBefore.shielded.balances[shieldedToken] ?? 0n).toBe(0n);

      const recipe = await wallet.transferTransaction(
        [
          {
            type: 'shielded',
            outputs: [
              {
                type: shieldedToken,
                amount: TRANSFER_AMOUNT,
                receiverAddress: await receiverWallet.shielded.getAddress(),
              },
            ],
          },
        ],
        { ttl: new Date(Date.now() + TTL_MS) },
      );
      const signed = await wallet.signRecipe(recipe, unshieldedKeystore.signDataAsync);
      const finalizedTx = await wallet.finalizeRecipe(signed);

      const txId = await wallet.submitTransaction(finalizedTx);
      logger.info(`shielded transfer submitted: ${txId}`);
      expect(txId).toBeTypeOf('string');

      const txHash = carried<ledgerV9.FinalizedTransaction>(finalizedTx).transactionHash();
      const senderEntry = await within(
        'the shielded spend to be finalized for the sender',
        SPEND_TIMEOUT_MS,
        utils.waitForTxInHistory(txHash, wallet, { ready: (entry: WalletEntry) => entry.shielded !== undefined }),
      );
      utils.expectSenderShieldedTxHistory(senderEntry);
      // The coins this spend consumed, and whether each one is one of those the wallet carried across as bytes.
      logger.info(
        `SHIELDED SPEND inputs: ${asJson(
          senderEntry.shielded!.spentCoins.map((coin) => ({
            nonce: coin.nonce,
            value: coin.value,
            type: coin.type,
            carriedAcrossTheFork: carriedNonces.has(coin.nonce),
          })),
        )}`,
      );

      const afterShieldedSpend = await stateWhere(
        'the sender to settle after the shielded spend',
        wallet,
        (state) =>
          state.isSynced &&
          state.shielded.pendingCoins.length === 0 &&
          !state.lifecycle.some(isAwaiting) &&
          state.shielded.balances[shieldedToken] !== shieldedBefore,
      );
      logger.info(`AFTER SHIELDED SPEND ${summarize(afterShieldedSpend)}`);
      logger.info(`dust fees paid: ${dustBefore - afterShieldedSpend.dust.balance(new Date())}`);

      expect(afterShieldedSpend.shielded.balances[shieldedToken]).toBe(shieldedBefore - TRANSFER_AMOUNT);
      expect(afterShieldedSpend.shielded.pendingCoins.length).toBe(0);
      expect(afterShieldedSpend.lifecycle.filter(isAwaiting)).toStrictEqual([]);

      const receiverAfter = await stateWhere(
        'the receiver to see the transferred shielded token',
        receiverWallet,
        (state) => state.isSynced && (state.shielded.balances[shieldedToken] ?? 0n) > 0n,
      );
      expect(receiverAfter.shielded.balances[shieldedToken]).toBe(TRANSFER_AMOUNT);
    },
    20 * 60 * 1000,
  );

  test(
    'the projections twin sees the dust the ledger-v9 spends paid with',
    async () => {
      // Both spends paid their fee in dust, so each consumed a dust UTxO and left its successor behind. A projections
      // pass reads that as a snapshot rather than as a spend event, and has to arrive at the same holdings.
      const eventsState = await wallet.waitForSyncedState();
      const twinState = await within('the projections twin to re-sync', DUST_TIMEOUT_MS, resyncTwin());
      logDustCounts('D after the two spends', eventsState, twinState);

      const now = new Date();
      logger.info(
        `D dust balances: events=${eventsState.dust.balance(now)} projections=${twinState.dust.balance(now)}`,
      );

      expect(dustLocalStateOf(eventsState.dust).utxos.length).toBeGreaterThan(0);
      expect(sameDustCoins(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust), now)).toBe(true);
      expect(rootsEqual(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust))).toBe(true);
      expect(twinState.dust.balance(now)).toBe(eventsState.dust.balance(now));
    },
    DUST_TIMEOUT_MS + 60_000,
  );

  test(
    "should start a new wallet built from this file's configuration on the ledger-v8 dust history, so a wallet started after the v9 fork still exercises the V1 to V2 hand-over",
    async () => {
      // Every wallet this file starts after the boundary, the receiver among them, is built from the fixture's
      // configuration. If that configuration skipped the ledger-v8 dust history, those wallets would start at the
      // ledger-v9 timeline and a broken hand-over for a wallet started from `forks.v9` could no longer fail this lane.
      // Only the test below opts in to the skip, and it does so explicitly.
      const fromDefaults = await DustWallet(makeConfiguration()).startWithSeed(seeds.dust);
      try {
        // Read before sync starts, so it is the start the wallet chose. A number, not a bigint: the HTML reporter
        // cannot serialize a failed bigint assertion.
        const first = await rx.firstValueFrom(fromDefaults.state);
        logger.info(`Start from the fixture's configuration: protocol version ${first.protocolVersion}`);
        expect(Number(first.protocolVersion)).toBeLessThan(Number(ProtocolVersion.V9NativeForkVersion));
      } finally {
        await fromDefaults.stop();
      }
    },
    DUST_TIMEOUT_MS,
  );

  test(
    'starts a new wallet without the ledger-v8 dust history, holding the dust the wallet that crossed holds',
    async () => {
      // The hand-over empties a crossing wallet's state, so one started at the ledger-v9 dust timeline must reach the
      // same coins and trees as the wallet that replayed everything.
      withoutV8History = await DustWallet({ ...makeConfiguration(), skipLedgerV8DustHistory: true }).startWithSeed(
        seeds.dust,
      );

      // Read before sync starts, so it is the start the wallet chose. Numbers, not bigints: the HTML reporter cannot
      // serialize a failed bigint assertion.
      const first = await rx.firstValueFrom(withoutV8History.state);
      logger.info(
        `E start without ledger-v8 dust history: protocol version ${first.protocolVersion},` +
          ` cursor ${first.progress.appliedIndex}`,
      );
      expect(Number(first.protocolVersion)).toBeGreaterThanOrEqual(Number(ProtocolVersion.V9NativeForkVersion));

      await withoutV8History.start(utils.dustKeysFromSeed(seeds.dust));
      const synced = await within(
        'the wallet that skipped ledger-v8 to sync',
        DUST_TIMEOUT_MS,
        withoutV8History.waitForSyncedState(),
      );
      const eventsState = await wallet.waitForSyncedState();
      const now = new Date();

      expect(dustLocalStateOf(eventsState.dust).utxos.length).toBeGreaterThan(0);
      expect(sameDustCoins(dustLocalStateOf(eventsState.dust), dustLocalStateOf(synced), now)).toBe(true);
      expect(rootsEqual(dustLocalStateOf(eventsState.dust), dustLocalStateOf(synced))).toBe(true);
      expect(synced.balance(now)).toBe(eventsState.dust.balance(now));
    },
    DUST_TIMEOUT_MS + 60_000,
  );

  test(
    'resumes from a snapshot taken after the v9 fork and follows the chain past it',
    async () => {
      // Snapshot a wallet that has crossed and already transacted on ledger-v9, then move the chain on with something
      // the snapshot cannot know about. A restored wallet that merely deserializes — or that reports itself synced on
      // the progress it was saved with — still holds the snapshot's balance; only one that resumed following the chain
      // can hold the live wallet's.
      const atSnapshot = await wallet.waitForSyncedState();
      const snapshot = {
        shielded: await wallet.shielded.serializeState(),
        unshielded: await wallet.unshielded.serializeState(),
        dust: await wallet.dust.serializeState(),
      };
      logger.info(`SNAPSHOT TAKEN ${summarize(atSnapshot)}`);

      const live = await sendNightToReceiver('after the snapshot');
      // Precondition: the chain now holds something the snapshot does not, so the comparison below can fail.
      expect(live.unshielded.balances[NIGHT]).toBe(atSnapshot.unshielded.balances[NIGHT] - TRANSFER_AMOUNT);

      restored = await WalletFacade.init({
        configuration: makeConfiguration(),
        shielded: (config) => ShieldedWallet(config).restore(snapshot.shielded),
        unshielded: (config) => UnshieldedWallet(config).restore(snapshot.unshielded),
        dust: (config) => DustWallet(config).restore(snapshot.dust),
      });
      // Read before the restored wallet has synchronized anything, so what it reports can only come from the snapshot:
      // each wallet recorded the chain's version when it was serialized, and starts at that version rather than at the
      // lower bound of the V2 variant's range. Nothing the wallet later reads would correct a wrong start, because the
      // version it reads is the one it already holds.
      const atRestore = await rx.firstValueFrom(restored.state());
      expect(atRestore.protocolVersion).toEqual(atSnapshot.protocolVersion);

      await restored.start(seeds);

      const resumed = await stateWhere(
        'the restored wallet to sync on ledger-v9',
        restored,
        hasCrossedV9Fork,
        CROSSING_TIMEOUT_MS,
      );
      logger.info(`RESTORED ${summarize(resumed)}`);

      // `hasCrossedV9Fork` has already required it settled, synced and on ledger-v9; what is left is whether it caught up.
      expect(resumed.unshielded.balances).toEqual(live.unshielded.balances);
      expect(resumed.shielded.balances).toEqual(live.shielded.balances);
      expect(resumed.protocolVersion).toEqual(live.protocolVersion);
    },
    SPEND_TIMEOUT_MS + CROSSING_TIMEOUT_MS,
  );

  test(
    'stays synced on ledger-v9 while the chain moves on, and sees what arrives afterwards',
    async () => {
      // The crossing is proven the moment the wallet settles; this asks whether it goes on following the chain. The
      // wallet is left idle while ledger-v9 blocks accumulate, then must still be synced, still on the V2 variants with no
      // further crossing, and must see a transaction that did not exist until after the wait.
      await rx.firstValueFrom(rx.timer(QUIET_PERIOD_MS));

      const afterQuiet = await within(
        'the wallet to report itself synced after the quiet period',
        RESYNC_TIMEOUT_MS,
        wallet.waitForSyncedState(),
      );
      const { phases } = await rx.firstValueFrom(tracked);
      const settledOnV9 = phases.indexOf(phaseOf(v9State));
      logger.info(
        `AFTER QUIET PERIOD ${summarize(afterQuiet)}; phases since the crossing: ${phases.slice(settledOnV9).join('  ->  ')}`,
      );

      expect(afterQuiet.protocol._tag).toBe('Settled');
      expect(afterQuiet.activeProtocolVersion).toBeGreaterThanOrEqual(ProtocolVersion.V9NativeForkVersion);
      expect(settledOnV9).toBeGreaterThanOrEqual(0);
      expect(phases.slice(settledOnV9 + 1).filter((phase) => phase.startsWith('Crossing'))).toEqual([]);

      const nightBefore = afterQuiet.unshielded.balances[NIGHT];
      const afterTransfer = await sendNightToReceiver('after the quiet period');
      expect(afterTransfer.unshielded.balances[NIGHT]).toBe(nightBefore - TRANSFER_AMOUNT);
    },
    QUIET_PERIOD_MS + RESYNC_TIMEOUT_MS + SPEND_TIMEOUT_MS,
  );

  test(
    'enacts the ledger 9 to 10 hard fork through governance',
    async () => {
      // What the wallet holds the moment before, which is what it has to arrive on ledger-v10 holding: nothing it
      // does between here and settling on the far side moves any of it.
      preV10State = await wallet.waitForSyncedState();
      logger.info(`PRE-V10 ${summarize(preV10State)}`);

      v10Enactment = await fixture.enactFork('v10');
      logger.info(`V10 FORK ENACTED ${JSON.stringify(v10Enactment)}`);

      // Enacted from the runtime the v9 fork put in place, later on the same chain.
      expect(v10Enactment.oldSpecVersion).toBe(enactment.newSpecVersion);
      expect(v10Enactment.newSpecVersion).toBeGreaterThanOrEqual(Number(ProtocolVersion.V10NativeForkVersion));
      expect(v10Enactment.appliedAt).toBeGreaterThan(enactment.appliedAt);
    },
    15 * 60 * 1000,
  );

  test(
    'crosses the v10 fork and settles on the V3 variants',
    async () => {
      const observed = await rx.firstValueFrom(
        tracked.pipe(
          rx.filter(({ state }) => hasCrossedV10Fork(state)),
          rx.take(1),
          rx.timeout({ first: CROSSING_TIMEOUT_MS }),
        ),
      );
      v10State = observed.state!;
      const settledOnV9 = observed.phases.indexOf(phaseOf(v9State));
      const sinceV9 = observed.phases.slice(settledOnV9 + 1);
      logger.info(`V10 SETTLED ${summarize(v10State)}`);
      logger.info(`phase transitions since settling on ledger-v9: ${sinceV9.join('  ->  ')}`);

      expect(v10State.protocol._tag).toBe('Settled');
      expect(v10State.activeProtocolVersion).toBeGreaterThanOrEqual(ProtocolVersion.V10NativeForkVersion);
      // The version the new runtime reports, as at the v9 fork.
      expect(v10State.protocolVersion).toEqual(everyWalletAt(v10Enactment.newSpecVersion));
      expect(v10State.isSynced).toBe(true);

      // As at the v9 fork, each wallet learns of the change through its own synchronization, so the facade reports a
      // window in which they disagreed before it settles again.
      expect(settledOnV9).toBeGreaterThanOrEqual(0);
      expect(sinceV9.some((phase) => phase.startsWith('Crossing'))).toBe(true);
      expect(sinceV9.at(-1)).toBe(phaseOf(v10State));
    },
    CROSSING_TIMEOUT_MS + 60_000,
  );

  test(
    'the projections twin crosses the v10 fork onto the V3 projections sync',
    async () => {
      const observed = await rx.firstValueFrom(
        twinTracked.pipe(
          rx.filter(({ state }) => hasCrossedV10Fork(state)),
          rx.take(1),
          rx.timeout({ first: CROSSING_TIMEOUT_MS }),
        ),
      );
      const twinState = observed.state!;
      const eventsState = await wallet.waitForSyncedState();
      logger.info(`TWIN V10 SETTLED ${summarize(twinState)}`);
      logDustCounts('E ledger-v10', eventsState, twinState);

      expect(twinState.protocol._tag).toBe('Settled');
      expect(twinState.activeProtocolVersion).toBeGreaterThanOrEqual(ProtocolVersion.V10NativeForkVersion);
      expect(twinState.isSynced).toBe(true);
      // Nothing was spent since the twin last matched the wallet that syncs by events, so the hand-over lost nothing
      // only if it still holds the same coins.
      expect(dustLocalStateOf(eventsState.dust).utxos.length).toBeGreaterThan(0);
      expect(sameDustCoins(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust), new Date())).toBe(
        true,
      );
    },
    CROSSING_TIMEOUT_MS + 60_000,
  );

  test('carries its balances and its dust across the v10 fork', () => {
    const now = new Date();
    logger.info(
      `INFO dust: pre coins=${preV10State.dust.totalCoins.length} balance=${preV10State.dust.balance(now)};` +
        ` post coins=${v10State.dust.totalCoins.length} balance=${v10State.dust.balance(now)}`,
    );

    // Nothing left the wallet between the two readings, so everything it held on ledger-v9 is what it holds now.
    expect(v10State.unshielded.balances).toEqual(preV10State.unshielded.balances);
    expect(v10State.shielded.balances).toEqual(preV10State.shielded.balances);
    expect(dustLocalStateOf(v10State.dust).utxos.length).toBeGreaterThan(0);
    expect(sameDustCoins(dustLocalStateOf(preV10State.dust), dustLocalStateOf(v10State.dust), now)).toBe(true);
    // At least one NIGHT UTxO registered on ledger-v9, so the comparison is about a registration and not two empty or
    // all-unregistered records.
    expect(Object.values(nightRegistrationsOf(preV10State))).toContain(true);
    expect(nightRegistrationsOf(v10State)).toEqual(nightRegistrationsOf(preV10State));
    expect(v10State.lifecycle.filter(isAwaiting)).toStrictEqual([]);
  });

  test(
    'holds the dust tree roots the ledger-v10 indexer reports for a block it has synced to',
    async () => {
      // The dust the wallet carried across is the dust ledger-v10 dates fees against only if the chain's translated
      // dust trees are the ones the wallet holds: the wallet carried its trees as bytes, the chain translated its own.
      const reading = await dustRootsReading('ledger-v10');

      expect(reading.protocolVersion).toBe(v10Enactment.newSpecVersion);
      expect(reading.walletDustVersion).toBeGreaterThanOrEqual(ProtocolVersion.V10NativeForkVersion);
      // The indexer must report roots for the comparison to say anything: two absent roots agree vacuously.
      expect(reading.indexer.commitment).not.toBe('');
      expect(reading.indexer.generation).not.toBe('');
      expect(reading.wallet).toEqual(reading.indexer);
    },
    RESYNC_TIMEOUT_MS + 60_000,
  );

  test(
    'spends a carried unshielded coin after the v10 fork, proving at the ledger-v10 proof server',
    async () => {
      // No registration happens between the fork and this spend, so its fee is paid from dust the wallet carried
      // across and the chain translated.
      v10Receiver = await utils.initWalletWithSeed(V10_RECEIVER_SEED, fixture);
      const receiverBefore = await within(
        'the ledger-v10 receiver to sync across both forks',
        CROSSING_TIMEOUT_MS,
        v10Receiver.wallet.waitForSyncedState(),
      );
      expect(receiverBefore.unshielded.balances[NIGHT] ?? 0n).toBe(0n);

      const before = await wallet.waitForSyncedState();
      const nightBefore = before.unshielded.balances[NIGHT];
      const dustBefore = before.dust.balance(new Date());
      const carriedUtxos = new Set(preV10State.unshielded.availableCoins.map(({ utxo }) => utxoKey(utxo)));

      const recipe = await wallet.transferTransaction(
        [
          {
            type: 'unshielded',
            outputs: [
              {
                type: NIGHT,
                amount: TRANSFER_AMOUNT,
                receiverAddress: await v10Receiver.wallet.unshielded.getAddress(),
              },
            ],
          },
        ],
        { ttl: new Date(Date.now() + TTL_MS) },
      );
      expect(recipe.protocolVersion).toBe(versionAt(v10Enactment.newSpecVersion));
      const signed = await wallet.signRecipe(recipe, unshieldedKeystore.signDataAsync);
      const finalizedTx = await wallet.finalizeRecipe(signed);

      // The proof came back as ledger-v10's transaction, which is only true if the ledger-v10 backend produced it.
      const transaction = carried<ledgerV10.FinalizedTransaction>(finalizedTx);
      expect(transaction).toBeInstanceOf(ledgerV10.Transaction);
      const inputs = unshieldedInputsOf(transaction);
      logger.info(
        `V10 UNSHIELDED SPEND inputs: ${asJson(
          inputs.map((input) => ({
            utxo: utxoKey(input),
            value: input.value,
            type: input.type,
            carriedAcrossTheFork: carriedUtxos.has(utxoKey(input)),
          })),
        )}`,
      );
      // The wallet has not transacted since `preV10State`, so every NIGHT it spends here crossed the fork in its state.
      expect(inputs.length).toBeGreaterThan(0);
      expect(inputs.filter((input) => !carriedUtxos.has(utxoKey(input)))).toStrictEqual([]);

      const txId = await wallet.submitTransaction(finalizedTx);
      logger.info(`ledger-v10 unshielded transfer submitted: ${txId}`);

      const senderEntry = await within(
        'the ledger-v10 unshielded spend to be finalized for the sender',
        SPEND_TIMEOUT_MS,
        utils.waitForTxInHistory(transaction.transactionHash(), wallet, {
          ready: (entry: WalletEntry) => entry.unshielded !== undefined,
        }),
      );
      utils.expectSenderUnshieldedTxHistory(senderEntry);

      const afterUnshieldedSpend = await stateWhere(
        'the sender to settle after the ledger-v10 unshielded spend',
        wallet,
        (state) =>
          state.isSynced &&
          state.unshielded.pendingCoins.length === 0 &&
          !state.lifecycle.some(isAwaiting) &&
          state.unshielded.balances[NIGHT] !== nightBefore,
      );
      logger.info(`AFTER V10 UNSHIELDED SPEND ${summarize(afterUnshieldedSpend)}`);
      logger.info(`dust fees paid: ${dustBefore - afterUnshieldedSpend.dust.balance(new Date())}`);

      expect(afterUnshieldedSpend.unshielded.balances[NIGHT]).toBe(nightBefore - TRANSFER_AMOUNT);
      expect(afterUnshieldedSpend.lifecycle.filter(isAwaiting)).toStrictEqual([]);

      const receiverAfter = await stateWhere(
        'the ledger-v10 receiver to see the transferred Night',
        v10Receiver.wallet,
        (state) => state.isSynced && (state.unshielded.balances[NIGHT] ?? 0n) > 0n,
      );
      expect(receiverAfter.unshielded.balances[NIGHT]).toBe(TRANSFER_AMOUNT);
    },
    CROSSING_TIMEOUT_MS + 20 * 60 * 1000,
  );

  test(
    'spends a carried shielded coin after the v10 fork',
    async () => {
      // Coins that crossed both boundaries as bytes in a migrated local state: the spend only succeeds if their Merkle
      // paths still resolve against the tree ledger-v10 translated.
      const shieldedToken = ledgerV10.shieldedToken().raw;
      const before = await wallet.waitForSyncedState();
      const shieldedBefore = before.shielded.balances[shieldedToken];
      const carriedNonces = new Set(preV10State.shielded.availableCoins.map(({ coin }) => coin.nonce));
      expect(shieldedBefore).toBeGreaterThan(TRANSFER_AMOUNT);

      const receiverWallet = v10Receiver!.wallet;
      const receiverBefore = await receiverWallet.waitForSyncedState();
      expect(receiverBefore.shielded.balances[shieldedToken] ?? 0n).toBe(0n);

      const recipe = await wallet.transferTransaction(
        [
          {
            type: 'shielded',
            outputs: [
              {
                type: shieldedToken,
                amount: TRANSFER_AMOUNT,
                receiverAddress: await receiverWallet.shielded.getAddress(),
              },
            ],
          },
        ],
        { ttl: new Date(Date.now() + TTL_MS) },
      );
      const signed = await wallet.signRecipe(recipe, unshieldedKeystore.signDataAsync);
      const finalizedTx = await wallet.finalizeRecipe(signed);
      const transaction = carried<ledgerV10.FinalizedTransaction>(finalizedTx);
      expect(transaction).toBeInstanceOf(ledgerV10.Transaction);

      const txId = await wallet.submitTransaction(finalizedTx);
      logger.info(`ledger-v10 shielded transfer submitted: ${txId}`);

      const senderEntry = await within(
        'the ledger-v10 shielded spend to be finalized for the sender',
        SPEND_TIMEOUT_MS,
        utils.waitForTxInHistory(transaction.transactionHash(), wallet, {
          ready: (entry: WalletEntry) => entry.shielded !== undefined,
        }),
      );
      utils.expectSenderShieldedTxHistory(senderEntry);
      const spentCoins = senderEntry.shielded!.spentCoins;
      logger.info(
        `V10 SHIELDED SPEND inputs: ${asJson(
          spentCoins.map((coin) => ({
            nonce: coin.nonce,
            value: coin.value,
            type: coin.type,
            carriedAcrossTheFork: carriedNonces.has(coin.nonce),
          })),
        )}`,
      );
      // The unshielded spend before this one left the shielded coins alone, so every coin spent here crossed the fork.
      expect(spentCoins.length).toBeGreaterThan(0);
      expect(spentCoins.filter((coin) => !carriedNonces.has(coin.nonce))).toStrictEqual([]);

      const afterShieldedSpend = await stateWhere(
        'the sender to settle after the ledger-v10 shielded spend',
        wallet,
        (state) =>
          state.isSynced &&
          state.shielded.pendingCoins.length === 0 &&
          !state.lifecycle.some(isAwaiting) &&
          state.shielded.balances[shieldedToken] !== shieldedBefore,
      );
      logger.info(`AFTER V10 SHIELDED SPEND ${summarize(afterShieldedSpend)}`);

      expect(afterShieldedSpend.shielded.balances[shieldedToken]).toBe(shieldedBefore - TRANSFER_AMOUNT);
      expect(afterShieldedSpend.lifecycle.filter(isAwaiting)).toStrictEqual([]);

      const receiverAfter = await stateWhere(
        'the ledger-v10 receiver to see the transferred shielded token',
        receiverWallet,
        (state) => state.isSynced && (state.shielded.balances[shieldedToken] ?? 0n) > 0n,
      );
      expect(receiverAfter.shielded.balances[shieldedToken]).toBe(TRANSFER_AMOUNT);
    },
    20 * 60 * 1000,
  );

  test(
    'the projections twin sees the dust the ledger-v10 spends paid with',
    async () => {
      const eventsState = await wallet.waitForSyncedState();
      const twinState = await within('the projections twin to re-sync', DUST_TIMEOUT_MS, resyncTwin());
      logDustCounts('E after the ledger-v10 spends', eventsState, twinState);

      const now = new Date();
      expect(twinState.activeProtocolVersion).toBeGreaterThanOrEqual(ProtocolVersion.V10NativeForkVersion);
      expect(dustLocalStateOf(eventsState.dust).utxos.length).toBeGreaterThan(0);
      expect(sameDustCoins(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust), now)).toBe(true);
      expect(rootsEqual(dustLocalStateOf(eventsState.dust), dustLocalStateOf(twinState.dust))).toBe(true);
      expect(twinState.dust.balance(now)).toBe(eventsState.dust.balance(now));
    },
    DUST_TIMEOUT_MS + 60_000,
  );

  test(
    'follows the chain across the v10 fork from the snapshot it was restored from on ledger-v9',
    async () => {
      // The wallet restored from a V2 snapshot after the v9 fork has been following the chain since; it has to hand over
      // to the V3 variants itself and end up holding what the wallet that never stopped holds.
      const live = await wallet.waitForSyncedState();
      const holdsWhatLiveHolds = (state: FacadeState): boolean =>
        isDeepStrictEqual(state.unshielded.balances, live.unshielded.balances) &&
        isDeepStrictEqual(state.shielded.balances, live.shielded.balances);
      // It has been running all along, so a settled, synced state can predate the ledger-v10 spends by a block. Wait
      // for the first one holding what the live wallet holds, or take the last one reached before the deadline, so a
      // failure shows what it held instead.
      const followed = await rx.firstValueFrom(
        restored!.state().pipe(
          rx.filter((state: FacadeState) => hasCrossedV10Fork(state)),
          rx.takeUntil(rx.timer(CROSSING_TIMEOUT_MS)),
          rx.takeWhile((state) => !holdsWhatLiveHolds(state), true),
          rx.last(undefined, undefined),
        ),
      );
      expect(followed, 'the restored wallet never settled from the v10 fork').toBeDefined();
      logger.info(`RESTORED ON V10 ${summarize(followed!)}`);

      expect(followed!.protocolVersion).toEqual(live.protocolVersion);
      expect(followed!.unshielded.balances).toEqual(live.unshielded.balances);
      expect(followed!.shielded.balances).toEqual(live.shielded.balances);
    },
    CROSSING_TIMEOUT_MS + 60_000,
  );

  test('restores a V3 snapshot on the version it declares', async () => {
    const snapshot = await wallet.shielded.serializeState();
    const restoredV3 = ShieldedWallet(fixture.getWalletConfig()).tryRestore(snapshot);

    expect(Either.isRight(restoredV3)).toBe(true);
    if (Either.isRight(restoredV3)) {
      const first = await rx.firstValueFrom(restoredV3.right.state);
      await restoredV3.right.stop();
      expect(first.protocolVersion).toBe(v10State.protocolVersion.shielded);
    }
  });

  test(
    'resumes from a snapshot taken after the v10 fork and follows the chain past it',
    async () => {
      // The V3 variants' snapshots, all three, the way the V2 ones are taken after the v9 fork: snapshot a wallet that
      // has transacted on ledger-v10, move the chain on with something the snapshot cannot know about, and require the
      // restored wallet to start at the version it was saved at and then catch up with the live one.
      const atSnapshot = await wallet.waitForSyncedState();
      const snapshot = {
        shielded: await wallet.shielded.serializeState(),
        unshielded: await wallet.unshielded.serializeState(),
        dust: await wallet.dust.serializeState(),
      };
      logger.info(`V10 SNAPSHOT TAKEN ${summarize(atSnapshot)}`);

      const live = await sendNightToReceiver('after the ledger-v10 snapshot');
      // Precondition: the chain now holds something the snapshot does not, so the comparison below can fail.
      expect(live.unshielded.balances[NIGHT]).toBe(atSnapshot.unshielded.balances[NIGHT] - TRANSFER_AMOUNT);

      restoredOnV10 = await WalletFacade.init({
        configuration: makeConfiguration(),
        shielded: (config) => ShieldedWallet(config).restore(snapshot.shielded),
        unshielded: (config) => UnshieldedWallet(config).restore(snapshot.unshielded),
        dust: (config) => DustWallet(config).restore(snapshot.dust),
      });
      // Read before it has synchronized anything, so the version can only come from the snapshot.
      const atRestore = await rx.firstValueFrom(restoredOnV10.state());
      expect(atRestore.protocolVersion).toEqual(atSnapshot.protocolVersion);

      await restoredOnV10.start(seeds);

      const resumed = await stateWhere(
        'the wallet restored on ledger-v10 to sync',
        restoredOnV10,
        hasCrossedV10Fork,
        CROSSING_TIMEOUT_MS,
      );
      logger.info(`RESTORED FROM V10 SNAPSHOT ${summarize(resumed)}`);

      expect(resumed.unshielded.balances).toEqual(live.unshielded.balances);
      expect(resumed.shielded.balances).toEqual(live.shielded.balances);
      expect(resumed.protocolVersion).toEqual(live.protocolVersion);
    },
    SPEND_TIMEOUT_MS + CROSSING_TIMEOUT_MS,
  );

  test(
    'starts a new wallet that replays ledger-v8, ledger-v9 and ledger-v10 history and holds what the wallet that crossed holds',
    async () => {
      // How a wallet is restored from its seed on a live network that has crossed both forks: from genesis, handing
      // over twice on the way. Everything it ends up holding comes from the indexer's account of the whole chain,
      // not from a migrated state.
      fromGenesis = await utils.initWalletWithSeed(FUNDED_SEED, fixture);
      const synced = await stateWhere(
        'a wallet started from genesis to sync across both forks',
        fromGenesis.wallet,
        hasCrossedV10Fork,
        CROSSING_TIMEOUT_MS,
      );
      const live = await wallet.waitForSyncedState();
      const now = new Date();
      logger.info(`FROM GENESIS ${summarize(synced)}`);
      logDustCounts('F from genesis', live, synced);

      expect(synced.protocolVersion).toEqual(live.protocolVersion);
      expect(synced.unshielded.balances).toEqual(live.unshielded.balances);
      expect(synced.shielded.balances).toEqual(live.shielded.balances);
      expect(nightRegistrationsOf(synced)).toEqual(nightRegistrationsOf(live));
      expect(dustLocalStateOf(live.dust).utxos.length).toBeGreaterThan(0);
      expect(sameDustCoins(dustLocalStateOf(live.dust), dustLocalStateOf(synced.dust), now)).toBe(true);
      expect(rootsEqual(dustLocalStateOf(live.dust), dustLocalStateOf(synced.dust))).toBe(true);
      expect(synced.dust.balance(now)).toBe(live.dust.balance(now));
    },
    CROSSING_TIMEOUT_MS + 60_000,
  );

  test(
    'starts a new projections wallet after the v10 fork and holds the dust the wallet that crossed holds, spends ledger-v9 recorded included',
    async () => {
      // The ledger-v9 spends paid their fees with dust registered on ledger-v9. A wallet first syncing by projections
      // on ledger-v10 finds those coins in the generation tree and learns they are spent only from the spend events
      // ledger-v9 recorded, so it holds what the wallet that crossed holds only if it reads them.
      freshProjections = await utils.initWalletWithSeed(FUNDED_SEED, fixture, 'schnorr', {
        dustWallet: projectionsTwinDustWallet,
      });
      const synced = await stateWhere(
        'a new projections wallet to sync across both forks',
        freshProjections.wallet,
        hasCrossedV10Fork,
        CROSSING_TIMEOUT_MS,
      );
      const live = await wallet.waitForSyncedState();
      const now = new Date();
      logger.info(`FRESH PROJECTIONS ${summarize(synced)}`);
      logDustCounts('G fresh projections', live, synced);

      expect(dustLocalStateOf(live.dust).utxos.length).toBeGreaterThan(0);
      expect(sameDustCoins(dustLocalStateOf(live.dust), dustLocalStateOf(synced.dust), now)).toBe(true);
      expect(rootsEqual(dustLocalStateOf(live.dust), dustLocalStateOf(synced.dust))).toBe(true);
      expect(synced.dust.balance(now)).toBe(live.dust.balance(now));
    },
    CROSSING_TIMEOUT_MS + 60_000,
  );

  test(
    'stays synced on ledger-v10 while the chain moves on, and sees what arrives afterwards',
    async () => {
      await rx.firstValueFrom(rx.timer(QUIET_PERIOD_MS));

      const afterQuiet = await within(
        'the wallet to report itself synced after the quiet period on ledger-v10',
        RESYNC_TIMEOUT_MS,
        wallet.waitForSyncedState(),
      );
      const { phases } = await rx.firstValueFrom(tracked);
      const settledOnV10 = phases.indexOf(phaseOf(v10State));
      logger.info(
        `AFTER V10 QUIET PERIOD ${summarize(afterQuiet)}; phases since the crossing: ${phases.slice(settledOnV10).join('  ->  ')}`,
      );

      expect(afterQuiet.protocol._tag).toBe('Settled');
      expect(afterQuiet.activeProtocolVersion).toBeGreaterThanOrEqual(ProtocolVersion.V10NativeForkVersion);
      expect(settledOnV10).toBeGreaterThanOrEqual(0);
      expect(phases.slice(settledOnV10 + 1).filter((phase) => phase.startsWith('Crossing'))).toEqual([]);

      const nightBefore = afterQuiet.unshielded.balances[NIGHT];
      const afterTransfer = await sendNightToReceiver('after the quiet period on ledger-v10');
      expect(afterTransfer.unshielded.balances[NIGHT]).toBe(nightBefore - TRANSFER_AMOUNT);
    },
    QUIET_PERIOD_MS + RESYNC_TIMEOUT_MS + SPEND_TIMEOUT_MS,
  );
});
