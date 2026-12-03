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
  DustLocalState,
  DustSecretKey,
  dustFirstNonce,
  dustNullifier,
  LedgerParameters,
} from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { DustAddress } from '@midnightntwrk/wallet-sdk-address-format';
import {
  BlockHash,
  DustLedgerEvents,
  DustNullifierTransactions,
  TransactionBlockHeight,
} from '@midnightntwrk/wallet-sdk-indexer-client';
import type {
  BlockHashQuery,
  BlockHashQueryVariables,
  DustLedgerEventsSubscription,
  DustLedgerEventsSubscriptionVariables,
  DustNullifierTransactionsSubscriptionVariables,
  TransactionBlockHeightQuery,
  TransactionBlockHeightQueryVariables,
} from '@midnightntwrk/wallet-sdk-indexer-client';
import { QueryClient, SubscriptionClient } from '@midnightntwrk/wallet-sdk-indexer-client/effect';
import { type ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { Cause, Chunk, Effect, Either, Exit, HashMap, Logger, Option, Stream } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildDustSpend, type DustSpend, fixtureSecretKey } from './dustEvents.js';
import { CoreWallet, PublicKey } from '../CoreWallet.js';
import {
  createDustUtxoUpdates,
  doEventlessSync,
  type IndexerSyncService,
  makeDefaultSyncService,
  makeEventLessSyncCapability,
  makeIndexerSyncService,
  nullifierPhaseAppliedIndex,
  nullifierPhaseProgress,
} from '../Sync.js';
import {
  type BlockData,
  type CollapsedMerkleTree,
  type DustGenerationsSubscription,
  type DustNullifierTransactionsSubscription,
  type DustProjectionsUpdate,
  type NewDustGeneration,
  DustGenerationsSyncUpdate,
  type NullifierRegularTransaction,
  type DustSpendProcessedEvent,
  DustUtxoMap,
  ProgressUpdate,
  StateUpdate,
} from '../SyncSchema.js';
import { leBigintToHex } from '../Utils.js';
import { makeDefaultV2SerializationCapability } from '../Serialization.js';
import { LATER_FIELD, laterFieldIn, storedByLaterRelease } from '../../test/laterReleaseField.js';

const networkId = NetworkId.NetworkId.Undeployed;

/**
 * The projections capability takes an activation range like every other sync capability, but has nothing to apply it to
 * — see the note on `makeEventLessSyncCapability`. A full span is passed here so these tests keep asserting what they
 * always asserted.
 */
const fullSpan = ProtocolVersion.makeRange(ProtocolVersion.MinSupportedVersion, ProtocolVersion.MaxSupportedVersion);
/**
 * The version a ledger-v9 block reports itself at. Nothing on the projections path reads it, but `BlockData` carries
 * it.
 */
const V9_NATIVE = 2_000_000;
const dustParameters = LedgerParameters.initialParameters().dust;
const seedHex = '0000000000000000000000000000000000000000000000000000000000000001';

describe('V2 dust wallet subscription', () => {
  describe('initial subscription cursor', () => {
    // Open one subscription against a recording stub and return the variables it was opened with. The
    // stub yields nothing, so the surrounding pipeline drains immediately.
    const cursorFor = async (
      state: CoreWallet,
      secretKey: DustSecretKey,
    ): Promise<DustLedgerEventsSubscriptionVariables | undefined> => {
      const recorded: { value?: DustLedgerEventsSubscriptionVariables } = {};
      const recordingFn = (variables: DustLedgerEventsSubscriptionVariables) => {
        recorded.value = variables;
        return Stream.empty as Stream.Stream<
          DustLedgerEventsSubscription,
          ClientError | ServerError,
          SubscriptionClient
        >;
      };

      const syncService = makeDefaultSyncService({
        indexerClientConnection: {
          indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
          indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
        },
        networkId,
      });

      await syncService
        .updates(state, secretKey)
        .pipe(
          Stream.runDrain,
          Effect.provideService(DustLedgerEvents.tag, recordingFn),
          Effect.scoped,
          Effect.runPromise,
        );

      return recorded.value;
    };

    it('omits the id (null) for a fresh wallet so the indexer streams from the very start', async () => {
      const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
      const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);

      const variables = await cursorFor(state, secretKey);

      expect(variables).toEqual({ id: null });
    });

    it('requests one below the applied index for a restored wallet so the boundary event is re-delivered', async () => {
      const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
      const state = CoreWallet.updateProgress(CoreWallet.initEmpty(dustParameters, secretKey, networkId), {
        appliedIndex: 5n,
      });

      const variables = await cursorFor(state, secretKey);

      expect(variables).toEqual({ id: 4 });
    });
  });
});

describe('V2 projections sync capability', () => {
  const projectionUpdate = (
    timestamp: Date,
    dustCommitmentMerkleTreeRoot = '00',
    dustGenerationMerkleTreeRoot = '00',
  ) =>
    StateUpdate({
      dustGenerations: {
        rawUpdates: [],
        newGenerations: [],
        generationDtimeUpdates: [],
      },
      newUtxos: DustUtxoMap.create([]),
      spentUtxos: DustUtxoMap.create([]),
      collapsedCommitments: [],
      latestBlock: {
        height: 1,
        hash: '00'.repeat(32),
        protocolVersion: 0,
        ledgerParameters: LedgerParameters.initialParameters(),
        timestamp,
        zswapEndIndex: 0,
        dustCommitmentEndIndex: 0,
        dustGenerationEndIndex: 0,
        dustCommitmentMerkleTreeRoot,
        dustGenerationMerkleTreeRoot,
      },
    });

  it('updates sync time on a fresh state without mutating the input state', () => {
    const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
    const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const serializedInput = state.state.serialize();
    const inputSyncTime = state.state.syncTime;
    const timestamp = new Date('2026-07-14T10:00:00.000Z');

    const [updatedState, result] = makeEventLessSyncCapability().applyUpdate(
      state,
      projectionUpdate(timestamp),
      fullSpan,
    );

    expect(updatedState.state).not.toBe(state.state);
    expect(updatedState.state.syncTime).toEqual(timestamp);
    expect(updatedState.progress.highestIndex).toBe(1n);
    expect(result.changes).toEqual([]);
    expect(state.state.syncTime).toEqual(inputSyncTime);
    expect(state.state.serialize()).toEqual(serializedInput);
  });

  it('does not annotate a protocol version, because a projections update carries none', () => {
    // Documents a real gap rather than hiding it. The projections wire format has no per-item protocol version — a
    // projections update is a folded snapshot, not a run of version-tagged timeline items — so this capability takes an
    // activation range it cannot act on. A wallet syncing this way never hands over at a fork. Closing that needs a
    // version on the projections format; until then this test is what keeps the gap visible.
    const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
    const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const narrowRange = ProtocolVersion.makeRange(
      ProtocolVersion.MinSupportedVersion,
      ProtocolVersion.ProtocolVersion(1n),
    );

    const [updatedState, result] = makeEventLessSyncCapability().applyUpdate(
      state,
      projectionUpdate(new Date('2026-07-14T10:00:00.000Z')),
      narrowRange,
    );

    // Applied in full despite the range being as narrow as it can be, and the version left exactly where it was.
    expect(updatedState.progress.highestIndex).toBe(1n);
    expect(updatedState.protocolVersion).toBe(state.protocolVersion);
    expect(result.protocolVersion).toBe(Number(state.protocolVersion));
  });

  it('does not mutate or advance the input state when root validation fails', () => {
    const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
    const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const serializedInput = state.state.serialize();
    const inputSyncTime = state.state.syncTime;
    const inputProgress = state.progress;
    const timestamp = new Date('2026-07-14T10:00:00.000Z');

    expect(() =>
      makeEventLessSyncCapability().applyUpdate(
        state,
        projectionUpdate(timestamp, 'unexpected-commitment-root'),
        fullSpan,
      ),
    ).toThrow('Root hashes don`t match');

    expect(state.state.syncTime).toEqual(inputSyncTime);
    expect(state.state.serialize()).toEqual(serializedInput);
    expect(state.progress).toBe(inputProgress);
  });
});

describe('V2 projections sync of pending Dust', () => {
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const created = new Date(1_000_000_000);
  const secondsAfterCreation = (seconds: number): Date => new Date(created.getTime() + seconds * 1000);

  // An own coin created with no value whose backing Night was spent 100 s later: it generates for 100 s, then decays
  // back to nothing over the same span, so it is worth nothing 200 s after creation.
  const backingNight = 'aa'.repeat(32);
  const decayingQdo = {
    initialValue: 0n,
    owner: secretKey.publicKey,
    nonce: dustFirstNonce(backingNight, secretKey.publicKey),
    seq: 0,
    ctime: created,
    backingNight,
    mtIndex: 0n,
  };
  const decaying: NewDustGeneration = {
    dustNullifier: dustNullifier(decayingQdo, secretKey),
    genInfo: {
      value: 5_000_000_000_000n,
      owner: secretKey.publicKey,
      nonce: backingNight,
      dtime: secondsAfterCreation(100),
    },
    generationMtIndex: 0,
    qdo: decayingQdo,
    transactionId: 7,
    transactionHash: 'cd'.repeat(32),
  };

  const syncedWallet = (): CoreWallet => {
    const utxos = DustUtxoMap.create([decaying]);
    const withUtxos = CoreWallet.applyNewDustUtxos(CoreWallet.initEmpty(dustParameters, secretKey, networkId), utxos);
    return CoreWallet.applyDustGenerations(CoreWallet.applyDustCommitments(withUtxos, utxos, []), [], [decaying], []);
  };

  const rootHex = (root: bigint | undefined): string => (root !== undefined ? leBigintToHex(root) : '');

  // A projections update that adds and spends nothing, at `timestamp`, carrying the roots the wallet already holds.
  const emptyUpdateAt = (wallet: CoreWallet, timestamp: Date) =>
    StateUpdate({
      dustGenerations: { rawUpdates: [], newGenerations: [], generationDtimeUpdates: [] },
      newUtxos: DustUtxoMap.create([]),
      spentUtxos: DustUtxoMap.create([]),
      collapsedCommitments: [],
      latestBlock: {
        height: 2,
        hash: '00'.repeat(32),
        protocolVersion: V9_NATIVE,
        ledgerParameters: LedgerParameters.initialParameters(),
        timestamp,
        zswapEndIndex: 0,
        dustCommitmentEndIndex: 1,
        dustGenerationEndIndex: 1,
        dustCommitmentMerkleTreeRoot: rootHex(wallet.state.commitmentTreeRoot()),
        dustGenerationMerkleTreeRoot: rootHex(wallet.state.generatingTreeRoot()),
      },
    });

  it('should stop counting a pending coin once the ledger drops it as worth nothing, so a decayed coin does not stay pending for good', () => {
    const spendTime = secondsAfterCreation(150);
    const [, spent] = CoreWallet.spendCoins(syncedWallet(), secretKey, [{ token: decaying.qdo, value: 1n }], spendTime);
    // Well past the point the coin is worth nothing, and still inside the lock taken at `spendTime`.
    const afterDecay = secondsAfterCreation(400);

    expect(spent.pendingDust.map(({ coin }) => coin.nonce)).toEqual([decaying.qdo.nonce]);
    const lockEnd = new Date(spendTime.getTime() + Number(dustParameters.dustGracePeriodSeconds) * 1000);
    expect(afterDecay.getTime()).toBeLessThan(lockEnd.getTime());

    const [synced] = makeEventLessSyncCapability().applyUpdate(spent, emptyUpdateAt(spent, afterDecay), fullSpan);

    // The ledger has dropped the coin from the state as worth nothing, so nothing is left for it to be pending against:
    // a locked coin comes back among the utxos once its lock ends, and this one does not.
    expect(synced.state.processTtls(lockEnd).utxos).toEqual([]);
    expect(synced.state.utxos).toEqual([]);
    expect(synced.state.walletBalance(afterDecay)).toBe(0n);
    expect(synced.pendingDust).toEqual([]);
  });

  describe('a coin that keeps its value', () => {
    // An own coin created with no value whose backing Night is never spent: it keeps generating, so it never decays.
    const generatingNight = 'bb'.repeat(32);
    const generatingQdo = {
      initialValue: 0n,
      owner: secretKey.publicKey,
      nonce: dustFirstNonce(generatingNight, secretKey.publicKey),
      seq: 0,
      ctime: created,
      backingNight: generatingNight,
      mtIndex: 0n,
    };
    const generating: NewDustGeneration = {
      dustNullifier: dustNullifier(generatingQdo, secretKey),
      genInfo: { value: 5_000_000_000_000n, owner: secretKey.publicKey, nonce: generatingNight, dtime: undefined },
      generationMtIndex: 0,
      qdo: generatingQdo,
      transactionId: 7,
      transactionHash: 'cd'.repeat(32),
    };

    const syncedGeneratingWallet = (): CoreWallet => {
      const utxos = DustUtxoMap.create([generating]);
      const withUtxos = CoreWallet.applyNewDustUtxos(CoreWallet.initEmpty(dustParameters, secretKey, networkId), utxos);
      return CoreWallet.applyDustGenerations(
        CoreWallet.applyDustCommitments(withUtxos, utxos, []),
        [],
        [generating],
        [],
      );
    };

    const spendTime = secondsAfterCreation(150);
    const lockEnd = new Date(spendTime.getTime() + Number(dustParameters.dustGracePeriodSeconds) * 1000);
    const spentGenerating = (): CoreWallet =>
      CoreWallet.spendCoins(syncedGeneratingWallet(), secretKey, [{ token: generating.qdo, value: 1n }], spendTime)[1];

    it('should stop counting a pending coin once its lock runs out, so a coin back among the utxos is not also pending', () => {
      const spent = spentGenerating();
      expect(spent.pendingDust.map(({ coin }) => coin.nonce)).toEqual([generating.qdo.nonce]);
      expect(spent.state.utxos).toEqual([]);

      const [synced] = makeEventLessSyncCapability().applyUpdate(spent, emptyUpdateAt(spent, lockEnd), fullSpan);

      expect(synced.state.utxos.map((utxo) => utxo.nonce)).toEqual([generating.qdo.nonce]);
      expect(synced.pendingDust).toEqual([]);
    });

    it('should keep a coin pending while its lock holds and it still has value, because the transaction that spent it may yet land', () => {
      const spent = spentGenerating();
      const withinLock = new Date(lockEnd.getTime() - 1000);
      expect(withinLock.getTime()).toBeGreaterThan(spendTime.getTime());

      const [synced] = makeEventLessSyncCapability().applyUpdate(spent, emptyUpdateAt(spent, withinLock), fullSpan);

      expect(synced.state.utxos).toEqual([]);
      expect(synced.state.walletBalance(withinLock)).toBe(0n);
      expect(synced.pendingDust.map(({ coin }) => coin.nonce)).toEqual([generating.qdo.nonce]);
    });
  });
});

describe('V2 projections sync of Dust behind the commitment frontier', () => {
  // The commitment tree's first free index is the wallet's record of how far it has applied the chain. A coin whose
  // commitment sits behind it is taken to be one the wallet has already accounted for — still held, or since spent —
  // so an update that hands such a coin back carries nothing new, and must change nothing. That is an assumption: the
  // wallet keeps no record of a coin it does not hold, so it cannot tell a spent coin from one it never knew. The pass
  // that finds such a coin therefore says so in a warning, where one the wallet never held would otherwise go unseen.
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const ownAddress = new DustAddress(PublicKey.fromSecretKey(secretKey).publicKey).hexString;

  // An own coin at `index` in both trees, whose backing Night is never spent, so it keeps its value.
  const ownCoin = (backingNightByte: string, index: number): NewDustGeneration => {
    const backingNight = backingNightByte.repeat(32);
    const qdo = {
      initialValue: 1_000_000_000n,
      owner: secretKey.publicKey,
      nonce: dustFirstNonce(backingNight, secretKey.publicKey),
      seq: 0,
      ctime: new Date(1_000_000),
      backingNight,
      mtIndex: BigInt(index),
    };
    return {
      dustNullifier: dustNullifier(qdo, secretKey),
      genInfo: { value: 5_000_000_000n, owner: secretKey.publicKey, nonce: backingNight, dtime: undefined },
      generationMtIndex: index,
      qdo,
      transactionId: 7,
      transactionHash: 'cd'.repeat(32),
    };
  };

  const first = ownCoin('ab', 0);
  const second = ownCoin('ba', 1);
  // The coin the chain adds next, once both of those are applied.
  const third = ownCoin('cc', 2);

  // A wallet whose trees have applied `inTree`, and which holds `held` of them as its own coins.
  const walletTracking = (held: NewDustGeneration[], inTree: NewDustGeneration[] = held): CoreWallet => {
    const withHeld = CoreWallet.applyNewDustUtxos(
      CoreWallet.initEmpty(dustParameters, secretKey, networkId),
      DustUtxoMap.create(held),
    );
    const withCommitments = CoreWallet.applyDustCommitments(withHeld, DustUtxoMap.create(inTree), []);
    return CoreWallet.applyDustGenerations(withCommitments, [], inTree, []);
  };

  // A wallet that has applied both coins, so its commitment tree's first free index is 2.
  const syncedWallet = (): CoreWallet => walletTracking([first, second]);

  const rootHex = (root: bigint | undefined): string => (root !== undefined ? leBigintToHex(root) : '');

  // The block of a chain whose Dust trees stand where `chain`'s do.
  const blockOf = (chain: CoreWallet): BlockData => ({
    height: 2,
    hash: '00'.repeat(32),
    protocolVersion: V9_NATIVE,
    ledgerParameters: LedgerParameters.initialParameters(),
    timestamp: new Date(2_000_000),
    zswapEndIndex: 0,
    dustCommitmentEndIndex: Number(chain.state.commitmentTreeFirstFree),
    dustGenerationEndIndex: Number(chain.state.generatingTreeFirstFree),
    dustCommitmentMerkleTreeRoot: rootHex(chain.state.commitmentTreeRoot()),
    dustGenerationMerkleTreeRoot: rootHex(chain.state.generatingTreeRoot()),
  });

  // A projections update at `chain`'s block, handing `coins` over as newly found and `generations` as new.
  const updateAt = (chain: CoreWallet, coins: NewDustGeneration[], generations: NewDustGeneration[] = []) =>
    StateUpdate({
      dustGenerations: { rawUpdates: [], newGenerations: generations, generationDtimeUpdates: [] },
      newUtxos: DustUtxoMap.create(coins),
      spentUtxos: DustUtxoMap.create([]),
      collapsedCommitments: [],
      latestBlock: blockOf(chain),
    });

  // A projections update at the block the wallet is already level with, handing `coins` back as newly found.
  const updateHandingBack = (wallet: CoreWallet, coins: NewDustGeneration[]) => updateAt(wallet, coins);

  const backingNightsOf = (wallet: CoreWallet): readonly string[] =>
    wallet.state.utxos.map((utxo) => utxo.backingNight).toSorted();

  // What the indexer reports for `coin` when it lists it as a generation at `generationMtIndex`.
  const registrationOf = (coin: NewDustGeneration, generationMtIndex: number): DustGenerationsSubscription => ({
    __typename: 'DustGenerationsItem',
    commitmentMtIndex: Number(coin.qdo.mtIndex),
    generationMtIndex,
    owner: ownAddress,
    value: coin.genInfo.value.toString(),
    initialValue: coin.qdo.initialValue.toString(),
    backingNight: coin.qdo.backingNight,
    ctime: coin.qdo.ctime,
    transactionId: coin.transactionId,
    transactionHash: coin.transactionHash,
    collapsedMerkleTree: null,
  });

  const notCalled = (name: string) => (): never => {
    throw new Error(`${name} must not be called in this scenario`);
  };

  /** Runs one projections pass on `wallet` against a chain at `block` listing `registrations`; returns its warnings. */
  const warningsOfPass = async (
    wallet: CoreWallet,
    block: BlockData,
    registrations: DustGenerationsSubscription[],
  ): Promise<readonly string[]> => {
    const logged: Array<{ readonly level: string; readonly message: string }> = [];
    const recordingLogger = Logger.make(({ logLevel, message }) => {
      logged.push({ level: logLevel.label, message: Array.isArray(message) ? message.join(' ') : String(message) });
    });

    const indexerSyncService: IndexerSyncService = {
      blockData: () => Effect.succeed(block),
      subscribeDustGenerations: () => Stream.fromIterable(registrations),
      // No coin of this wallet has been spent.
      subscribeDustNullifierTransactions: () => Stream.empty,
      // Never reached: every commitment the wallet has yet to apply is one of the coins the pass finds.
      dustCommitmentMerkleTreeUpdate: notCalled('dustCommitmentMerkleTreeUpdate'),
      connectionLayer: notCalled('connectionLayer'),
      subscribeWallet: notCalled('subscribeWallet'),
      queryClient: notCalled('queryClient'),
    };

    await doEventlessSync(wallet, secretKey, 7, indexerSyncService).pipe(
      Stream.runDrain,
      Effect.provideService(QueryClient, { query: notCalled('QueryClient.query') }),
      Effect.provideService(SubscriptionClient, {
        subscribe: notCalled('SubscriptionClient.subscribe'),
        subscribeWithBackpressure: notCalled('SubscriptionClient.subscribeWithBackpressure'),
      }),
      Effect.provide(Logger.replace(Logger.defaultLogger, recordingLogger)),
      Effect.scoped,
      Effect.runPromise,
    );

    return logged.filter(({ level }) => level === 'WARN').map(({ message }) => message);
  };

  it('should change nothing when an update hands back coins the wallet already applied, so a pass that finds them again does not stop the wallet synchronizing', () => {
    const wallet = syncedWallet();
    expect(wallet.state.commitmentTreeFirstFree).toBe(2n);

    const [synced, { changes }] = makeEventLessSyncCapability().applyUpdate(
      wallet,
      updateHandingBack(wallet, [first, second]),
      fullSpan,
    );

    expect(synced.state.commitmentTreeFirstFree).toBe(2n);
    expect(backingNightsOf(synced)).toEqual([first.qdo.backingNight, second.qdo.backingNight]);
    // Reported once, when they were first applied: a second report would record the same receipt twice.
    expect(changes).toEqual([]);
  });

  it('should not bring back a coin the chain has spent when an update hands it back, because the wallet stopped holding it when it applied the spend', () => {
    const wallet = CoreWallet.applySpentNullifiers(syncedWallet(), [first.dustNullifier]);
    expect(backingNightsOf(wallet)).toEqual([second.qdo.backingNight]);

    const [synced] = makeEventLessSyncCapability().applyUpdate(wallet, updateHandingBack(wallet, [first]), fullSpan);

    expect(backingNightsOf(synced)).toEqual([second.qdo.backingNight]);
  });

  it('should apply a new coin at exactly the first free index and report it once, because that index is the next one the chain fills and not one the wallet has applied', () => {
    const wallet = syncedWallet();
    expect(wallet.state.commitmentTreeFirstFree).toBe(2n);

    const [synced, { changes }] = makeEventLessSyncCapability().applyUpdate(
      wallet,
      updateAt(walletTracking([first, second, third]), [third], [third]),
      fullSpan,
    );

    expect(synced.state.commitmentTreeFirstFree).toBe(3n);
    expect(backingNightsOf(synced)).toEqual([first.qdo.backingNight, second.qdo.backingNight, third.qdo.backingNight]);
    expect(changes.map(({ receivedUtxos }) => receivedUtxos.map((utxo) => utxo.backingNight))).toEqual([
      [third.qdo.backingNight],
    ]);
  });

  it('should warn which coins a pass found behind the first free index, and whether the wallet holds each, so a coin left out of the update that the wallet never held does not go unseen', async () => {
    // The trees have applied both coins, but the wallet holds only `first`.
    const wallet = walletTracking([first], [first, second]);
    expect(wallet.state.commitmentTreeFirstFree).toBe(2n);

    // The chain has added `third`, and lists `first` and `second` again as generations the wallet has yet to apply.
    const block = { ...blockOf(walletTracking([first, second, third])), dustGenerationEndIndex: 5 };
    const warnings = await warningsOfPass(wallet, block, [
      registrationOf(first, 2),
      registrationOf(second, 3),
      registrationOf(third, 4),
    ]);

    expect(warnings).toEqual([
      'Projections sync found Dust behind the first free commitment index 2, which is not applied again: held at [0], not held at [1]',
    ]);
  });

  it('should not warn when every coin a pass finds is at or past the first free index, so the warning only appears when a coin was left out', async () => {
    const warnings = await warningsOfPass(syncedWallet(), blockOf(walletTracking([first, second, third])), [
      registrationOf(third, 2),
    ]);

    expect(warnings).toEqual([]);
  });
});

describe('V2 projections nullifier subscription', () => {
  const ledgerParametersHex = Buffer.from(LedgerParameters.initialParameters().serialize()).toString('hex');

  const wireRecord = (nullifierLeBytes: string) => ({
    nullifierLeBytes,
    commitmentLeBytes: '00'.repeat(32),
    transactionId: 1,
    transactionHash: 'ff'.repeat(32),
    blockHeight: 10,
    blockHash: 'ee'.repeat(32),
    transaction: {
      __typename: 'SystemTransaction',
      block: { protocolVersion: 0, ledgerParameters: ledgerParametersHex },
    } as const,
  });

  it('keeps exact matches in fixed-width LE form, including nullifiers with a zero top byte', async () => {
    // topByteSet survives minimal-length (SCALE) encoding unchanged; topByteZero loses its final byte there,
    // while the indexer always reports the fixed 32-byte little-endian form.
    const topByteSet = (0x44n << 248n) | 0x12n;
    const topByteZero = (1n << 240n) | 0x0cn;
    const topByteSetHex = '12' + '00'.repeat(30) + '44';
    const topByteZeroHex = '0c' + '00'.repeat(29) + '01' + '00';
    const decoyHex = '12' + 'ff'.repeat(30) + '44'; // anonymity-set member sharing topByteSet's prefix

    const recorded: { value?: DustNullifierTransactionsSubscriptionVariables } = {};
    const stub = (variables: DustNullifierTransactionsSubscriptionVariables) => {
      recorded.value = variables;
      return Stream.fromIterable(
        [topByteSetHex, decoyHex, topByteZeroHex].map((hex) => ({ dustNullifierTransactions: wireRecord(hex) })),
      );
    };

    const service = makeIndexerSyncService({
      indexerClientConnection: {
        indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
        indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
      },
      networkId,
    });

    const records = await service
      .subscribeDustNullifierTransactions([topByteSet, topByteZero], 100, 2, 37)
      .pipe(
        Stream.runCollect,
        Effect.map(Chunk.toArray),
        Effect.provideService(DustNullifierTransactions.tag, stub),
        Effect.provide(service.connectionLayer()),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(records.map((r) => r.nullifierLeBytes)).toEqual([topByteSetHex, topByteZeroHex]);
    expect(recorded.value?.fromBlock).toBe(37);
    expect(recorded.value?.toBlock).toBe(100);
    expect(recorded.value?.nullifierLeBytesPrefixes).toHaveLength(2);
    expect(recorded.value?.nullifierLeBytesPrefixes).toEqual(expect.arrayContaining(['12', '0c']));
  });

  it('should search from block 0 when no start is given, so a caller written before the parameter keeps its behaviour', async () => {
    const recorded: { value?: DustNullifierTransactionsSubscriptionVariables } = {};
    const stub = (variables: DustNullifierTransactionsSubscriptionVariables) => {
      recorded.value = variables;
      return Stream.empty;
    };

    const service = makeIndexerSyncService({
      indexerClientConnection: {
        indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
        indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
      },
      networkId,
    });

    await service
      .subscribeDustNullifierTransactions([0x12n], 100, 2)
      .pipe(
        Stream.runDrain,
        Effect.provideService(DustNullifierTransactions.tag, stub),
        Effect.provide(service.connectionLayer()),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(recorded.value?.fromBlock).toBe(0);
  });

  describe('transaction block height', () => {
    const service = makeIndexerSyncService({
      indexerClientConnection: {
        indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
        indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
      },
      networkId,
    });

    const heightServing = (
      transactions: TransactionBlockHeightQuery['transactions'],
      recorded: TransactionBlockHeightQueryVariables[],
    ) => {
      expect(service.transactionBlockHeight).toBeDefined();
      return service.transactionBlockHeight!('41'.repeat(32)).pipe(
        Effect.provideService(TransactionBlockHeight.tag, (variables: TransactionBlockHeightQueryVariables) => {
          recorded.push(variables);
          return Effect.succeed({ transactions });
        }),
        Effect.provide(service.queryClient()),
        Effect.scoped,
        Effect.runPromise,
      );
    };

    it('should ask the indexer for the transaction by its hash and return the height of its block', async () => {
      const recorded: TransactionBlockHeightQueryVariables[] = [];

      expect(await heightServing([{ block: { height: 120_000 } }], recorded)).toEqual(Option.some(120_000));
      expect(recorded).toEqual([{ transactionHash: '41'.repeat(32) }]);
    });

    it('should return none when the indexer has no transaction with that hash, so the caller falls back to a safe start', async () => {
      expect(await heightServing([], [])).toEqual(Option.none());
    });
  });

  it("drops a foreign malformed transaction without letting it break this wallet's sync", async () => {
    const walletNullifier = 0x12n;
    const walletNullifierHex = '12' + '00'.repeat(31);
    const foreignNullifierHex = '12' + 'ff'.repeat(31);
    const malformedForeignRecord = {
      ...wireRecord(foreignNullifierHex),
      transaction: {
        __typename: 'SystemTransaction',
        block: { protocolVersion: 0, ledgerParameters: 'not-hex' },
      } as const,
    };
    const stub = (_variables: DustNullifierTransactionsSubscriptionVariables) =>
      Stream.fromIterable([
        { dustNullifierTransactions: wireRecord(walletNullifierHex) },
        { dustNullifierTransactions: malformedForeignRecord },
      ]);

    const service = makeIndexerSyncService({
      indexerClientConnection: {
        indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
        indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
      },
      networkId,
    });

    const records = await service
      .subscribeDustNullifierTransactions([walletNullifier], 100, 1)
      .pipe(
        Stream.runCollect,
        Effect.map(Chunk.toArray),
        Effect.provideService(DustNullifierTransactions.tag, stub),
        Effect.provide(service.connectionLayer()),
        Effect.scoped,
        Effect.runPromise,
      );

    expect(records.map((record) => record.nullifierLeBytes)).toEqual([walletNullifierHex]);
  });
});

describe('V2 projections blockData', () => {
  it('fails with a typed WalletError (not a defect) when the indexer returns no block', async () => {
    // Cold indexer / reorg: the indexer resolves the query but with `block: null`. This is an EXPECTED
    // condition and must surface as a typed FAILURE in the error channel, never as a defect (die) that
    // bypasses catchAll and crashes the wallet. A synchronous `throw` inside the flatMap callback is
    // captured by Effect as a defect; the fix must place the error in the typed channel via Effect.fail.
    const noBlock: BlockHashQuery = { block: null };
    // Hand-written stub (no vi.fn / vi.mock): the query tag is (variables) => Effect<BlockHashQuery>.
    const stub = (_variables: BlockHashQueryVariables): Effect.Effect<BlockHashQuery> => Effect.succeed(noBlock);

    const service = makeIndexerSyncService({
      indexerClientConnection: {
        indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
        indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
      },
      networkId,
    });

    const exit = await service
      .blockData(undefined)
      .pipe(
        Effect.provideService(BlockHash.tag, stub),
        Effect.provide(service.queryClient()),
        Effect.scoped,
        Effect.runPromiseExit,
      );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      // Must be a typed failure, NOT a defect: with the current synchronous `throw` this is a die and both
      // assertions below fail (RED). After the throw -> Effect.fail fix it is a typed failure (GREEN).
      expect(Cause.isDie(exit.cause)).toBe(false);
      const failure = Cause.failureOption(exit.cause);
      expect(Option.isSome(failure)).toBe(true);
      if (Option.isSome(failure)) {
        expect(failure.value._tag).toBe('Wallet.Other');
        expect(failure.value.message).toBe('Unable to fetch block data');
        expect(failure.value.cause).toBeUndefined();
      }
    }
  });

  it('wraps a transport failure as an unexpected WalletError with the original cause', async () => {
    const transportError = new ServerError({ message: 'indexer unavailable' });
    const stub = (_variables: BlockHashQueryVariables): Effect.Effect<BlockHashQuery, ServerError> =>
      Effect.fail(transportError);

    const service = makeIndexerSyncService({
      indexerClientConnection: {
        indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
        indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
      },
      networkId,
    });

    const exit = await service
      .blockData(undefined)
      .pipe(
        Effect.provideService(BlockHash.tag, stub),
        Effect.provide(service.queryClient()),
        Effect.scoped,
        Effect.runPromiseExit,
      );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.failureOption(exit.cause);
      expect(Option.isSome(failure)).toBe(true);
      if (Option.isSome(failure)) {
        expect(failure.value._tag).toBe('Wallet.Other');
        expect(failure.value.message).toBe('Encountered unexpected error: indexer unavailable');
        expect(failure.value.cause).toBe(transportError);
      }
    }
  });
});

describe('V2 projections dust spend resolution', () => {
  const initialParameters = LedgerParameters.initialParameters();

  const ledgerParametersHex = Buffer.from(initialParameters.serialize()).toString('hex');

  /**
   * The transaction a matched spend was carried by.
   *
   * Its events are no longer part of this fixture: reading them out of a transaction is now `matchedDustSpends`, so
   * what this exercises — resolving a spend against the wallet's own dust — takes the spends directly.
   */
  const carryingTransaction = (): NullifierRegularTransaction => ({
    __typename: 'RegularTransaction',
    block: { protocolVersion: 1, ledgerParameters: ledgerParametersHex },
    id: 42,
    hash: 'ee'.repeat(32),
    dustLedgerEvents: [],
    zswapLedgerEvents: [],
  });

  const matched = (dustSpend: DustSpendProcessedEvent) => [{ transaction: carryingTransaction(), dustSpend }];

  const dustSpend = (nullifier: bigint): DustSpendProcessedEvent => ({
    tag: 'dustSpendProcessed',
    commitment: 1n,
    commitmentIndex: 9n,
    nullifier,
    vFee: 100n,
    declaredTime: new Date(2_000_000),
    blockTime: new Date(2_000_000),
  });

  it("skips dust spends whose nullifier is not this wallet's (multi-party transactions)", async () => {
    const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
    const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const foreignNullifier = 123456789n;

    const updates = await Effect.runPromise(
      createDustUtxoUpdates(
        state.state,
        matched(dustSpend(foreignNullifier)),
        secretKey,
        DustUtxoMap.create([]),
        new Map(),
        [],
      ),
    );

    expect(updates).toEqual([]);
  });

  it('resolves an owned spend into a spent update and its successor', async () => {
    const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
    const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const backingNight = 'ab'.repeat(32);
    const qdo = {
      initialValue: 1_000_000_000n,
      owner: secretKey.publicKey,
      nonce: dustFirstNonce(backingNight, secretKey.publicKey),
      seq: 0,
      ctime: new Date(1_000_000),
      backingNight,
      mtIndex: 4n,
    };
    const nullifier = dustNullifier(qdo, secretKey);
    const knownUtxos = DustUtxoMap.create([
      {
        dustNullifier: nullifier,
        genInfo: { value: 5_000_000_000n, owner: secretKey.publicKey, nonce: backingNight, dtime: undefined },
        generationMtIndex: 0,
        qdo,
        transactionId: 7,
        transactionHash: 'cd'.repeat(32),
      },
    ]);

    const updates = await Effect.runPromise(
      createDustUtxoUpdates(state.state, matched(dustSpend(nullifier)), secretKey, knownUtxos, new Map(), []),
    );

    expect(updates).toHaveLength(2);
    const [spent, successor] = updates;
    expect(spent.isSpent).toBe(true);
    expect(spent.dustNullifier).toBe(nullifier);
    expect(successor.isSpent).toBe(false);
    expect(successor.qdo.seq).toBe(1);
    expect(successor.qdo.mtIndex).toBe(9n);
  });
});

describe('nullifierPhaseAppliedIndex', () => {
  const basis = { commitmentWork: 7, creditedNullifierWork: 70 };

  it('sums the generation, commitment and nullifier terms', () => {
    expect(nullifierPhaseAppliedIndex(basis, 3, 500)).toBe(3 + 7 + 500);
  });

  it('never falls below the nullifier credit the opening report already gave', () => {
    // The phase measures itself from zero, so its first readings are behind a wallet that arrived holding dust. The
    // credit is the true statement there, and reporting the measurement would take progress backwards.
    expect(nullifierPhaseAppliedIndex(basis, 3, 0)).toBe(3 + 7 + 70);
    expect(nullifierPhaseAppliedIndex(basis, 3, 69)).toBe(3 + 7 + 70);
  });

  it('follows the phase measurement once it overtakes the credit', () => {
    expect(nullifierPhaseAppliedIndex(basis, 3, 71)).toBe(3 + 7 + 71);
  });

  it('carries the commitment term a wallet arrived with, rather than dropping it', () => {
    // The term this phase does not touch. Dropping it is what made an already-synced wallet report itself behind.
    expect(nullifierPhaseAppliedIndex({ ...basis, commitmentWork: 0 }, 3, 500)).toBe(
      nullifierPhaseAppliedIndex(basis, 3, 500) - 7,
    );
  });
});

describe('nullifierPhaseProgress', () => {
  it('counts settled nullifiers as a full commitment-space scan', () => {
    expect(nullifierPhaseProgress(0n, 5, 0, 100)).toBe(500);
  });

  it('adds the merkle indices of still-live chains to the settled portion', () => {
    expect(nullifierPhaseProgress(100n, 5, 2, 100)).toBe(400);
  });

  it('never exceeds the phase ceiling', () => {
    expect(nullifierPhaseProgress(600n, 5, 2, 100)).toBe(500);
  });
});

describe('V2 projections cNight generation discovery', () => {
  // A Dust wallet backed only by cNight, coming from multiple registrations and UTXOs, is the shape mainnet
  // actually has. In the projections model that case lands entirely on `DustGenerationsSyncUpdate.create`, the
  // counterpart of the spec's `apply_system_transaction` (docs/spec/Specification.md): a cNight registration
  // becomes an own generation plus the first Dust output of its chain, and a deregistration carries the dtime for
  // the generation it backs. Nothing exercised this function before, so registration fan-out was fully unpinned.
  type GenerationItem = Extract<DustGenerationsSubscription, { __typename: 'DustGenerationsItem' }>;
  type DtimeUpdateItem = Extract<DustGenerationsSubscription, { __typename: 'DustGenerationDtimeUpdateItem' }>;

  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const publicKey = PublicKey.fromSecretKey(secretKey);
  const ownAddress = new DustAddress(publicKey.publicKey).hexString;
  const foreignAddress = new DustAddress(
    DustSecretKey.fromSeed(Buffer.from(seedHex.slice(0, -1) + '2', 'hex')).publicKey,
  ).hexString;

  const NIGHT_A = '11'.repeat(32);
  const NIGHT_B = '22'.repeat(32);
  const NIGHT_C = '33'.repeat(32);

  // One cNight registration as the indexer projects it. A distinct backingNight per registration is what makes each
  // generation — and therefore each first-in-chain nullifier — distinct.
  const registration = (
    generationMtIndex: number,
    backingNight: string,
    overrides: Partial<GenerationItem> = {},
  ): GenerationItem => ({
    __typename: 'DustGenerationsItem',
    commitmentMtIndex: 1000 + generationMtIndex,
    generationMtIndex,
    owner: ownAddress,
    value: '250',
    initialValue: '5000',
    backingNight,
    ctime: new Date(1_700_000_000_000),
    transactionId: 40 + generationMtIndex,
    transactionHash: 'aa'.repeat(32),
    collapsedMerkleTree: null,
    ...overrides,
  });

  const dtimeUpdate = (generationMtIndex: number, nightUtxoHash: string, newDtime: Date): DtimeUpdateItem => ({
    __typename: 'DustGenerationDtimeUpdateItem',
    generationMtIndex,
    nightUtxoHash,
    newDtime,
    // The insertion path crosses the subscription boundary undecoded — whether this ledger version can read it is
    // the applying capability's question, not this function's — so `create` treats it as an opaque passthrough. A
    // distinct sentinel per generation is enough to prove it is handed through unchanged; that these bytes are not
    // a readable path is exactly what `lazyDecode.test.ts` covers.
    treeInsertionPath: generationMtIndex.toString(16).padStart(2, '0').repeat(8),
  });

  // Deliberately out of generation-index order: the indexer gives no ordering guarantee.
  const threeRegistrations = [registration(9, NIGHT_C), registration(3, NIGHT_A), registration(5, NIGHT_B)];
  // A fresh wallet's generating tree is empty, so firstFree - 1 is -1 and every index is new.
  const FRESH_WALLET = -1n;

  it('turns each cNight registration into the first Dust output of its own chain, ordered by generation index', () => {
    const { newGenerations } = DustGenerationsSyncUpdate.create(threeRegistrations, secretKey, publicKey, FRESH_WALLET);

    expect(newGenerations.map((g) => g.generationMtIndex)).toEqual([3, 5, 9]);
    expect(newGenerations.map((g) => g.qdo.backingNight)).toEqual([NIGHT_A, NIGHT_B, NIGHT_C]);
    // Spec `apply_system_transaction`: a registration yields the *first* output of the chain — seq 0, nonce derived
    // from the backing Night UTxO.
    expect(newGenerations.map((g) => g.qdo.seq)).toEqual([0, 0, 0]);
    // commitmentMtIndex is where that first Dust output sits in the commitments tree.
    expect(newGenerations.map((g) => g.qdo.mtIndex)).toEqual([1003n, 1005n, 1009n]);
    newGenerations.forEach((g) => {
      expect(g.qdo.nonce).toEqual(dustFirstNonce(g.qdo.backingNight, publicKey.publicKey));
      expect(g.qdo.owner).toEqual(publicKey.publicKey);
      expect(g.qdo.initialValue).toBe(5000n);
      expect(g.genInfo.value).toBe(250n);
      expect(g.genInfo.nonce).toBe(g.qdo.backingNight);
      // A live registration has no dtime — the backing cNight has not been deregistered.
      expect(g.genInfo.dtime).toBeUndefined();
    });
  });

  it('derives a distinct nullifier per registration so one query round covers every chain', () => {
    const { newGenerations } = DustGenerationsSyncUpdate.create(threeRegistrations, secretKey, publicKey, FRESH_WALLET);

    newGenerations.forEach((g) => {
      expect(g.dustNullifier).toEqual(dustNullifier(g.qdo, secretKey));
    });
    // Multiple registrations are the mainnet shape. If they collapsed onto one nullifier the resolution phase would
    // silently follow a single chain and under-report the wallet's Dust.
    expect(new Set(newGenerations.map((g) => g.dustNullifier)).size).toBe(3);
  });

  it("ignores registrations belonging to another wallet's Dust address", () => {
    const updates = [...threeRegistrations, registration(11, '44'.repeat(32), { owner: foreignAddress })];

    const { newGenerations } = DustGenerationsSyncUpdate.create(updates, secretKey, publicKey, FRESH_WALLET);

    expect(newGenerations.map((g) => g.generationMtIndex)).toEqual([3, 5, 9]);
  });

  it('skips registrations already covered by the restored generation tree', () => {
    // firstFree - 1 == 5 means generation 5 is already in the local tree; only strictly greater indices are new.
    const { newGenerations } = DustGenerationsSyncUpdate.create(threeRegistrations, secretKey, publicKey, 5n);

    expect(newGenerations.map((g) => g.generationMtIndex)).toEqual([9]);
  });

  it('extracts deregistration dtime updates in index order without mistaking them for new generations', () => {
    const later = dtimeUpdate(9, NIGHT_C, new Date(1_800_000_000_000));
    const earlier = dtimeUpdate(3, NIGHT_A, new Date(1_750_000_000_000));

    const { newGenerations, generationDtimeUpdates } = DustGenerationsSyncUpdate.create(
      [...threeRegistrations, later, earlier],
      secretKey,
      publicKey,
      FRESH_WALLET,
    );

    // Deregistrations must not create generations...
    expect(newGenerations.map((g) => g.generationMtIndex)).toEqual([3, 5, 9]);
    // ...they are surfaced separately and sorted, so the wallet can stamp dtime on the generation each one backs.
    expect(generationDtimeUpdates.map((u) => u.generationMtIndex)).toEqual([3, 9]);
    expect(generationDtimeUpdates.map((u) => u.nightUtxoHash)).toEqual([NIGHT_A, NIGHT_C]);
    expect(generationDtimeUpdates.map((u) => u.newDtime)).toEqual([
      new Date(1_750_000_000_000),
      new Date(1_800_000_000_000),
    ]);
    // The GraphQL discriminator is stripped, and the insertion path is handed through untouched.
    expect(generationDtimeUpdates.every((u) => !('__typename' in u))).toBe(true);
    expect(generationDtimeUpdates[0].treeInsertionPath).toBe(earlier.treeInsertionPath);
  });

  it('ignores progress items while preserving every raw update for the tree rebuild', () => {
    const progress: DustGenerationsSubscription = {
      __typename: 'DustGenerationsProgress',
      highestIndex: 9,
      collapsedMerkleTree: null,
    };
    const updates = [...threeRegistrations, progress];

    const result = DustGenerationsSyncUpdate.create(updates, secretKey, publicKey, FRESH_WALLET);

    expect(result.newGenerations).toHaveLength(3);
    expect(result.generationDtimeUpdates).toHaveLength(0);
    // The capability replays rawUpdates to rebuild the generations Merkle tree, so nothing may be dropped here.
    expect(result.rawUpdates).toEqual(updates);
  });
});

describe('V2 projections progress monotonicity', () => {
  // Sync progress is reported as a single figure that advances as the sync proceeds; a progress figure that goes
  // *backwards* is a defect regardless of the weighting chosen. This drives the real `doEventlessSync` with a wallet
  // that already holds a Dust UTxO — i.e. the restored case, which is the only shape where a report that drops a term
  // is visible. A fresh wallet hides it, because its opening report is negative and everything exceeds it.
  //
  // Every report sums the same three terms, against a total on the same basis:
  //
  //   generation work + commitment work + nullifier work
  //
  // What moves between reports is which of the three has reached its full width.
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const backingNight = 'ab'.repeat(32);
  // The local commitment tree is already filled to this height, and the block reports the same end index. That
  // equality is deliberate: it makes the commitment phase short-circuit without a single indexer call, so the sync
  // runs to completion. Emissions cannot be observed past a producer failure — they are buffered, and the failure
  // discards the buffer — so the run has to succeed for the reported sequence to be visible at all.
  const COMMITMENT_END_INDEX = 8;
  const GENERATION_END_INDEX = 4;

  const latestBlock: BlockData = {
    height: 100,
    hash: 'ab'.repeat(32),
    protocolVersion: V9_NATIVE,
    ledgerParameters: LedgerParameters.initialParameters(),
    timestamp: new Date(3_000_000),
    zswapEndIndex: 0,
    dustCommitmentEndIndex: COMMITMENT_END_INDEX,
    dustGenerationEndIndex: GENERATION_END_INDEX,
    dustCommitmentMerkleTreeRoot: '',
    dustGenerationMerkleTreeRoot: '',
  };

  const notCalled = (name: string) => (): never => {
    throw new Error(`${name} must not be called in this scenario`);
  };

  const qdoFor = (night: string, mtIndex: bigint) => ({
    initialValue: 1_000_000_000n,
    owner: secretKey.publicKey,
    nonce: dustFirstNonce(night, secretKey.publicKey),
    seq: 0,
    ctime: new Date(1_000_000),
    backingNight: night,
    mtIndex,
  });

  /**
   * A wallet as it looks after a restore: its commitment tree is already populated (with other people's commitments,
   * inserted linearly as the ledger requires) and it tracks one Dust UTXO of its own, so `state.nullifiers` is
   * non-empty. Both are what make the two progress formulas disagree.
   */
  const restoredWallet = () => {
    const withCommitments = Array.from({ length: COMMITMENT_END_INDEX }).reduce<DustLocalState>(
      (acc, _, i) =>
        acc.insertCommitment(BigInt(i), qdoFor(i.toString(16).padStart(2, '0').repeat(32), BigInt(i)), false),
      new DustLocalState(dustParameters),
    );
    const own = qdoFor(backingNight, 4n);
    return CoreWallet.init(withCommitments.addUtxo(dustNullifier(own, secretKey), own), secretKey, networkId);
  };

  /**
   * A chain whose generation tree ends exactly where this wallet's does, so the wallet is already fully synced when the
   * pass opens. Its commitment tree is filled to the block's end index either way, so every phase short-circuits and
   * the pass has no work at all to do — which is the shape a background repeat re-runs every interval once a wallet has
   * caught up.
   */
  const settledBlock: BlockData = { ...latestBlock, dustGenerationEndIndex: 0 };

  /** Runs one full projections sync against the stubs and returns every appliedIndex it reported, in order. */
  const reportedAppliedIndexes = async (block: BlockData = latestBlock): Promise<number[]> => {
    const state = restoredWallet();

    const indexerSyncService: IndexerSyncService = {
      blockData: () => Effect.succeed(block),
      // No new generations and no spends, so the sync walks straight through to the end.
      subscribeDustGenerations: () => Stream.empty,
      subscribeDustNullifierTransactions: () => Stream.empty,
      // Never reached: the commitment phase short-circuits because the local tree is already filled to the
      // block's end index. A call here means that short-circuit broke and this is no longer the scenario above.
      dustCommitmentMerkleTreeUpdate: notCalled('dustCommitmentMerkleTreeUpdate'),
      connectionLayer: notCalled('connectionLayer'),
      subscribeWallet: notCalled('subscribeWallet'),
      queryClient: notCalled('queryClient'),
    };

    return doEventlessSync(state, secretKey, 7, indexerSyncService).pipe(
      Stream.filterMap((update) =>
        update._tag === 'ProgressUpdate' && update.appliedIndex !== undefined
          ? Option.some(update.appliedIndex)
          : Option.none(),
      ),
      Stream.runCollect,
      Effect.map(Chunk.toArray),
      Effect.provideService(QueryClient, { query: notCalled('QueryClient.query') }),
      Effect.provideService(SubscriptionClient, {
        subscribe: notCalled('SubscriptionClient.subscribe'),
        subscribeWithBackpressure: notCalled('SubscriptionClient.subscribeWithBackpressure'),
      }),
      Effect.scoped,
      Effect.runPromise,
    );
  };

  it('reports progress four times on a wallet that already tracks a Dust UTXO', async () => {
    const state = restoredWallet();
    expect(state.state.nullifiers.size).toBe(1);
    expect(state.state.commitmentTreeFirstFree).toBe(BigInt(COMMITMENT_END_INDEX));

    // This pins the scenario itself. The known-defect test below is expected to throw, and *any* throw satisfies
    // it — including the sync quietly reporting nothing at all — so the report count is asserted here instead,
    // where a broken harness still surfaces as a real failure.
    expect(await reportedAppliedIndexes()).toHaveLength(4);
  });

  // The reports were once computed on three different bases, and the opening one over-counted relative to the rest:
  // it credited the already-synced commitment tree, while the two that followed did not count it at all. So the
  // opening report could exceed a later one and progress visibly jumped backwards. It could not be repaired by
  // adjusting one report — report 1 already exceeded report 3 — so all of them were put on a common basis.
  it('never reports an appliedIndex lower than one it already reported', async () => {
    const appliedIndexes = await reportedAppliedIndexes();

    const regressions = appliedIndexes.flatMap((value, i) =>
      i > 0 && value < appliedIndexes[i - 1] ? [{ step: i, from: appliedIndexes[i - 1], to: value }] : [],
    );
    expect(regressions).toEqual([]);
  });

  it('holds a fully-synced wallet at complete for the whole pass', async () => {
    // Background synchronization re-runs this pass every `backgroundSyncInterval`, so a wallet that has caught up
    // runs it with nothing to do, over and over. `isSynced` is exact equality between the applied and relevant
    // indexes, so a single report that undercounts takes the whole facade to "not synced" until the pass ends —
    // every interval, for the life of the wallet, rather than once at start.
    const appliedIndexes = await reportedAppliedIndexes(settledBlock);

    expect(appliedIndexes).toHaveLength(4);
    expect(appliedIndexes.filter((value) => value !== appliedIndexes[0])).toEqual([]);
  });
});

describe('V2 projections indexer request shape', () => {
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const ownAddress = new DustAddress(PublicKey.fromSecretKey(secretKey).publicKey).hexString;

  const blockWith = (dustCommitmentEndIndex: number, dustGenerationEndIndex = 4): BlockData => ({
    height: 100,
    hash: 'ab'.repeat(32),
    protocolVersion: V9_NATIVE,
    ledgerParameters: LedgerParameters.initialParameters(),
    timestamp: new Date(3_000_000),
    zswapEndIndex: 0,
    dustCommitmentEndIndex,
    dustGenerationEndIndex,
    dustCommitmentMerkleTreeRoot: '',
    dustGenerationMerkleTreeRoot: '',
  });

  const notCalled = (name: string) => (): never => {
    throw new Error(`${name} must not be called`);
  };

  // The collapsed update crosses the subscription boundary undecoded, and the sync forwards it into `StateUpdate`
  // without reading it, so a range-derived sentinel is all this needs.
  const collapsedFor = (startIndex: number, endIndex: number): CollapsedMerkleTree => ({
    startIndex,
    endIndex,
    update: `${startIndex.toString(16).padStart(4, '0')}${endIndex.toString(16).padStart(4, '0')}`,
    protocolVersion: 1,
  });

  const registration = (
    generationMtIndex: number,
    commitmentMtIndex: number,
    backingNight: string,
  ): DustGenerationsSubscription => ({
    __typename: 'DustGenerationsItem',
    commitmentMtIndex,
    generationMtIndex,
    owner: ownAddress,
    value: '250',
    initialValue: '5000',
    backingNight,
    ctime: new Date(1_700_000_000_000),
    transactionId: 1,
    transactionHash: 'aa'.repeat(32),
    collapsedMerkleTree: null,
  });

  type Recorded = {
    blockData: number;
    generations: number;
    nullifierQueries: { nullifierCount: number; prefixLength: number }[];
    commitmentRanges: { start: number; end: number }[];
  };

  const runSync = async (
    latestBlock: BlockData,
    anonymityLevel: number,
    generations: DustGenerationsSubscription[] = [],
  ): Promise<Recorded> => {
    const recorded: Recorded = { blockData: 0, generations: 0, nullifierQueries: [], commitmentRanges: [] };

    const indexerSyncService: IndexerSyncService = {
      blockData: () => {
        recorded.blockData += 1;
        return Effect.succeed(latestBlock);
      },
      subscribeDustGenerations: () => {
        recorded.generations += 1;
        return Stream.fromIterable(generations);
      },
      subscribeDustNullifierTransactions: (nullifiers, _height, prefixLength) => {
        recorded.nullifierQueries.push({ nullifierCount: nullifiers.length, prefixLength });
        return Stream.empty;
      },
      dustCommitmentMerkleTreeUpdate: (start, end) => {
        recorded.commitmentRanges.push({ start, end });
        return Effect.succeed(collapsedFor(start, end));
      },
      connectionLayer: notCalled('connectionLayer'),
      subscribeWallet: notCalled('subscribeWallet'),
      queryClient: notCalled('queryClient'),
    };

    await doEventlessSync(
      CoreWallet.initEmpty(dustParameters, secretKey, networkId),
      secretKey,
      anonymityLevel,
      indexerSyncService,
    ).pipe(
      Stream.runDrain,
      Effect.provideService(QueryClient, { query: notCalled('QueryClient.query') }),
      Effect.provideService(SubscriptionClient, {
        subscribe: notCalled('SubscriptionClient.subscribe'),
        subscribeWithBackpressure: notCalled('SubscriptionClient.subscribeWithBackpressure'),
      }),
      Effect.scoped,
      Effect.runPromise,
    );

    return recorded;
  };

  it('short-circuits an empty wallet to one block query, one generations subscription and one commitment update', async () => {
    const recorded = await runSync(blockWith(4096), 7);

    expect(recorded.blockData).toBe(1);
    expect(recorded.generations).toBe(1);
    // Nothing to chase: an empty wallet has no nullifiers, so the resolution phase must not reach the indexer.
    expect(recorded.nullifierQueries).toEqual([]);
    expect(recorded.commitmentRanges).toEqual([{ start: 0, end: 4095 }]);
  });

  it.each([
    [0, 6],
    [8, 4],
    [24, 2],
  ])('sends a nullifier prefix of %i anonymity level as %i hex chars', async (anonymityLevel, expectedPrefixLength) => {
    const recorded = await runSync(blockWith(2 ** 24 + 1), anonymityLevel, [registration(0, 5, '11'.repeat(32))]);

    expect(recorded.nullifierQueries).toEqual([{ nullifierCount: 1, prefixLength: expectedPrefixLength }]);
  });

  it("leaves the wallet's own commitment indexes out of the collapsed-update ranges", async () => {
    const recorded = await runSync(blockWith(12), 7, [
      registration(0, 5, '11'.repeat(32)),
      registration(1, 9, '22'.repeat(32)),
    ]);

    expect(recorded.commitmentRanges).toEqual([
      { start: 0, end: 4 },
      { start: 6, end: 8 },
      { start: 10, end: 11 },
    ]);
  });
});

const rootHex = (root: bigint | undefined): string => (root !== undefined ? leBigintToHex(root) : '');

/**
 * A ledger-v9 block whose dust tree roots are `wallet`'s own, as the indexer serves it to the projections path, so a
 * pass over a wallet with empty trees has nothing to fetch but the generations.
 */
const blockAt = (height: number, wallet: CoreWallet, timestamp: Date = new Date(1_700_000_000_000)): BlockData => ({
  height,
  hash: '00'.repeat(32),
  protocolVersion: V9_NATIVE,
  ledgerParameters: LedgerParameters.initialParameters(),
  timestamp,
  zswapEndIndex: 0,
  dustCommitmentEndIndex: 0,
  dustGenerationEndIndex: 0,
  dustCommitmentMerkleTreeRoot: rootHex(wallet.state.commitmentTreeRoot()),
  dustGenerationMerkleTreeRoot: rootHex(wallet.state.generatingTreeRoot()),
});

/** The update a projections pass ends with when it found nothing: it adds and spends nothing, and reaches `latestBlock`. */
const emptyStateUpdate = (latestBlock: BlockData) =>
  StateUpdate({
    dustGenerations: { rawUpdates: [], newGenerations: [], generationDtimeUpdates: [] },
    newUtxos: DustUtxoMap.create([]),
    spentUtxos: DustUtxoMap.create([]),
    collapsedCommitments: [],
    latestBlock,
  });

/**
 * Where a projections pass starts looking for spends of the nullifiers it checks.
 *
 * @remarks
 *   A pass checks each nullifier up to the block it read, so a nullifier the wallet still holds afterwards was unspent at
 *   that block, and the height a projections pass records is where the next one can start. A generation past the tree
 *   that pass synced was inserted after that block, and its first Dust is created in the same transaction, so it cannot
 *   have been spent below that height either.
 */
describe('V2 projections nullifier scan range', () => {
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const ownAddress = new DustAddress(PublicKey.fromSecretKey(secretKey).publicKey).hexString;
  const lastSyncedHeight = 169_512;
  const chainHeight = lastSyncedHeight + 88;

  const notCalled = (name: string) => (): never => {
    throw new Error(`${name} must not be called in this scenario`);
  };

  const byValue = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

  /** An own coin at commitment and generation index `index` whose backing Night, `backingNight`, is never spent. */
  const ownGeneration = (index: number, backingNight: string): NewDustGeneration => {
    const qdo = {
      initialValue: 0n,
      owner: secretKey.publicKey,
      nonce: dustFirstNonce(backingNight, secretKey.publicKey),
      seq: 0,
      ctime: new Date(1_000_000_000),
      backingNight,
      mtIndex: BigInt(index),
    };
    return {
      dustNullifier: dustNullifier(qdo, secretKey),
      genInfo: { value: 5_000_000_000_000n, owner: secretKey.publicKey, nonce: backingNight, dtime: undefined },
      generationMtIndex: index,
      qdo,
      transactionId: 7 + index,
      transactionHash: 'cd'.repeat(32),
    };
  };

  const held = ownGeneration(0, 'bb'.repeat(32));

  /**
   * A wallet holding `coins` at `lastSyncedHeight`. A projections pass records that height as its highest index; an
   * events synchronization records its own cursor, which the test gives as `highestIndex` too when it sets one.
   */
  const holdingWallet = (
    syncKind: 'events' | 'projections',
    coins: readonly NewDustGeneration[] = [held],
    progress: Parameters<typeof CoreWallet.updateProgress>[1] = syncKind === 'projections'
      ? { highestIndex: BigInt(lastSyncedHeight) }
      : { appliedIndex: 41n },
  ): CoreWallet => {
    const utxos = DustUtxoMap.create([...coins]);
    const withUtxos = CoreWallet.applyNewDustUtxos(CoreWallet.initEmpty(dustParameters, secretKey, networkId), utxos);
    const holding = CoreWallet.applyDustGenerations(
      CoreWallet.applyDustCommitments(withUtxos, utxos, []),
      [],
      [...coins],
      [],
    );
    return CoreWallet.updateProgress({ ...holding, syncKind }, progress);
  };

  const newRegistration: DustGenerationsSubscription = {
    __typename: 'DustGenerationsItem',
    commitmentMtIndex: 1,
    generationMtIndex: 1,
    owner: ownAddress,
    value: '250',
    initialValue: '5000',
    backingNight: '22'.repeat(32),
    ctime: new Date(1_700_000_000_000),
    transactionId: 2,
    transactionHash: 'aa'.repeat(32),
    collapsedMerkleTree: null,
  };

  /** The nullifier of the Dust {@link newRegistration} creates for a wallet whose generation tree ends at index 0. */
  const newRegistrationNullifier = (): bigint => {
    const { newGenerations } = DustGenerationsSyncUpdate.create(
      [newRegistration],
      secretKey,
      PublicKey.fromSecretKey(secretKey),
      0n,
    );
    return newGenerations[0].dustNullifier;
  };

  type NullifierQuery = { readonly nullifiers: readonly bigint[]; readonly fromBlock: number };

  /** Runs one projections pass on `wallet` against `indexerSyncService` and returns every update it emitted. */
  const runPass = (
    wallet: CoreWallet,
    indexerSyncService: IndexerSyncService,
    key: DustSecretKey = secretKey,
  ): Promise<readonly DustProjectionsUpdate[]> =>
    doEventlessSync(wallet, key, 7, indexerSyncService).pipe(
      Stream.runCollect,
      Effect.map(Chunk.toArray),
      Effect.provideService(QueryClient, { query: notCalled('QueryClient.query') }),
      Effect.provideService(SubscriptionClient, {
        subscribe: notCalled('SubscriptionClient.subscribe'),
        subscribeWithBackpressure: notCalled('SubscriptionClient.subscribeWithBackpressure'),
      }),
      Effect.scoped,
      Effect.runPromise,
    );

  /**
   * A chain at `height` whose trees end just past the wallet's, where nothing is spent: every lookup comes back empty,
   * so a pass makes one round of lookups and stops. A lookup that starts above the block it ends at is not a range the
   * indexer can serve, and fails the pass. A pass that looks up a transaction's block height fails unless
   * `transactionBlockHeight` is given.
   */
  const unspentChain = (
    recorded: NullifierQuery[],
    generations: readonly DustGenerationsSubscription[],
    treeSize: number,
    height: number = chainHeight,
    transactionBlockHeight: IndexerSyncService['transactionBlockHeight'] = notCalled('transactionBlockHeight'),
  ): IndexerSyncService => ({
    blockData: () =>
      Effect.succeed({
        height,
        hash: 'ab'.repeat(32),
        protocolVersion: V9_NATIVE,
        ledgerParameters: LedgerParameters.initialParameters(),
        timestamp: new Date(1_700_000_100_000),
        zswapEndIndex: 0,
        dustCommitmentEndIndex: treeSize + generations.length,
        dustGenerationEndIndex: treeSize + generations.length,
        dustCommitmentMerkleTreeRoot: '',
        dustGenerationMerkleTreeRoot: '',
      }),
    subscribeDustGenerations: () => Stream.fromIterable(generations),
    subscribeDustNullifierTransactions: (nullifiers, toBlock, _prefixLength, fromBlock = 0) => {
      recorded.push({ nullifiers: [...nullifiers], fromBlock });
      return toBlock !== null && fromBlock > toBlock
        ? Stream.die(new Error(`lookup from block ${fromBlock} past its end at block ${toBlock}`))
        : Stream.empty;
    },
    dustCommitmentMerkleTreeUpdate: (startIndex, endIndex) =>
      Effect.succeed({ startIndex, endIndex, update: '', protocolVersion: 1 }),
    connectionLayer: notCalled('connectionLayer'),
    subscribeWallet: notCalled('subscribeWallet'),
    queryClient: notCalled('queryClient'),
    transactionBlockHeight,
  });

  /** Runs one projections pass on `wallet` and returns the nullifier lookups it made, lowest `fromBlock` first. */
  const nullifierQueriesOfPass = async (
    wallet: CoreWallet,
    generations: readonly DustGenerationsSubscription[],
  ): Promise<readonly NullifierQuery[]> => {
    const recorded: NullifierQuery[] = [];
    await runPass(wallet, unspentChain(recorded, generations, Number(wallet.state.generatingTreeFirstFree)));
    return recorded.toSorted((a, b) => a.fromBlock - b.fromBlock);
  };

  it('should look for spends of the nullifiers it holds from the height its last pass reached, so a pass does not rescan Dust history it has already checked', async () => {
    expect(await nullifierQueriesOfPass(holdingWallet('projections'), [])).toEqual([
      { nullifiers: [held.dustNullifier], fromBlock: lastSyncedHeight },
    ]);
  });

  it('should look for spends of a new generation together with held nullifiers from the height the last pass reached, because a generation past the tree that pass synced was created after the block it verified', async () => {
    const recorded: NullifierQuery[] = [];
    const updates = await runPass(holdingWallet('projections'), unspentChain(recorded, [newRegistration], 1));

    expect(recorded).toEqual([
      { nullifiers: [newRegistrationNullifier(), held.dustNullifier], fromBlock: lastSyncedHeight },
    ]);
    // Both nullifiers are work the pass does: one generation index, one commitment index, and a full commitment-space
    // scan for each of the two nullifiers.
    const generationEnd = 1;
    const commitmentEnd = 1;
    const highestRelevantIndexes = updates.flatMap((update) =>
      update._tag === 'ProgressUpdate' && update.highestRelevantIndex !== undefined
        ? [update.highestRelevantIndex]
        : [],
    );
    expect(highestRelevantIndexes.at(-1)).toBe(generationEnd + commitmentEnd + 2 * commitmentEnd);
  });

  it('should look for spends of held nullifiers from the chain tip when the last pass reached a block the indexer no longer reports, so a lookup never starts past the block it ends at', async () => {
    const recorded: NullifierQuery[] = [];
    const tip = lastSyncedHeight - 1;

    await runPass(holdingWallet('projections'), unspentChain(recorded, [], 1, tip));

    expect(recorded).toEqual([{ nullifiers: [held.dustNullifier], fromBlock: tip }]);
  });

  it('should look for spends of a pending coin together with the coins it holds, because the transaction that spent it may never land', async () => {
    const pending = ownGeneration(1, 'cc'.repeat(32));
    const [, spent] = CoreWallet.spendCoins(
      holdingWallet('projections', [held, pending]),
      secretKey,
      [{ token: pending.qdo, value: 1n }],
      new Date(1_000_150_000),
    );
    expect(spent.pendingDust.map(({ nullifier }) => nullifier)).toEqual([pending.dustNullifier]);

    const queries = await nullifierQueriesOfPass(spent, []);

    expect(queries).toHaveLength(1);
    expect(queries[0].fromBlock).toBe(lastSyncedHeight);
    expect(queries[0].nullifiers.toSorted(byValue)).toEqual(
      [held.dustNullifier, pending.dustNullifier].toSorted(byValue),
    );
  });

  it('should look for spends of held nullifiers from block 0 when no projections pass synced the wallet, because then no height was checked up to', async () => {
    const eventsSynced = holdingWallet('events', [held], { appliedIndex: 41n, highestIndex: BigInt(lastSyncedHeight) });

    expect(await nullifierQueriesOfPass(eventsSynced, [])).toEqual([
      { nullifiers: [held.dustNullifier], fromBlock: 0 },
    ]);
  });

  it('should look for spends of a new generation and of held nullifiers in one lookup from block 0 when no projections pass synced the wallet, so it asks the indexer once', async () => {
    expect(await nullifierQueriesOfPass(holdingWallet('events'), [newRegistration])).toEqual([
      { nullifiers: [newRegistrationNullifier(), held.dustNullifier], fromBlock: 0 },
    ]);
  });

  describe('a wallet holding no Dust yet', () => {
    const registrationAt = (index: number, backingNight: string, transactionHash: string) => ({
      ...newRegistration,
      commitmentMtIndex: index,
      generationMtIndex: index,
      backingNight,
      transactionHash,
    });
    // Served out of index order, with the lowest index in the lower block, so the start cannot come from whichever
    // registration the indexer happened to serve first.
    const earliest = registrationAt(0, '31'.repeat(32), '41'.repeat(32));
    const later = registrationAt(1, '32'.repeat(32), '42'.repeat(32));
    const registrations = [later, earliest];
    const earliestHeight = 120_000;
    const heights = new Map([
      [earliest.transactionHash, earliestHeight],
      [later.transactionHash, earliestHeight + 30_000],
    ]);
    const registrationNullifiers = DustGenerationsSyncUpdate.create(
      registrations,
      secretKey,
      PublicKey.fromSecretKey(secretKey),
      -1n,
    ).newGenerations.map(({ dustNullifier }) => dustNullifier);

    it('should look for spends of its new generations from the block of the earliest of them, because no generation can be spent before the block that created it', async () => {
      const recorded: NullifierQuery[] = [];
      const asked: string[] = [];

      await runPass(
        CoreWallet.initEmpty(dustParameters, secretKey, networkId),
        unspentChain(recorded, registrations, 0, chainHeight, (transactionHash) => {
          asked.push(transactionHash);
          return Effect.succeed(Option.fromNullable(heights.get(transactionHash)));
        }),
      );

      expect(asked).toEqual([earliest.transactionHash]);
      expect(recorded).toEqual([{ nullifiers: registrationNullifiers, fromBlock: earliestHeight }]);
    });

    it('should look for spends of its new generations from block 0 when the indexer has no transaction for the earliest of them, because then no later block is known to be safe', async () => {
      const recorded: NullifierQuery[] = [];

      await runPass(
        CoreWallet.initEmpty(dustParameters, secretKey, networkId),
        unspentChain(recorded, registrations, 0, chainHeight, () => Effect.succeed(Option.none())),
      );

      expect(recorded).toEqual([{ nullifiers: registrationNullifiers, fromBlock: 0 }]);
    });
  });

  describe('after a spend', () => {
    const fixture: { spend?: DustSpend } = {};

    beforeAll(async () => {
      fixture.spend = await buildDustSpend();
    }, 120_000);

    type SpendScenario = {
      readonly wallet: CoreWallet;
      readonly heldNullifier: bigint;
      readonly spendHeight: number;
      readonly spendRecord: DustNullifierTransactionsSubscription;
      /** A record matching the held nullifier's prefix in a transaction that spends no Dust, at `blockHeight`. */
      readonly noDustRecord: (blockHeight: number) => DustNullifierTransactionsSubscription;
      /** A record matching the held nullifier's prefix in a regular transaction with no Dust events, at `blockHeight`. */
      readonly noDustSpendRecord: (blockHeight: number) => DustNullifierTransactionsSubscription;
      /** A chain where the held coin was spent once, and every lookup that includes it returns `records`. */
      readonly chain: (
        recorded: NullifierQuery[],
        records: readonly DustNullifierTransactionsSubscription[],
      ) => IndexerSyncService;
    };

    /** The fixture's wallet, as a projections pass left it the block before its spend. */
    const spendScenario = (wallet: (holding: CoreWallet) => CoreWallet = (holding) => holding): SpendScenario => {
      const { holding, spendHeight, spendEventsHex, ledgerParametersHex } = fixture.spend!;
      const [heldNullifier] = [...holding.state.nullifiers.keys()];
      const spendRecord: DustNullifierTransactionsSubscription = {
        nullifierLeBytes: leBigintToHex(heldNullifier),
        commitmentLeBytes: '00'.repeat(32),
        transactionId: 1,
        transactionHash: 'ff'.repeat(32),
        blockHeight: spendHeight,
        blockHash: 'ee'.repeat(32),
        transaction: {
          __typename: 'RegularTransaction',
          block: { protocolVersion: 1, ledgerParameters: ledgerParametersHex },
          id: 1,
          hash: 'ff'.repeat(32),
          dustLedgerEvents: spendEventsHex.map((raw, id) => ({
            id,
            raw,
            maxId: spendEventsHex.length - 1,
            protocolVersion: 1,
          })),
          zswapLedgerEvents: [],
        },
      };
      const noDustRecord = (blockHeight: number): DustNullifierTransactionsSubscription => ({
        nullifierLeBytes: leBigintToHex(heldNullifier),
        commitmentLeBytes: '00'.repeat(32),
        transactionId: 2,
        transactionHash: '99'.repeat(32),
        blockHeight,
        blockHash: '88'.repeat(32),
        transaction: {
          __typename: 'SystemTransaction',
          block: { protocolVersion: 1, ledgerParameters: ledgerParametersHex },
        },
      });
      const noDustSpendRecord = (blockHeight: number): DustNullifierTransactionsSubscription => ({
        nullifierLeBytes: leBigintToHex(heldNullifier),
        commitmentLeBytes: '00'.repeat(32),
        transactionId: 3,
        transactionHash: '77'.repeat(32),
        blockHeight,
        blockHash: '66'.repeat(32),
        transaction: {
          __typename: 'RegularTransaction',
          block: { protocolVersion: 1, ledgerParameters: ledgerParametersHex },
          id: 3,
          hash: '77'.repeat(32),
          dustLedgerEvents: [],
          zswapLedgerEvents: [],
        },
      });
      const chain = (
        recorded: NullifierQuery[],
        records: readonly DustNullifierTransactionsSubscription[],
      ): IndexerSyncService => ({
        blockData: () =>
          Effect.succeed({
            height: spendHeight + 10,
            hash: 'ab'.repeat(32),
            protocolVersion: V9_NATIVE,
            ledgerParameters: LedgerParameters.initialParameters(),
            timestamp: new Date(1_700_000_100_000),
            zswapEndIndex: 0,
            dustCommitmentEndIndex: Number(holding.state.commitmentTreeFirstFree) + 1,
            dustGenerationEndIndex: Number(holding.state.generatingTreeFirstFree),
            dustCommitmentMerkleTreeRoot: '',
            dustGenerationMerkleTreeRoot: '',
          }),
        subscribeDustGenerations: () => Stream.empty,
        subscribeDustNullifierTransactions: (nullifiers, _toBlock, _prefixLength, fromBlock = 0) => {
          recorded.push({ nullifiers: [...nullifiers], fromBlock });
          return nullifiers.includes(heldNullifier) ? Stream.fromIterable(records) : Stream.empty;
        },
        dustCommitmentMerkleTreeUpdate: (startIndex, endIndex) =>
          Effect.succeed({ startIndex, endIndex, update: '', protocolVersion: 1 }),
        connectionLayer: notCalled('connectionLayer'),
        subscribeWallet: notCalled('subscribeWallet'),
        queryClient: notCalled('queryClient'),
      });
      return {
        wallet: CoreWallet.updateProgress(
          { ...wallet(holding), syncKind: 'projections' },
          { highestIndex: BigInt(spendHeight - 1) },
        ),
        heldNullifier,
        spendHeight,
        spendRecord,
        noDustRecord,
        noDustSpendRecord,
        chain,
      };
    };

    it('should look for spends of the coin a spend created from the lowest block among the spends that matched, because the coin cannot be spent before it exists', async () => {
      const { wallet, heldNullifier, spendHeight, spendRecord, noDustRecord, chain } = spendScenario();
      const recorded: NullifierQuery[] = [];

      const updates = await runPass(
        wallet,
        chain(recorded, [spendRecord, noDustRecord(spendHeight + 5)]),
        fixtureSecretKey(),
      );

      expect(recorded).toHaveLength(2);
      expect(recorded[0]).toEqual({ nullifiers: [heldNullifier], fromBlock: spendHeight - 1 });
      expect(recorded[1].nullifiers).toHaveLength(1);
      expect(recorded[1].nullifiers).not.toContain(heldNullifier);
      expect(recorded[1].fromBlock).toBe(spendHeight);

      const [stateUpdate] = updates.flatMap((update) => (update._tag === 'StateUpdate' ? [update] : []));
      expect(HashMap.has(stateUpdate.spentUtxos, heldNullifier)).toBe(true);
      expect([...HashMap.keys(stateUpdate.newUtxos)]).toEqual(recorded[1].nullifiers);
    });

    it('should resolve a spend once when a lookup returns its transaction twice with another between, so the coin it created is looked for once', async () => {
      const { wallet, spendHeight, spendRecord, noDustSpendRecord, chain } = spendScenario();
      const recorded: NullifierQuery[] = [];

      await runPass(
        wallet,
        chain(recorded, [spendRecord, noDustSpendRecord(spendHeight + 5), spendRecord]),
        fixtureSecretKey(),
      );

      expect(recorded).toHaveLength(2);
      expect(recorded[1].nullifiers).toHaveLength(1);
    });

    it('should report progress past the report before it once a round resolves a pending coin, because that coin was not yet counted as checked', async () => {
      const spenderKey = fixtureSecretKey();
      const { wallet, spendRecord, chain } = spendScenario((holding) => {
        const [coin] = holding.state.utxos;
        return CoreWallet.spendCoins(
          holding,
          spenderKey,
          [{ token: coin, value: 1n }],
          new Date(coin.ctime.getTime() + 5_000),
        )[1];
      });
      expect(wallet.pendingDust).toHaveLength(1);
      expect(wallet.state.nullifiers.size).toBe(0);

      const updates = await runPass(wallet, chain([], [spendRecord]), spenderKey);

      const progress = updates.flatMap((update) => (update._tag === 'ProgressUpdate' ? [update] : []));
      const highestRelevantIndex = progress.findLast(
        ({ highestRelevantIndex }) => highestRelevantIndex !== undefined,
      )!.highestRelevantIndex!;
      const applied = progress.flatMap(({ appliedIndex }) => (appliedIndex !== undefined ? [appliedIndex] : []));
      // Reports, in order: pass start, generations done, the spend round, nullifiers done, pass end.
      expect(applied).toHaveLength(5);
      expect(applied[2]).toBeGreaterThan(applied[1]);
      expect(applied[2]).toBeLessThanOrEqual(highestRelevantIndex);
    });
  });
});

/**
 * Where a projections pass resumes after the wallet was saved and restored.
 *
 * @remarks
 *   A pass asks the indexer for the dtime updates of the wallet's own generations after the block it last synced to — its
 *   `dtimeCutoffHeight` — and `0` asks for all of them. The trees' first free indices, the rest of where a pass stands,
 *   live in the ledger state and survive any restore; the height does not, unless the snapshot records it. Without it,
 *   every restart of a long-lived wallet replays its whole dtime history again.
 */
describe('V2 projections resume height across a restore', () => {
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const serialization = makeDefaultV2SerializationCapability();
  const lastSyncedHeight = 169_512;

  const notCalled = (name: string) => (): never => {
    throw new Error(`${name} must not be called in this scenario`);
  };

  /**
   * A wallet whose last projections pass finished at `height`: the update a pass ends with, adding and spending
   * nothing.
   */
  const syncedByProjectionsTo = (height: number): CoreWallet => {
    const empty = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const [synced] = makeEventLessSyncCapability().applyUpdate(
      empty,
      emptyStateUpdate(blockAt(height, empty)),
      fullSpan,
    );
    return synced;
  };

  const restored = (wallet: CoreWallet): CoreWallet =>
    Either.getOrThrow(serialization.deserialize(null, serialization.serialize(wallet)));

  /** Runs the next projections pass on `wallet` and returns the heights it asked for dtime updates after. */
  const dtimeCutoffsOfNextPass = async (wallet: CoreWallet): Promise<readonly number[]> => {
    const recorded: { cutoffs: number[] } = { cutoffs: [] };

    const indexerSyncService: IndexerSyncService = {
      // The chain has moved on since the pass that wrote the snapshot.
      blockData: () => Effect.succeed(blockAt(lastSyncedHeight + 88, wallet)),
      subscribeDustGenerations: (_address, dtimeCutoffHeight) => {
        recorded.cutoffs.push(dtimeCutoffHeight);
        return Stream.empty;
      },
      // An empty wallet tracks no nullifiers and its block has no commitments, so neither phase reaches the indexer.
      subscribeDustNullifierTransactions: notCalled('subscribeDustNullifierTransactions'),
      dustCommitmentMerkleTreeUpdate: notCalled('dustCommitmentMerkleTreeUpdate'),
      connectionLayer: notCalled('connectionLayer'),
      subscribeWallet: notCalled('subscribeWallet'),
      queryClient: notCalled('queryClient'),
    };

    await doEventlessSync(wallet, secretKey, 7, indexerSyncService).pipe(
      Stream.runDrain,
      Effect.provideService(QueryClient, { query: notCalled('QueryClient.query') }),
      Effect.provideService(SubscriptionClient, {
        subscribe: notCalled('SubscriptionClient.subscribe'),
        subscribeWithBackpressure: notCalled('SubscriptionClient.subscribeWithBackpressure'),
      }),
      Effect.scoped,
      Effect.runPromise,
    );

    return recorded.cutoffs;
  };

  it('should resume from the height its last pass reached, so a restart does not replay its dtime updates from block 0', async () => {
    expect(await dtimeCutoffsOfNextPass(restored(syncedByProjectionsTo(lastSyncedHeight)))).toEqual([lastSyncedHeight]);
  });

  it('should resume from block 0 when no projections pass wrote the snapshot, because then no height was recorded', async () => {
    expect(await dtimeCutoffsOfNextPass(restored(CoreWallet.initEmpty(dustParameters, secretKey, networkId)))).toEqual([
      0,
    ]);
  });
});

/**
 * An application may save the snapshot of a wallet on projections sync after any update the projections source sends,
 * so a field the snapshot was read with — one a later release stored, and this build does not declare — has to survive
 * both kinds of update it sends, not only a bare read and write.
 */
describe('V2 projections sync of a restored wallet', () => {
  const serialization = makeDefaultV2SerializationCapability();
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const fresh = (): CoreWallet => CoreWallet.initEmpty(dustParameters, secretKey, networkId);
  const restoredCarrying = (): CoreWallet =>
    Either.getOrThrow(serialization.deserialize(null, storedByLaterRelease(serialization.serialize(fresh()))));

  it('should write back a snapshot field this build does not know after a state update, so a later release reading the snapshot still finds it', () => {
    const syncedAt = new Date('2026-07-14T10:00:00.000Z');

    const [synced] = makeEventLessSyncCapability().applyUpdate(
      restoredCarrying(),
      emptyStateUpdate(blockAt(1, fresh(), syncedAt)),
      fullSpan,
    );

    expect(synced.state.syncTime).toEqual(syncedAt);
    expect(synced.progress.highestIndex).toBe(1n);
    expect(laterFieldIn(serialization.serialize(synced))).toStrictEqual(LATER_FIELD);
  });

  it('should write back a snapshot field this build does not know after a progress report, so a later release reading the snapshot still finds it', () => {
    const [synced] = makeEventLessSyncCapability().applyUpdate(
      restoredCarrying(),
      ProgressUpdate({ appliedIndex: 3, highestRelevantIndex: 5 }),
      fullSpan,
    );

    expect(synced.progress.appliedIndex).toBe(3n);
    expect(synced.syncKind).toBe('projections');
    expect(laterFieldIn(serialization.serialize(synced))).toStrictEqual(LATER_FIELD);
  });
});
