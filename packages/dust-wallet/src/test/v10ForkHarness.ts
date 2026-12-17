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
 * The shipped forking dust wallet over a dust timeline that reaches `forks.v10`.
 *
 * @remarks
 *   The companion of `forkHarness.ts` for the v10 fork. One timeline serves both the V2 and the V3 variant, because the
 *   v10 fork re-emits nothing: the events below `forks.v10` are ledger-v9's, framed as ledger-v9 frames them, and the
 *   ones from it ledger-v10's. Each variant applies the events its own epoch holds and leaves the rest, which is the
 *   boundary rule under test, and the V3 variant's migration is wrapped so both ends of the hand-over are recorded.
 *
 *   The V1 variant is registered, as the shipped wallet registers it, over a source that never delivers anything: these
 *   wallets start on the V2 variant or later, by asking the chain where its timeline starts.
 */

import { DustSecretKey as V8SecretKey, LedgerParameters as V8LedgerParameters } from '@midnightntwrk/ledger-v8';
import { DustSecretKey as V9SecretKey, LedgerParameters as V9LedgerParameters } from '@midnightntwrk/ledger-v9';
import { DustSecretKey as V10SecretKey } from '@midnightntwrk/ledger-v10';
import { type NetworkId, type ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { type WalletRuntimeError } from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { Deferred, Effect, FiberId, Option, Stream, pipe } from 'effect';
import { CustomForkingDustWallet, type ForkingDustWallet, type ForkingDustWalletClass } from '../DustWallet.js';
import { type CoreWallet as V1CoreWallet } from '../v1/CoreWallet.js';
import * as V1Sync from '../v1/Sync.js';
import { V1Builder } from '../v1/V1Builder.js';
import { type CoreWallet as V2CoreWallet } from '../v2/CoreWallet.js';
import * as V2Migration from '../v2/Migration.js';
import * as V2Sync from '../v2/Sync.js';
import { type WalletSyncSubscription as V2Item, WalletSyncUpdate as V2Update } from '../v2/SyncSchema.js';
import { V2Builder } from '../v2/V2Builder.js';
import { type CoreWallet as V3CoreWallet } from '../v3/CoreWallet.js';
import * as V3Migration from '../v3/Migration.js';
import * as V3Sync from '../v3/Sync.js';
import { type WalletSyncSubscription as V3Item, WalletSyncUpdate as V3Update } from '../v3/SyncSchema.js';
import { V3Builder } from '../v3/V3Builder.js';
import { type ForkedState, type TimelineUpdates, noOpV3History, v10BlockData } from './forkHarness.js';
import { type TimelineEvent } from './forkReplay.js';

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
const capturingV3Migration = (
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

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** The events past the wallet's inclusive cursor, as the indexer's subscription serves them: framed as written. */
const itemsFrom = (timeline: readonly TimelineEvent[], appliedIndex: bigint): V2Item[] & V3Item[] => {
  const from = Number(appliedIndex) - 1;
  const batch = timeline.filter((event) => event.id > from);
  const maxId = batch.at(-1)?.id ?? 0;
  return batch.map((event) => ({
    id: event.id,
    maxId,
    protocolVersion: event.protocolVersion,
    raw: hexOf(event.bytes),
  }));
};

/** What the V2 and V3 variants are configured with, on top of what their builders ask for. */
type TimelineConfiguration = Readonly<{ timeline: readonly TimelineEvent[]; syncTime: Date }>;

const v2Builder = (dustParameters: V9LedgerParameters['dust']) =>
  new V2Builder()
    .withDefaultTransactionType()
    .withSync(
      (configuration: TimelineConfiguration): V2Sync.SyncService<V2CoreWallet, V9SecretKey, V2Update> => ({
        backgroundRepeat: V2Sync.BackgroundRepeat.Once(),
        updates: (state, secretKey) =>
          Stream.make(
            V2Update.create(
              itemsFrom(configuration.timeline, state.progress.appliedIndex),
              secretKey,
              configuration.syncTime,
            ),
          ),
        blockData: () =>
          Effect.succeed({
            ...v10BlockData(configuration.syncTime),
            ledgerParameters: V9LedgerParameters.initialParameters(),
          }),
      }),
      () => V2Sync.makeDefaultSyncCapability(),
    )
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => ({
      put: () => Effect.void,
      getTransactionDetails: (hash: string) => noOpV3History.getTransactionDetails(hash),
    }))
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults()
    .withMigration(() => V2Migration.makeCrossLedgerMigration({ dustParameters }));

const v3Builder = (captured: Deferred.Deferred<CapturedV3Migration>) =>
  new V3Builder()
    .withDefaultTransactionType()
    .withSync(
      (configuration: TimelineConfiguration): V3Sync.SyncService<V3CoreWallet, V10SecretKey, V3Update> => ({
        backgroundRepeat: V3Sync.BackgroundRepeat.Once(),
        updates: (state, secretKey) =>
          Stream.make(
            V3Update.create(
              itemsFrom(configuration.timeline, state.progress.appliedIndex),
              secretKey,
              configuration.syncTime,
            ),
          ),
        blockData: () => Effect.succeed(v10BlockData(configuration.syncTime)),
      }),
      () => V3Sync.makeDefaultSyncCapability(),
    )
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => noOpV3History)
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults()
    .withMigration(() => capturingV3Migration(captured));

/** Everything needed to point the shipped forking dust wallet at a timeline that reaches `forks.v10`. */
export type V10ForkWalletConfig = Readonly<{
  /** The dust event timeline, each event framed by the ledger version its epoch belongs to. */
  timeline: readonly TimelineEvent[];
  networkId: NetworkId.NetworkId;
  forks: ProtocolVersion.ForkSchedule;
  /** The seed every variant derives its dust key from. */
  seed: Uint8Array;
  /** The instant sync updates are valued at — at or after the last event's block time. */
  syncTime: Date;
  /** How the wallet asks where the chain's timeline starts. */
  chainVersionProbe: ChainVersionProbe;
}>;

/** A running forking dust wallet over a timeline that reaches `forks.v10`, plus what a proof watches it through. */
export type V10ForkWallet = Readonly<{
  dust: ForkingDustWallet<TimelineUpdates>;
  walletClass: ForkingDustWalletClass<TimelineUpdates>;
  keys: Readonly<{ v8: V8SecretKey; v9: V9SecretKey; v10: V10SecretKey }>;
  start: Effect.Effect<void>;
  /** Resolves when the hand-over to the V3 variant happens, with both ends of it. */
  awaitV3Migration: Effect.Effect<CapturedV3Migration>;
  /** Both ends of the hand-over to the V3 variant, or `None` if none has happened. */
  v3Migration: Effect.Effect<Option.Option<CapturedV3Migration>>;
  activeTag: Effect.Effect<string | symbol>;
  currentState: Effect.Effect<ForkedState, WalletRuntimeError>;
  /** Resolves once the wallet's state satisfies a monotone `predicate`. */
  awaitState: (predicate: (state: ForkedState) => boolean) => Effect.Effect<ForkedState, WalletRuntimeError>;
  stop: Effect.Effect<void>;
}>;

/**
 * Builds and starts the shipped forking dust wallet over a timeline that reaches `forks.v10`.
 *
 * @param config The timeline, the network, the fork schedule, the seed, the valuation instant and the chain's probe.
 * @returns The running wallet and its observation channels.
 */
export const makeV10ForkWallet = (config: V10ForkWalletConfig): Effect.Effect<V10ForkWallet> => {
  const { timeline, networkId, forks, seed, syncTime, chainVersionProbe } = config;
  const keys = {
    v8: V8SecretKey.fromSeed(seed),
    v9: V9SecretKey.fromSeed(seed),
    v10: V10SecretKey.fromSeed(seed),
  };
  const captured = Deferred.unsafeMake<CapturedV3Migration>(FiberId.none);
  const dustParameters = V9LedgerParameters.initialParameters().dust;

  const WalletClass = CustomForkingDustWallet(
    { networkId, forks, chainVersionProbe },
    {
      v1: {
        builder: new V1Builder()
          .withDefaultTransactionType()
          .withSync(
            (): V1Sync.SyncService<V1CoreWallet, V8SecretKey, V1Sync.WalletSyncUpdate> => ({
              backgroundRepeat: V1Sync.BackgroundRepeat.Once(),
              updates: () => Stream.never,
              blockData: () =>
                Effect.succeed({
                  hash: '',
                  height: 0,
                  protocolVersion: 0,
                  ledgerParameters: V8LedgerParameters.initialParameters(),
                  timestamp: syncTime,
                }),
            }),
            () => V1Sync.makeDefaultSyncCapability(),
          )
          .withSerializationDefaults()
          .withTransactingDefaults()
          .withCoinsAndBalancesDefaults()
          .withTransactionHistory(() => ({
            put: () => Effect.void,
            getTransactionDetails: (hash: string) => noOpV3History.getTransactionDetails(hash),
          }))
          .withKeysDefaults()
          .withStartAuxDefaults()
          .withCoinSelectionDefaults(),
        configuration: { networkId, costParameters: { feeBlocksMargin: 5 } },
      },
      v2: {
        builder: v2Builder(dustParameters),
        configuration: { networkId, costParameters: { feeBlocksMargin: 5 }, timeline, syncTime },
      },
      v3: {
        builder: v3Builder(captured),
        configuration: { networkId, costParameters: { feeBlocksMargin: 5 }, timeline, syncTime },
      },
    },
  );

  return Effect.promise(() => WalletClass.startWithSeed(seed)).pipe(
    Effect.map((wallet): V10ForkWallet => {
      const runtime = wallet.runtime;
      return {
        dust: wallet,
        walletClass: WalletClass,
        keys,
        start: Effect.promise(() => wallet.start(keys)),
        awaitV3Migration: Deferred.await(captured),
        v3Migration: Deferred.poll(captured).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.succeedNone, onSome: Effect.asSome })),
        ),
        activeTag: pipe(
          runtime.currentVariant,
          Effect.map((current) => current.runningVariant.__polyTag__),
        ),
        currentState: pipe(runtime.stateChanges, Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow)),
        awaitState: (predicate) =>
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
