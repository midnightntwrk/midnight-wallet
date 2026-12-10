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
  DustActions,
  DustSecretKey,
  dustFirstNonce,
  dustNullifier,
  Intent,
  LedgerParameters,
  Transaction,
  type UnprovenTransaction,
} from '@midnightntwrk/ledger-v9';
import { NetworkId } from '@midnightntwrk/wallet-sdk-abstractions';
import { describe, expect, it } from 'vitest';
import { CoreWallet, type HistoryBacklogItem } from '../CoreWallet.js';
import { type NewDustGeneration, DustUtxoMap } from '../SyncSchema.js';
import { ProofMarker, SignatureMarker } from '../Utils.js';

const networkId = NetworkId.NetworkId.Undeployed;
const dustParameters = LedgerParameters.initialParameters().dust;
const seedHex = '0000000000000000000000000000000000000000000000000000000000000001';

// Characterization coverage for the pure state-apply functions used by the projections sync capability. The
// collapsed-update paths need indexer-produced merkle payloads and stay covered by the projections e2e suite.
describe('CoreWallet dust apply functions', () => {
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));

  const generation = (backingNightByte: string, mtIndex: bigint, generationMtIndex: number): NewDustGeneration => {
    const backingNight = backingNightByte.repeat(32);
    const qdo = {
      initialValue: 1_000_000_000n,
      owner: secretKey.publicKey,
      nonce: dustFirstNonce(backingNight, secretKey.publicKey),
      seq: 0,
      ctime: new Date(1_000_000),
      backingNight,
      mtIndex,
    };
    return {
      dustNullifier: dustNullifier(qdo, secretKey),
      genInfo: { value: 5_000_000_000n, owner: secretKey.publicKey, nonce: backingNight, dtime: undefined },
      generationMtIndex,
      qdo,
      transactionId: 7,
      transactionHash: 'cd'.repeat(32),
    };
  };

  it('applies new utxos and their commitments, then removes spent nullifiers', () => {
    const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const generations = [generation('ab', 0n, 0), generation('ba', 1n, 1)];
    const utxoMap = DustUtxoMap.create(generations);

    const withUtxos = CoreWallet.applyNewDustUtxos(state, utxoMap);
    const withCommitments = CoreWallet.applyDustCommitments(withUtxos, utxoMap, []);

    expect(withCommitments.state.utxos).toHaveLength(2);
    expect(withCommitments.state.commitmentTreeFirstFree).toBe(2n);

    const afterSpend = CoreWallet.applySpentNullifiers(withCommitments, [generations[0].dustNullifier]);
    expect(afterSpend.state.utxos).toHaveLength(1);
    expect(afterSpend.state.utxos[0].backingNight).toBe(generations[1].qdo.backingNight);
  });

  it('inserts generation info for new generations', () => {
    const state = CoreWallet.initEmpty(dustParameters, secretKey, networkId);
    const generations = [generation('ab', 0n, 0), generation('ba', 1n, 1)];

    const withGenerations = CoreWallet.applyDustGenerations(state, [], generations, []);

    expect(withGenerations.state.generatingTreeFirstFree).toBe(2n);
    expect(state.state.generatingTreeFirstFree).toBe(0n);
  });
});

describe('CoreWallet pending Dust', () => {
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const created = new Date(1_000_000_000);
  const secondsAfterCreation = (seconds: number): Date => new Date(created.getTime() + seconds * 1000);
  const spendTime = secondsAfterCreation(150);

  // An own coin created with no value at `created`. Given a `dtime`, its backing Night was spent then: the coin stops
  // generating and decays back to nothing over the same span it generated for.
  const ownCoin = (backingNightByte: string, index: number, dtime: Date | undefined): NewDustGeneration => {
    const backingNight = backingNightByte.repeat(32);
    const qdo = {
      initialValue: 0n,
      owner: secretKey.publicKey,
      nonce: dustFirstNonce(backingNight, secretKey.publicKey),
      seq: 0,
      ctime: created,
      backingNight,
      mtIndex: BigInt(index),
    };
    return {
      dustNullifier: dustNullifier(qdo, secretKey),
      genInfo: { value: 5_000_000_000_000n, owner: secretKey.publicKey, nonce: backingNight, dtime },
      generationMtIndex: index,
      qdo,
      transactionId: 7,
      transactionHash: 'cd'.repeat(32),
    };
  };

  // Worth nothing 200 s after creation: 50 s after `spendTime`, well inside the dust grace period.
  const decaying = ownCoin('aa', 0, secondsAfterCreation(100));
  const first = ownCoin('bb', 1, undefined);
  const second = ownCoin('cc', 2, undefined);

  const syncedWallet = (): CoreWallet => {
    const generations = [decaying, first, second];
    const utxos = DustUtxoMap.create(generations);
    const withUtxos = CoreWallet.applyNewDustUtxos(CoreWallet.initEmpty(dustParameters, secretKey, networkId), utxos);
    return CoreWallet.applyDustGenerations(CoreWallet.applyDustCommitments(withUtxos, utxos, []), [], generations, []);
  };

  const spendInTransaction = (
    wallet: CoreWallet,
    coin: NewDustGeneration,
    ctime: Date,
  ): readonly [UnprovenTransaction, CoreWallet] => {
    const [spends, spent] = CoreWallet.spendCoins(wallet, secretKey, [{ token: coin.qdo, value: 1n }], ctime);
    const intent = Intent.new(secondsAfterCreation(86_400));
    intent.dustActions = new DustActions(SignatureMarker.signature, ProofMarker.preProof, ctime, [...spends], []);
    return [Transaction.fromParts(networkId, undefined, undefined, intent), spent];
  };

  const backingNightsOf = (wallet: CoreWallet): readonly string[] =>
    wallet.state.utxos.map((utxo) => utxo.backingNight).toSorted();

  it('should keep a decaying coin the reverted transaction never spent, because a revert releases only that transaction’s own coins', () => {
    const synced = syncedWallet();
    const [transaction, spent] = spendInTransaction(synced, first, spendTime);

    const reverted = CoreWallet.revertTransaction(spent, transaction);

    expect(backingNightsOf(reverted)).toEqual(backingNightsOf(synced));
    expect(reverted.state.walletBalance(spendTime)).toBe(synced.state.walletBalance(spendTime));
    expect(reverted.pendingDust).toEqual([]);
  });

  it('should keep the coin another pending transaction spent locked, because reverting one transaction must not release another’s', () => {
    const [, firstSpent] = spendInTransaction(syncedWallet(), first, spendTime);
    const [secondTransaction, bothSpent] = spendInTransaction(firstSpent, second, secondsAfterCreation(160));

    const reverted = CoreWallet.revertTransaction(bothSpent, secondTransaction);

    expect(backingNightsOf(reverted)).toEqual([decaying.qdo.backingNight, second.qdo.backingNight]);
    expect(reverted.pendingDust.map(({ coin }) => coin.nonce)).toEqual([first.qdo.nonce]);
  });

  it('should keep a coin locked for the later transaction that spent it again, because a late revert releases only the booking its own transaction made', () => {
    const [firstTransaction, spentByFirst] = spendInTransaction(syncedWallet(), first, spendTime);
    const lockEnd = new Date(spendTime.getTime() + Number(dustParameters.dustGracePeriodSeconds) * 1000);
    const [afterLock] = CoreWallet.applyEventsWithChanges(spentByFirst, secretKey, [], lockEnd);
    expect(afterLock.pendingDust).toEqual([]);
    const [, spentAgain] = spendInTransaction(afterLock, first, new Date(lockEnd.getTime() + 10_000));

    const reverted = CoreWallet.revertTransaction(spentAgain, firstTransaction);

    expect(backingNightsOf(reverted)).not.toContain(first.qdo.backingNight);
    expect(reverted.pendingDust).toEqual(spentAgain.pendingDust);
  });

  it('should release a coin spent part-way through a second, because the transaction declares its time in whole seconds', () => {
    const [transaction, spent] = spendInTransaction(syncedWallet(), first, new Date(spendTime.getTime() + 789));

    const reverted = CoreWallet.revertTransaction(spent, transaction);

    expect(backingNightsOf(reverted)).toContain(first.qdo.backingNight);
    expect(reverted.pendingDust).toEqual([]);
  });

  it('should add no value when reverting a spend whose coin decayed to nothing while pending, so the next sync leaves the state as it was', () => {
    const [transaction, spent] = spendInTransaction(syncedWallet(), decaying, spendTime);
    const afterDecay = secondsAfterCreation(400);
    const syncedAfterDecay: CoreWallet = { ...spent, state: spent.state.processTtls(afterDecay) };

    const reverted = CoreWallet.revertTransaction(syncedAfterDecay, transaction);

    expect(reverted.state.walletBalance(afterDecay)).toBe(syncedAfterDecay.state.walletBalance(afterDecay));
    expect(backingNightsOf({ ...reverted, state: reverted.state.processTtls(secondsAfterCreation(401)) })).toEqual(
      backingNightsOf(syncedAfterDecay),
    );
  });

  it('should keep a coin a pending transaction spent through a sync, so reverting that transaction still releases it', () => {
    const [transaction, spent] = spendInTransaction(syncedWallet(), first, spendTime);
    const [afterSync] = CoreWallet.applyEventsWithChanges(spent, secretKey, [], secondsAfterCreation(151));

    expect(afterSync.pendingDust.map(({ coin }) => coin.nonce)).toEqual([first.qdo.nonce]);

    const reverted = CoreWallet.revertTransaction(afterSync, transaction);

    expect(backingNightsOf(reverted)).toContain(first.qdo.backingNight);
    expect(reverted.pendingDust).toEqual([]);
  });

  it('should stop counting a coin as pending once its lock runs out, so a transaction that never lands does not hide the coin for good', () => {
    const [, spent] = spendInTransaction(syncedWallet(), first, spendTime);
    const lockEnd = new Date(spendTime.getTime() + Number(dustParameters.dustGracePeriodSeconds) * 1000);
    const [afterLock] = CoreWallet.applyEventsWithChanges(spent, secretKey, [], lockEnd);

    expect(backingNightsOf(afterLock)).toContain(first.qdo.backingNight);
    expect(afterLock.pendingDust).toEqual([]);
  });

  it('should stop counting a coin as pending once it decays to nothing, because the state no longer holds it to spend or release', () => {
    const [, spent] = spendInTransaction(syncedWallet(), decaying, spendTime);
    const lockEnd = new Date(spendTime.getTime() + Number(dustParameters.dustGracePeriodSeconds) * 1000);

    const [afterDecay] = CoreWallet.applyEventsWithChanges(spent, secretKey, [], secondsAfterCreation(300));

    expect(backingNightsOf(afterDecay)).not.toContain(decaying.qdo.backingNight);
    expect(afterDecay.pendingDust).toEqual([]);

    const [afterLock] = CoreWallet.applyEventsWithChanges(afterDecay, secretKey, [], lockEnd);

    expect(afterLock.pendingDust).toEqual([]);
  });

  it('should keep a coin pending at the moment it was created, because the ledger keeps a coin worth nothing until time has passed', () => {
    const [, spent] = CoreWallet.spendCoins(syncedWallet(), secretKey, [{ token: first.qdo, value: 0n }], created);

    const [atCreation] = CoreWallet.applyEventsWithChanges(spent, secretKey, [], created);

    expect(atCreation.pendingDust.map(({ coin }) => coin.nonce)).toEqual([first.qdo.nonce]);
  });

  it('should keep a coin pending within the second it was created, because the ledger counts time in whole seconds', () => {
    const [, spent] = CoreWallet.spendCoins(syncedWallet(), secretKey, [{ token: first.qdo, value: 0n }], created);

    const [withinCreationSecond] = CoreWallet.applyEventsWithChanges(
      spent,
      secretKey,
      [],
      new Date(created.getTime() + 500),
    );

    expect(withinCreationSecond.pendingDust.map(({ coin }) => coin.nonce)).toEqual([first.qdo.nonce]);
  });

  it('should stop counting a coin as pending when the state has no generation for it, because the ledger drops such a coin', () => {
    const synced = syncedWallet();
    const orphan = { ...second.qdo, backingNight: 'dd'.repeat(32), nonce: second.qdo.nonce + 1n };
    const withOrphanPending: CoreWallet = {
      ...synced,
      pendingDust: [{ coin: orphan, nullifier: dustNullifier(orphan, secretKey), declaredTime: spendTime }],
    };

    const [afterSync] = CoreWallet.applyEventsWithChanges(withOrphanPending, secretKey, [], spendTime);

    expect(afterSync.pendingDust).toEqual([]);
  });
});

describe('CoreWallet history backlog', () => {
  const secretKey = DustSecretKey.fromSeed(Buffer.from(seedHex, 'hex'));
  const emptySection = { receivedUtxos: [], spentUtxos: [] };
  const itemOf = (hash: string, protocolVersion: number): HistoryBacklogItem => ({
    hash,
    protocolVersion,
    section: emptySection,
  });
  const walletOwing = (items: readonly HistoryBacklogItem[]): CoreWallet =>
    CoreWallet.addToHistoryBacklog(CoreWallet.initEmpty(dustParameters, secretKey, networkId), items);

  it('should drop only the item applied by the written protocol version, because the same section applied under another protocol version is a different change', () => {
    const wallet = walletOwing([itemOf('tx', 1), itemOf('tx', 2)]);

    const dropped = CoreWallet.dropFromHistoryBacklog(wallet, itemOf('tx', 2));

    expect(dropped.historyBacklog).toEqual([itemOf('tx', 1)]);
  });

  it('should drop only the item whose section matches, because another section of the same transaction is an entry still owed', () => {
    const utxo = { initialValue: 10n, nonce: 7n, seq: 1, backingNight: 'ab'.repeat(32), mtIndex: 3n };
    const received: HistoryBacklogItem = {
      hash: 'tx',
      protocolVersion: 1,
      section: { receivedUtxos: [utxo], spentUtxos: [] },
    };
    const spent: HistoryBacklogItem = {
      hash: 'tx',
      protocolVersion: 1,
      section: { receivedUtxos: [], spentUtxos: [utxo] },
    };
    const wallet = walletOwing([received, spent]);

    const dropped = CoreWallet.dropFromHistoryBacklog(wallet, spent);

    expect(dropped.historyBacklog).toEqual([received]);
  });

  it('should drop exactly one of two identical items, because each stands for an entry still to be written', () => {
    const wallet = walletOwing([itemOf('tx', 1), itemOf('tx', 1)]);

    const dropped = CoreWallet.dropFromHistoryBacklog(wallet, itemOf('tx', 1));

    expect(dropped.historyBacklog).toEqual([itemOf('tx', 1)]);
  });

  it('should return the wallet unchanged when the written item is not on the backlog, so a write leaves the other changes owed', () => {
    const wallet = walletOwing([itemOf('tx', 1)]);

    const dropped = CoreWallet.dropFromHistoryBacklog(wallet, itemOf('tx-not-owed', 1));

    expect(dropped).toBe(wallet);
  });
});
