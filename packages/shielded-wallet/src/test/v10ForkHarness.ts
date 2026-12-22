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
 * The shipped forking shielded wallet over a ledger-v9 chain that reaches `forks.v10`, with the channels a proof of the
 * v10 fork needs to watch it.
 *
 * @remarks
 *   The counterpart of `forkHarness.ts` one fork later. The wallet is the one the package ships —
 *   {@link CustomForkingShieldedWallet} with all three variants — and the chain it starts on is a ledger-v9 one, so the
 *   V1 variant is registered but never reached: its source waits rather than invents a chain. The V2 variant reads the
 *   ledger-v9 chain, whose scheduled fork stamps a block with `forks.v10`; the V3 variant reads a ledger-v10 chain that
 *   exists only once that has happened, and its migration is wrapped so both ends of the hand-over are recorded.
 *
 *   The ledger-v10 chain is an ordinary one rather than the chain a translation of the ledger-v9 state leaves behind.
 *   What these proofs claim — where the wallet starts, that it hands over, and what it carries across — does not depend
 *   on the commitment tree continuing; the claims that do belong to the suite built on the v9-to-v10 translation.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { type NetworkId, type ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { type V10, type V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { Deferred, Effect, FiberId, Option, Stream, pipe } from 'effect';
import { CustomForkingShieldedWallet } from '../ShieldedWallet.js';
import * as V1 from '../v1/index.js';
import * as V2 from '../v2/index.js';
import * as V3 from '../v3/index.js';
import {
  type CapturedMigration,
  type ForkWallet,
  type ForkedState,
  captureInput,
  captureOutput,
  noOpV1History,
  noOpV2History,
  noOpV3History,
} from './forkHarness.js';

/** The V3 variant's cross-ledger migration, with both ends recorded on the way through. */
const capturingV3Migration = (
  captured: Deferred.Deferred<CapturedMigration>,
): V3.Migration.StateMigration<V3.Migration.PreviousLedgerWallet> => {
  const inner = V3.Migration.makeCrossLedgerMigration();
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

/** The ledger-v8 source of a chain that began on ledger-v9: never asked, and with nothing to give. */
const unreachedV1SyncService = (): V1.Sync.SyncService<
  V1.CoreWallet,
  ledgerV8.ZswapSecretKeys,
  V1.Sync.SimulatorSyncUpdate
> => ({
  updates: () => Stream.never,
});

/** What the V3 variant is configured with: a source that does not exist until the chain reaches `forks.v10`. */
type DeferredV10SourceConfiguration = Readonly<{
  networkId: NetworkId.NetworkId;
  v10: Effect.Effect<V10.Simulator>;
}>;

/** The ledger-v10 sync source, awaited at the V3 variant's first sync. */
const v3SyncService = (
  configuration: DeferredV10SourceConfiguration,
): V3.Sync.SyncService<V3.CoreWallet, ledgerV10.ZswapSecretKeys, V3.Sync.SimulatorSyncUpdate> => ({
  updates: (state, secretKeys) =>
    Stream.unwrap(
      Effect.map(configuration.v10, (chain) =>
        V3.Sync.makeSimulatorSyncService({ simulator: chain }).updates(state, secretKeys),
      ),
    ),
});

/** Everything needed to point a forking shielded wallet at a ledger-v9 chain that reaches `forks.v10`. */
export type V10ForkWalletConfig = Readonly<{
  /** The ledger-v9 chain, available immediately. */
  v9: V9.Simulator;
  /** The ledger-v10 source, which only exists once the ledger-v9 chain has reached `forks.v10`. */
  v10: Effect.Effect<V10.Simulator>;
  networkId: NetworkId.NetworkId;
  /** Where each ledger version begins: the V2 variant is registered from `forks.v9`, the V3 one from `forks.v10`. */
  forks: ProtocolVersion.ForkSchedule;
  /** The seed every variant derives its keys from. */
  seed: Uint8Array;
  /** How the wallet asks the chain which protocol version it is on before choosing a variant to start at. */
  chainVersionProbe: ChainVersionProbe;
}>;

/**
 * Builds and starts the shipped forking shielded wallet over a ledger-v9 chain and the ledger-v10 chain it forks into.
 *
 * @param config - The two sources, the fork schedule, the network, the seed, and how the chain is asked its version.
 * @returns The running wallet and its observation channels.
 */
export const makeV10ForkWallet = (config: V10ForkWalletConfig): Effect.Effect<ForkWallet> => {
  const { v9, v10, networkId, forks, seed, chainVersionProbe } = config;

  const keys = {
    v8: ledgerV8.ZswapSecretKeys.fromSeed(seed),
    v9: ledgerV9.ZswapSecretKeys.fromSeed(seed),
    v10: ledgerV10.ZswapSecretKeys.fromSeed(seed),
  };

  const captured = Deferred.unsafeMake<CapturedMigration>(FiberId.none);

  const v1Builder = new V1.V1Builder()
    .withDefaultTransactionType()
    .withSync(unreachedV1SyncService, V1.Sync.makeSimulatorSyncCapability)
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => noOpV1History)
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults();

  const v2Builder = new V2.V2Builder()
    .withDefaultTransactionType()
    .withSync(V2.Sync.makeSimulatorSyncService, V2.Sync.makeSimulatorSyncCapability)
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => noOpV2History)
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults()
    .withMigration(() => V2.Migration.makeCrossLedgerMigration());

  const v3Builder = new V3.V3Builder()
    .withDefaultTransactionType()
    .withSync(v3SyncService, V3.Sync.makeSimulatorSyncCapability)
    .withSerializationDefaults()
    .withTransactingDefaults()
    .withCoinsAndBalancesDefaults()
    .withTransactionHistory(() => noOpV3History)
    .withKeysDefaults()
    .withStartAuxDefaults()
    .withCoinSelectionDefaults()
    .withMigration(() => capturingV3Migration(captured));

  const WalletClass = CustomForkingShieldedWallet(
    { networkId, forks, chainVersionProbe },
    {
      v1: { builder: v1Builder, configuration: { networkId } },
      v2: { builder: v2Builder, configuration: { networkId, simulator: v9 } },
      v3: { builder: v3Builder, configuration: { networkId, v10 } },
    },
  );

  return Effect.promise(() => WalletClass.startWithSeed(seed)).pipe(
    Effect.map((wallet) => {
      const runtime = wallet.runtime;

      return {
        shielded: wallet,
        walletClass: WalletClass,
        keys,
        start: Effect.promise(() => wallet.start(keys)),
        awaitMigration: Deferred.await(captured),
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
