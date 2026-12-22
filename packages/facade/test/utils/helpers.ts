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
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { HDWallet, Roles, type WalletSeeds } from '@midnightntwrk/wallet-sdk-hd';
import { WalletFacade, type Clock } from '../../src/index.js';
import { CustomShieldedWallet, type CustomizedShieldedWallet } from '@midnightntwrk/wallet-sdk-shielded';
import {
  Sync as ShieldedSync,
  TransactionHistory as ShieldedTransactionHistory,
  V2Builder as ShieldedV2Builder,
} from '@midnightntwrk/wallet-sdk-shielded/v2';
import { CustomDustWallet, type CustomizedDustWallet } from '@midnightntwrk/wallet-sdk-dust-wallet';
import {
  SyncService as DustSyncService,
  TransactionHistory as DustTransactionHistory,
  V2Builder as DustV2Builder,
} from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import {
  CustomUnshieldedWallet,
  createKeystore,
  PublicKey,
  type UnshieldedSecretKey,
  type UnshieldedWalletAPI,
} from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import {
  type FinalizedTx,
  NoOpTransactionHistoryStorage,
  ProtocolVersion,
  type TransactionHistoryStorage,
  WalletTransaction,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type WalletEntry } from '../../src/index.js';
import {
  Sync as UnshieldedSync,
  V2Builder as UnshieldedV2Builder,
} from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { type NetworkId } from '@midnightntwrk/wallet-sdk-abstractions';
import * as Submission from '@midnightntwrk/wallet-sdk-capabilities/submission';
import {
  makeV10SimulatorProvingServiceEffect,
  makeV9SimulatorProvingServiceEffect,
  type AnyVersionUnboundTransaction,
  type AnyVersionUnprovenTransaction,
  type V10UnboundTransaction,
  type V10UnprovenTransaction,
  type V8UnboundTransaction,
  type V8UnprovenTransaction,
  type V9UnboundTransaction,
  type V9UnprovenTransaction,
  type VersionedProvingService,
} from '@midnightntwrk/wallet-sdk-capabilities/proving';
import { type V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { makeV9SimulatorBlockDataFetcher } from '@midnightntwrk/wallet-sdk-capabilities/validation';
import type { SubmissionService } from '@midnightntwrk/wallet-sdk-capabilities';
import { Effect, Either, type Scope } from 'effect';
import * as rx from 'rxjs';

export const getShieldedSeed = (seed: string): Uint8Array => {
  const seedBuffer = Buffer.from(seed, 'hex');
  const hdWalletResult = HDWallet.fromSeed(seedBuffer);

  const { hdWallet } = hdWalletResult as {
    type: 'seedOk';
    hdWallet: HDWallet;
  };

  const derivationResult = hdWallet.selectAccount(0).selectRole(Roles.Zswap).deriveKeyAt(0);

  if (derivationResult.type === 'keyOutOfBounds') {
    throw new Error('Key derivation out of bounds');
  }

  return Buffer.from(derivationResult.key);
};

type UnshieldedSeedRole = typeof Roles.NightExternal | typeof Roles.EcdsaUnshielded;

export const getUnshieldedSeed = (
  seed: string,
  role: UnshieldedSeedRole = Roles.NightExternal,
): Uint8Array<ArrayBufferLike> => {
  const seedBuffer = Buffer.from(seed, 'hex');
  const hdWalletResult = HDWallet.fromSeed(seedBuffer);

  const { hdWallet } = hdWalletResult as {
    type: 'seedOk';
    hdWallet: HDWallet;
  };

  const derivationResult = hdWallet.selectAccount(0).selectRole(role).deriveKeyAt(0);

  if (derivationResult.type === 'keyOutOfBounds') {
    throw new Error('Key derivation out of bounds');
  }

  return derivationResult.key;
};

export const getDustSeed = (seed: string): Uint8Array<ArrayBufferLike> => {
  const seedBuffer = Buffer.from(seed, 'hex');
  const hdWalletResult = HDWallet.fromSeed(seedBuffer);

  const { hdWallet } = hdWalletResult as {
    type: 'seedOk';
    hdWallet: HDWallet;
  };

  const derivationResult = hdWallet.selectAccount(0).selectRole(Roles.Dust).deriveKeyAt(0);

  if (derivationResult.type === 'keyOutOfBounds') {
    throw new Error('Key derivation out of bounds');
  }

  return derivationResult.key;
};

export const tokenValue = (value: bigint): bigint => value * 10n ** 6n;

export const sleep = (secs: number): Promise<void> => {
  return new Promise((resolve) => setTimeout(resolve, secs * 1000));
};

// we need to wait for at least one block for Dust to be generated
export const waitForDustGenerated = (seconds: number = 10): Promise<void> => sleep(seconds);

/** Creates a clock backed by the simulator's current time. Reads time synchronously from the simulator's state ref. */
export const simulatorClock = (simulator: V9.Simulator): Clock.Clock => ({
  now: () => Effect.runSync(simulator.query((s) => s.currentTime)),
});

// =============================================================================
// Simulation Mode Helpers
// =============================================================================

/** Configuration for simulator-based testing. */
export type SimulatorConfig = {
  simulator: V9.Simulator;
  networkId: NetworkId.NetworkId;
  costParameters: { feeBlocksMargin: number };
  /** The facade's own history storage; one that keeps nothing when absent. */
  txHistoryStorage?: TransactionHistoryStorage.TransactionHistoryStorage<WalletEntry>;
};

/** A prover for the facade, which may hand it any ledger version's transactions. */
export type AnyVersionProvingService = VersionedProvingService<
  AnyVersionUnboundTransaction,
  AnyVersionUnprovenTransaction
>;

export const isV8Transaction = (transaction: AnyVersionUnprovenTransaction): transaction is V8UnprovenTransaction =>
  transaction instanceof ledgerV8.Transaction;

export const isV9Transaction = (transaction: AnyVersionUnprovenTransaction): transaction is V9UnprovenTransaction =>
  transaction instanceof ledgerV9.Transaction;

export const isV10Transaction = (transaction: AnyVersionUnprovenTransaction): transaction is V10UnprovenTransaction =>
  transaction instanceof ledgerV10.Transaction;

/**
 * Types a test prover over one ledger version as a prover for the facade, which may hand it any ledger version's
 * transactions.
 *
 * @remarks
 *   Another ledger version's transactions are rejected rather than handed to a ledger that cannot read them, so a suite
 *   that routes a transaction to the wrong prover fails at the prover.
 */
export const provingOnly = <TUnproven extends AnyVersionUnprovenTransaction>(
  ledgerVersion: 'ledger-v8' | 'ledger-v9' | 'ledger-v10',
  isOwn: (transaction: AnyVersionUnprovenTransaction) => transaction is TUnproven,
  prove: (transaction: TUnproven) => Promise<AnyVersionUnboundTransaction>,
): AnyVersionProvingService => ({
  prove: (transaction) =>
    isOwn(transaction)
      ? prove(transaction)
      : Promise.reject(new Error(`The ${ledgerVersion} test prover was handed another ledger version's transaction.`)),
});

/** The simulator's ledger-v9 prover, behind a promise: it erases proofs rather than proving. */
export const createSimulatorProvingService = (): AnyVersionProvingService => {
  const effectService = makeV9SimulatorProvingServiceEffect();
  return provingOnly('ledger-v9', isV9Transaction, async (tx) => {
    const erased = await effectService.prove(tx).pipe(Effect.runPromise);
    // Type cast required because: the simulator's proof-erased transaction is not `Proof`-typed, and it only has to
    // travel back through the facade to the simulator, which accepts it.
    return erased as unknown as V9UnboundTransaction;
  });
};

/** The simulator's ledger-v10 prover, behind a promise: it erases proofs rather than proving. */
export const createV10SimulatorProvingService = (): AnyVersionProvingService => {
  const effectService = makeV10SimulatorProvingServiceEffect();
  return provingOnly('ledger-v10', isV10Transaction, async (tx) => {
    const erased = await effectService.prove(tx).pipe(Effect.runPromise);
    // Type cast required because: the simulator's proof-erased transaction is not `Proof`-typed, and it only has to
    // travel back through the facade to the simulator, which accepts it.
    return erased as unknown as V10UnboundTransaction;
  });
};

/**
 * Creates a Promise-based wrapper around the Effect-based simulator submission service. Note: Uses type assertions
 * because simulator uses different transaction types internally.
 */
export const createSimulatorSubmissionService = (simulator: V9.Simulator): SubmissionService<FinalizedTx> => {
  const effectService = Submission.makeV9SimulatorSubmissionService<ledgerV9.FinalizedTransaction>('InBlock')({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
    simulator: simulator as any,
  });
  // The simulator takes the ledger's own transaction rather than bytes, so the handle is opened here — at the one
  // version this simulator ever runs.
  const wholeTimeline = ProtocolVersion.epochOf(
    ProtocolVersion.MinSupportedVersion,
    ProtocolVersion.MinSupportedVersion,
  );
  return {
    // The overloaded submit signature is stated once by the service type; this fake answers the widest of its
    // overloads, which is the one every caller in these suites uses.
    submitTransaction: ((tx: FinalizedTx, waitFor?: 'Submitted' | 'InBlock' | 'Finalized') =>
      effectService
        .submitTransaction(
          Either.getOrThrow(WalletTransaction.unwrapWithin<ledgerV9.FinalizedTransaction>(tx, wholeTimeline)),
          waitFor ?? 'InBlock',
        )
        .pipe(Effect.runPromise)) as SubmissionService<FinalizedTx>['submitTransaction'],
    close: () => effectService.close().pipe(Effect.runPromise),
  };
};

/** Wallet factory type for simulation mode. */
export type SimulatorWalletFactories = {
  createShieldedWallet: (keys: ledgerV9.ZswapSecretKeys) => CustomizedShieldedWallet;
  createDustWallet: (key: ledgerV9.DustSecretKey, params: ledgerV9.DustParameters) => CustomizedDustWallet;
  createUnshieldedWallet: (keystore: ReturnType<typeof createKeystore>) => UnshieldedWalletAPI;
};

/**
 * Creates wallet factory functions for simulation mode.
 *
 * Uses default capabilities for everything except sync (which uses simulator). This ensures transacting and other
 * capabilities match real-network behavior, with only sync differing for simulator.
 *
 * Note: We cannot use `.withDefaults().withSync(...)` pattern because `withDefaults()` adds `DefaultSyncConfiguration`
 * to the required config type (including `indexerClientConnection`), and even though we override the sync
 * implementation, TypeScript still requires those config properties. Instead, we explicitly chain all the individual
 * `.with*Defaults()` methods, substituting `.withSync(...)` for `.withSyncDefaults()`.
 */
export const createSimulatorWalletFactories = (config: SimulatorConfig): SimulatorWalletFactories => {
  // Shielded wallet: all defaults except sync and transaction history (uses simulator variants)
  const ShieldedWalletFactory = CustomShieldedWallet(
    {
      ...config,
      txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>(),
      indexerClientConnection: { indexerHttpUrl: 'http://unused:0' },
    },
    new ShieldedV2Builder()
      .withDefaultTransactionType()
      .withSync(ShieldedSync.makeSimulatorSyncService, ShieldedSync.makeSimulatorSyncCapability)
      .withSerializationDefaults()
      .withTransactingDefaults()
      .withCoinsAndBalancesDefaults()
      .withTransactionHistory(ShieldedTransactionHistory.makeSimulatorTransactionHistoryService)
      .withKeysDefaults()
      .withStartAuxDefaults()
      .withCoinSelectionDefaults(),
  );

  // Dust wallet: all defaults except sync (uses simulator sync)
  const DustWalletFactory = CustomDustWallet(
    config,
    new DustV2Builder()
      .withDefaultTransactionType()
      .withSync(DustSyncService.makeSimulatorSyncService, DustSyncService.makeSimulatorSyncCapability)
      .withSerializationDefaults()
      .withTransactingDefaults()
      .withCoinsAndBalancesDefaults()
      .withTransactionHistory(DustTransactionHistory.makeSimulatorTransactionHistoryService)
      .withKeysDefaults()
      .withStartAuxDefaults()
      .withCoinSelectionDefaults(),
  );

  // Unshielded wallet: all defaults except sync (uses simulator sync)
  const UnshieldedWalletFactory = CustomUnshieldedWallet(
    { ...config, txHistoryStorage: new NoOpTransactionHistoryStorage<WalletEntry>() },
    new UnshieldedV2Builder()
      .withSync(UnshieldedSync.makeSimulatorSyncService, UnshieldedSync.makeSimulatorSyncCapability)
      .withSerializationDefaults()
      .withTransactingDefaults()
      .withSigningDefaults()
      .withCoinsAndBalancesDefaults()
      .withKeysDefaults()
      .withCoinSelectionDefaults()
      .withTransactionHistoryDefaults(),
  );

  return {
    createShieldedWallet: (keys) => ShieldedWalletFactory.startWithSecretKeys(keys),
    createDustWallet: (key, params) => DustWalletFactory.startWithSecretKey(key, params),
    createUnshieldedWallet: (keystore) => UnshieldedWalletFactory.startWithPublicKey(PublicKey.fromKeyStore(keystore)),
  };
};

/** Keys derived from a seed for wallet initialization. */
export type WalletKeys = {
  shieldedKeys: ledgerV9.ZswapSecretKeys;
  dustKey: ledgerV9.DustSecretKey;
  /** The per-wallet seeds the keys above were derived from, which is what the facade is started with. */
  seeds: WalletSeeds;
  unshieldedKeystore: ReturnType<typeof createKeystore>;
  signatureVerifyingKey: ledgerV9.SignatureVerifyingKey;
  userAddress: ledgerV9.UserAddress;
};

/** Derives all wallet keys from a hex seed. */
export const deriveWalletKeys = (
  hexSeed: string,
  networkId: NetworkId.NetworkId,
  signatureKind: ledgerV9.SignatureKind = 'schnorr',
): WalletKeys => {
  const unshieldedRole: UnshieldedSeedRole = signatureKind === 'ecdsa' ? Roles.EcdsaUnshielded : Roles.NightExternal;

  const shieldedSeed = getShieldedSeed(hexSeed);
  const dustSeed = getDustSeed(hexSeed);
  const unshieldedSeed = getUnshieldedSeed(hexSeed, unshieldedRole);

  const unshieldedSecretKey: UnshieldedSecretKey = { kind: signatureKind, secret: unshieldedSeed };
  const ledgerSigningKey: ledgerV9.SigningKey = {
    tag: unshieldedSecretKey.kind,
    value: Buffer.from(unshieldedSecretKey.secret).toString('hex'),
  };

  const shieldedKeys = ledgerV9.ZswapSecretKeys.fromSeed(shieldedSeed);
  const dustKey = ledgerV9.DustSecretKey.fromSeed(dustSeed);
  const unshieldedKeystore = createKeystore(unshieldedSecretKey, networkId);
  const signatureVerifyingKey = ledgerV9.signatureVerifyingKey(ledgerSigningKey);
  const userAddress = ledgerV9.addressFromKey(signatureVerifyingKey);

  return {
    shieldedKeys,
    dustKey,
    seeds: { shielded: shieldedSeed, unshielded: unshieldedSeed, dust: dustSeed },
    unshieldedKeystore,
    signatureVerifyingKey,
    userAddress,
  };
};

/**
 * Creates and initializes a WalletFacade for simulation mode. Returns an Effect that acquires the facade and releases
 * it on scope close.
 *
 * Proving and submission services are created internally from the simulator config.
 *
 * @param overrides - Init parameters to use instead of the simulator defaults, for a test that has to drive one of the
 *   services itself.
 */
export const makeSimulatorFacade = (
  config: SimulatorConfig,
  keys: WalletKeys,
  factories: SimulatorWalletFactories,
  overrides: Partial<Parameters<typeof WalletFacade.init>[0]> = {},
): Effect.Effect<WalletFacade, never, Scope.Scope> => {
  const dustParameters = ledgerV9.LedgerParameters.initialParameters().dust;
  const provingService = createSimulatorProvingService();
  const submissionService = createSimulatorSubmissionService(config.simulator);

  return Effect.acquireRelease(
    Effect.promise(async () => {
      const facade = await WalletFacade.init({
        configuration: {
          ...config,
          // A simulator that runs only ledger-v9 has never had two epochs, whatever protocol version
          // its blocks report — so the boundary is at the bottom and everything it produces is on ledger-v9.
          forks: { v9: ProtocolVersion.MinSupportedVersion, v10: ProtocolVersion.V10NativeForkVersion },
          // Dummy values - not used in simulation mode
          indexerClientConnection: { indexerHttpUrl: 'http://unused' },
          relayURL: new URL('ws://unused'),
          txHistoryStorage: config.txHistoryStorage ?? new NoOpTransactionHistoryStorage<WalletEntry>(),
        },
        shielded: () => factories.createShieldedWallet(keys.shieldedKeys),
        unshielded: () => factories.createUnshieldedWallet(keys.unshieldedKeystore),
        dust: () => factories.createDustWallet(keys.dustKey, dustParameters),
        provingService: () => provingService,
        submissionService: () => submissionService,
        fetchBlockData: () => makeV9SimulatorBlockDataFetcher(config.simulator),
        clock: () => simulatorClock(config.simulator),
        ...overrides,
      });

      // Start the wallet with keys
      await facade.start(keys.seeds);

      return facade;
    }),
    // Release: stop the facade when scope closes
    (facade) => Effect.promise(() => facade.stop()),
  );
};

/** Wait for a facade's shielded wallet to have available coins. */
export const waitForShieldedCoins = (facade: WalletFacade): Effect.Effect<void> =>
  Effect.promise(() =>
    rx.firstValueFrom(facade.state().pipe(rx.filter((s) => s.shielded.availableCoins.length > 0))),
  ).pipe(Effect.asVoid);

/** Wait for a facade's unshielded wallet to have a specific balance. */
export const waitForUnshieldedBalance = (
  facade: WalletFacade,
  tokenType: string,
  minBalance: bigint,
): Effect.Effect<bigint> =>
  Effect.promise(() =>
    rx.firstValueFrom(
      facade.state().pipe(
        rx.map((s) => s.unshielded.balances[tokenType] ?? 0n),
        rx.filter((balance) => balance >= minBalance),
      ),
    ),
  );

/**
 * Gives a facade Dust to pay fees with: lets its Night accrue Dust, registers every Night coin it holds that is not yet
 * registered, and waits until its Dust wallet holds some.
 *
 * @remarks
 *   A first registration pays its own fee out of the Dust its Night would have generated by then, so time is
 *   fast-forwarded first: with none elapsed there is nothing to pay it with. The registration is rejected when the
 *   facade holds no unregistered Night.
 */
export const registerForDust = (facade: WalletFacade, keys: WalletKeys, simulator: V9.Simulator): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* simulator.fastForward(10_000n);

    const { unshielded } = yield* Effect.promise(() =>
      rx.firstValueFrom(facade.state().pipe(rx.filter((state) => state.unshielded.availableCoins.length > 0))),
    );
    const nightUtxos = unshielded.availableCoins.filter(
      (coin) => coin.utxo.type === ledgerV9.nativeToken().raw && coin.meta.registeredForDustGeneration === false,
    );

    const registration = yield* Effect.promise(() =>
      facade.registerNightUtxosForDustGeneration(
        nightUtxos,
        keys.signatureVerifyingKey,
        keys.unshieldedKeystore.signDataAsync,
      ),
    );
    yield* Effect.promise(async () => facade.submitTransaction(await facade.finalizeRecipe(registration)));

    yield* Effect.promise(() =>
      rx.firstValueFrom(facade.state().pipe(rx.filter((state) => state.dust.availableCoins.length > 0))),
    );
  });

/**
 * A prover for the epoch a wallet with no history is in: the ledger-v8 one.
 *
 * @remarks
 *   A suite whose subject is what the facade does _around_ proving needs no proof server, so this mock-proves with
 *   ledger-v8's own primitives, which is what makes it a fake of the right shape rather than a stand in for the wrong
 *   one. It hands back something the facade can bind: the proving contract is proved-but-not-yet-bound, and `mockProve`
 *   binds as it proves.
 */
export const createV8MockProvingService = (): AnyVersionProvingService =>
  provingOnly('ledger-v8', isV8Transaction, (tx) => {
    const proven = tx.mockProve();
    // Type cast required because: `mockProve` hands back a bound transaction, and the unbound one the contract asks
    // for is stood in for by an object whose `bind` returns it.
    return Promise.resolve({
      bind: () => proven,
      serialize: () => proven.serialize(),
    } as unknown as V8UnboundTransaction);
  });
