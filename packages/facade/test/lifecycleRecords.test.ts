/*
 * This file is part of MIDNIGHT-WALLET-SDK.
 * Copyright (C) Midnight Foundation
 * SPDX-License-Identifier: Apache-2.0
 * Licensed under the Apache License, Version 2.0 (the "License");
 * You may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 * http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Every entry point that balances a transaction leaves exactly one record of it, balanced, from the moment its coins
 * are booked: nothing else says those coins are spoken for until the transaction is finalized. The record holds the
 * whole transaction the recipe finalizes into, with its proofs erased, so it names every coin that transaction spends.
 */
import * as ledger from '@midnightntwrk/ledger-v9';
import { type AnyTx, NetworkId, ProtocolVersion, WalletTransaction } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  Lifecycle,
  TransactionLifecycleServiceImpl,
} from '@midnightntwrk/wallet-sdk-capabilities/transactionLifecycle';
import { V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { Effect, Either, Option } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { BalancingRecipe, type FacadeState, type WalletFacade } from '../src/index.js';
import { lifecycleTransactionTraits, type LifecycleTx } from '../src/transaction.js';
import {
  createSimulatorWalletFactories,
  deriveWalletKeys,
  makeSimulatorFacade,
  nodeRefusal,
  nodeUnreachable,
  tokenValue,
  waitForShieldedCoins,
  waitForUnshieldedBalance,
  type SimulatorConfig,
  type WalletKeys,
} from './utils/index.js';

vi.setConfig({ testTimeout: 30_000 });

const NETWORK_ID = NetworkId.NetworkId.Undeployed;
const NIGHT = ledger.nativeToken().raw;
const SHIELDED = ledger.shieldedToken().raw;
const SEED = '0000000000000000000000000000000000000000000000000000000000000001';

/**
 * An hour ahead of the facade's own clock, on a whole second: an intent's TTL is kept to the second, and the record's
 * TTL is read off it against that clock, whose Dust grace period of three hours comes later.
 */
const ttlOn = (facade: WalletFacade): Date =>
  new Date(Math.ceil((facade.clock.now().getTime() + 60 * 60 * 1000) / 1000) * 1000);

const utxoKey = (coin: { utxo: { intentHash: string; outputNo: number } }): string =>
  `${coin.utxo.intentHash}#${coin.utxo.outputNo}`;

const lifecycleOf = (facade: WalletFacade): Effect.Effect<Lifecycle.TransactionLifecycle<LifecycleTx>> =>
  Effect.promise(() => rx.firstValueFrom(facade.transactionLifecycleService.state()));

const stateOf = (facade: WalletFacade): Effect.Effect<FacadeState> =>
  Effect.promise(() => rx.firstValueFrom(facade.state()));

/** The simulator facade runs ledger-v9 from the bottom of the version range. */
const carried = <T>(handle: AnyTx): T =>
  Either.getOrThrow(
    WalletTransaction.unwrapWithin<T>(
      handle,
      ProtocolVersion.epochOf(handle.protocolVersion, ProtocolVersion.MinSupportedVersion),
    ),
  );

/** A facade holding shielded tokens and Night, with Dust generated from its Night to pay fees with. */
const fundedFacade = (overrides: Partial<Parameters<typeof WalletFacade.init>[0]> = {}) =>
  Effect.gen(function* () {
    const keys = deriveWalletKeys(SEED, NETWORK_ID);
    const simulator = yield* V9.Simulator.init({
      genesisMints: [
        { type: 'shielded', tokenType: SHIELDED, amount: tokenValue(1_000n), recipient: keys.shieldedKeys },
        {
          type: 'unshielded',
          tokenType: NIGHT,
          amount: tokenValue(100_000n),
          recipient: keys.userAddress,
          verifyingKey: keys.signatureVerifyingKey,
        },
        {
          type: 'unshielded',
          tokenType: NIGHT,
          amount: tokenValue(100_000n),
          recipient: keys.userAddress,
          verifyingKey: keys.signatureVerifyingKey,
        },
      ],
      blockProducer: V9.immediateBlockProducer(),
    });
    const config: SimulatorConfig = { simulator, networkId: NETWORK_ID, costParameters: { feeBlocksMargin: 5 } };
    const facade = yield* makeSimulatorFacade(config, keys, createSimulatorWalletFactories(config), overrides);

    yield* waitForShieldedCoins(facade);
    yield* waitForUnshieldedBalance(facade, NIGHT, 1n);
    yield* simulator.fastForward(10_000n);

    return { facade, keys, simulator };
  });

/** Registers every Night coin for Dust generation and waits until the Dust it generates can pay fees. */
const withDust = (facade: WalletFacade, keys: WalletKeys) =>
  Effect.gen(function* () {
    const registering = yield* stateOf(facade);
    const recipe = yield* Effect.promise(() =>
      facade.registerNightUtxosForDustGeneration(
        registering.unshielded.availableCoins,
        keys.signatureVerifyingKey,
        keys.unshieldedKeystore.signDataAsync,
      ),
    );
    const registration = yield* Effect.promise(() => facade.finalizeRecipe(recipe));
    yield* Effect.promise(() => facade.submitTransaction(registration));
    yield* Effect.promise(() =>
      rx.firstValueFrom(
        facade
          .state()
          .pipe(
            rx.filter(
              (s) =>
                s.dust.availableCoins.length > 0 &&
                s.unshielded.availableCoins.length > 0 &&
                s.unshielded.pendingCoins.length === 0,
            ),
          ),
      ),
    );
  });

/**
 * A caller's transaction paying out shielded tokens and Night it does not hold, and spending `spends` of the wallet's
 * own Night when given, so balancing it books coins in both wallets and, in place, adds to what the caller spent.
 */
const callersTransaction = (
  keys: WalletKeys,
  ttl: Date,
  spends: ReadonlyArray<FacadeState['unshielded']['availableCoins'][number]> = [],
) => {
  const shieldedCoin = ledger.createShieldedCoinInfo(SHIELDED, tokenValue(1n));
  const shieldedOffer = ledger.ZswapOffer.fromOutput(
    ledger.ZswapOutput.new(shieldedCoin, 0, keys.shieldedKeys.coinPublicKey, keys.shieldedKeys.encryptionPublicKey),
    shieldedCoin.type,
    shieldedCoin.value,
  );
  const intent = ledger.Intent.new(ttl);
  intent.guaranteedUnshieldedOffer = ledger.UnshieldedOffer.new(
    spends.map((coin) => ({ ...coin.utxo, owner: keys.signatureVerifyingKey })),
    [
      {
        owner: keys.userAddress,
        type: NIGHT,
        value: spends.reduce((sum, coin) => sum + coin.utxo.value, 0n) + tokenValue(1n),
      },
    ],
    [],
  );
  return ledger.Transaction.fromParts(NETWORK_ID, shieldedOffer, undefined, intent);
};

/**
 * A caller's transaction paying out shielded tokens it does not hold and carrying no intent: an unbound transaction's
 * intents are already proven, so the unshielded wallet does not balance it in place, and only balancing books here.
 */
const callersShieldedTransaction = (keys: WalletKeys) => {
  const shieldedCoin = ledger.createShieldedCoinInfo(SHIELDED, tokenValue(1n));
  return ledger.Transaction.fromParts(
    NETWORK_ID,
    ledger.ZswapOffer.fromOutput(
      ledger.ZswapOutput.new(shieldedCoin, 0, keys.shieldedKeys.coinPublicKey, keys.shieldedKeys.encryptionPublicKey),
      shieldedCoin.type,
      shieldedCoin.value,
    ),
  );
};

const unproven = (tx: ledger.UnprovenTransaction) =>
  WalletTransaction.adopt('Unproven', tx, ProtocolVersion.MinSupportedVersion);
const unbound = (tx: ledger.UnprovenTransaction) =>
  WalletTransaction.adopt('Unbound', tx.mockProve(), ProtocolVersion.MinSupportedVersion);
const finalized = (tx: ledger.UnprovenTransaction) =>
  WalletTransaction.adopt('Finalized', tx.mockProve().bind(), ProtocolVersion.MinSupportedVersion);

/**
 * The forms the simulator finalizes into: its prover erases proofs, so a recipe whose caller part is to be merged with
 * a finalized balancing part must carry the caller's transaction erased too, or the two forms cannot merge.
 */
const simulatedFinalized = (tx: ledger.UnprovenTransaction) =>
  WalletTransaction.adopt('Finalized', tx.eraseProofs().bind(), ProtocolVersion.MinSupportedVersion);
const simulatedUnbound = (tx: ledger.UnprovenTransaction) =>
  WalletTransaction.adopt('Unbound', tx.eraseProofs(), ProtocolVersion.MinSupportedVersion);

type Built = Readonly<{ recipe: BalancingRecipe; callersCoins: readonly string[] }>;

/**
 * Builds through one entry point, then returns the one record the call added, beside what the call booked: the
 * unshielded coins and the number of shielded coins it moved out of the spendable set.
 */
const balancedThrough = (facade: WalletFacade, build: () => Promise<Built>) =>
  Effect.gen(function* () {
    const before = yield* stateOf(facade);
    const recordsBefore = (yield* lifecycleOf(facade)).records;

    const { recipe, callersCoins } = yield* Effect.promise(build);

    const after = yield* stateOf(facade);
    const isNew = (record: Lifecycle.LifecycleRecord<LifecycleTx>): boolean =>
      !recordsBefore.some((earlier) => earlier.identifiers.some((id) => record.identifiers.includes(id)));
    const added = (yield* lifecycleOf(facade)).records.filter(isNew);
    const stillAvailable = new Set(after.unshielded.availableCoins.map(utxoKey));
    const bookedUnshielded = before.unshielded.availableCoins.map(utxoKey).filter((id) => !stillAvailable.has(id));
    const bookedShielded = before.shielded.availableCoins.length - after.shielded.availableCoins.length;
    const parts = BalancingRecipe.getTransactions(recipe);
    // A finalized transaction is past balancing, so balancing it records its balancing part alone.
    const balancedParts = recipe.type === 'FINALIZED_TRANSACTION' ? [recipe.balancingTransaction] : parts;
    const identifiers = balancedParts.flatMap((part) => carried<{ identifiers(): string[] }>(part).identifiers());

    const intentTtls = parts.flatMap((part) => [
      ...(carried<{ intents?: ReadonlyMap<number, { ttl: Date }> }>(part).intents?.values() ?? []),
    ]);
    const intentTtl = new Date(Math.min(...intentTtls.map((intent) => intent.ttl.getTime())));

    return { added, bookedUnshielded, bookedShielded, callersCoins, identifiers, parts, intentTtl };
  });

/** Checks the record a balancing call left against what the call booked and the recipe it returned. */
const expectOneBalancedRecord = (result: Effect.Effect.Success<ReturnType<typeof balancedThrough>>, ttl: Date) => {
  const { added, bookedUnshielded, bookedShielded, callersCoins, identifiers, parts } = result;

  expect(added).toHaveLength(1);
  const [record] = added;
  expect(record.state).toStrictEqual({ _tag: 'Balanced' });
  expect([...record.identifiers].sort()).toStrictEqual([...identifiers].sort());
  expect([...record.inputs.unshielded].sort()).toStrictEqual([...bookedUnshielded, ...callersCoins].sort());
  expect(record.inputs.shielded ?? []).toHaveLength(bookedShielded);
  expect(record.ttl).toStrictEqual(ttl);
  expect(record.protocolVersion).toStrictEqual(Option.some(parts[0].protocolVersion));
  expect(Option.isSome(record.tx)).toBe(true);
};

describe('A balanced transaction’s lifecycle record', () => {
  it.each([
    {
      entryPoint: 'transferTransaction',
      build: (facade: WalletFacade, _keys: WalletKeys, ttl: Date) => async (): Promise<Built> => {
        const [shieldedAddress, unshieldedAddress] = await Promise.all([
          facade.shielded.getAddress(),
          facade.unshielded.getAddress(),
        ]);
        const recipe = await facade.transferTransaction(
          [
            {
              type: 'shielded',
              outputs: [{ type: SHIELDED, receiverAddress: shieldedAddress, amount: tokenValue(1n) }],
            },
            {
              type: 'unshielded',
              outputs: [{ type: NIGHT, receiverAddress: unshieldedAddress, amount: tokenValue(1n) }],
            },
          ],
          { ttl },
        );
        return { recipe, callersCoins: [] };
      },
    },
    {
      entryPoint: 'initSwap',
      build: (facade: WalletFacade, _keys: WalletKeys, ttl: Date) => async (): Promise<Built> => {
        const unshieldedAddress = await facade.unshielded.getAddress();
        const recipe = await facade.initSwap(
          { shielded: { [SHIELDED]: tokenValue(1n) } },
          [
            {
              type: 'unshielded',
              outputs: [{ type: NIGHT, amount: tokenValue(1n), receiverAddress: unshieldedAddress }],
            },
          ],
          { ttl, payFees: true },
        );
        return { recipe, callersCoins: [] };
      },
    },
    {
      entryPoint: 'balanceFinalizedTransaction',
      build: (facade: WalletFacade, keys: WalletKeys, ttl: Date) => async (): Promise<Built> => ({
        recipe: await facade.balanceFinalizedTransaction(finalized(callersTransaction(keys, ttl)), { ttl }),
        callersCoins: [],
      }),
    },
    {
      entryPoint: 'balanceUnboundTransaction',
      build: (facade: WalletFacade, keys: WalletKeys, ttl: Date) => async (): Promise<Built> => ({
        recipe: await facade.balanceUnboundTransaction(unbound(callersShieldedTransaction(keys)), { ttl }),
        callersCoins: [],
      }),
    },
    {
      entryPoint: 'balanceUnprovenTransaction',
      build: (facade: WalletFacade, keys: WalletKeys, ttl: Date) => async (): Promise<Built> => ({
        recipe: await facade.balanceUnprovenTransaction(unproven(callersTransaction(keys, ttl)), { ttl }),
        callersCoins: [],
      }),
    },
  ])('should be left by $entryPoint, balanced, naming the coins it booked and the TTL it was given', ({ build }) =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade();
      yield* withDust(facade, keys);

      const ttl = ttlOn(facade);

      expectOneBalancedRecord(yield* balancedThrough(facade, build(facade, keys, ttl)), ttl);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  // In-place balancing hands back the caller's transaction with the wallet's inputs added: the record names every
  // coin that transaction spends, the caller's as well as the ones balancing booked, because each stays spent by it
  // until the record ends.
  it('should name every coin a transaction balanced in place spends, the caller’s as well as the wallet’s', () =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade();
      yield* withDust(facade, keys);
      const ttl = ttlOn(facade);
      // A transaction of the caller's own, built through the wallet, books the coin the caller then reuses: the state a
      // caller's coin is in when it hands the wallet a transaction that already spends it.
      const unshieldedAddress = yield* Effect.promise(() => facade.unshielded.getAddress());
      yield* Effect.promise(() =>
        facade.transferTransaction(
          [
            {
              type: 'unshielded',
              outputs: [{ type: NIGHT, receiverAddress: unshieldedAddress, amount: tokenValue(1n) }],
            },
          ],
          { ttl, payFees: false },
        ),
      );
      const [callersCoin] = (yield* stateOf(facade)).unshielded.pendingCoins;

      const result = yield* balancedThrough(facade, async () => ({
        recipe: await facade.balanceUnprovenTransaction(unproven(callersTransaction(keys, ttl, [callersCoin])), {
          ttl,
        }),
        callersCoins: [utxoKey(callersCoin)],
      }));

      expect(result.bookedUnshielded).not.toContain(utxoKey(callersCoin));
      expectOneBalancedRecord(result, ttl);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should be left by registerNightUtxosForDustGeneration, naming the Night coins it registers', () =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade();
      const registering = yield* stateOf(facade);

      const result = yield* balancedThrough(facade, async () => ({
        recipe: await facade.registerNightUtxosForDustGeneration(
          registering.unshielded.availableCoins,
          keys.signatureVerifyingKey,
          keys.unshieldedKeystore.signDataAsync,
        ),
        callersCoins: [],
      }));

      // A Dust action is built with the facade's own TTL, so the record's is the one its intent carries.
      expectOneBalancedRecord(result, result.intentTtl);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should be left by deregisterFromDustGeneration, naming the Night coins it deregisters', () =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade();
      yield* withDust(facade, keys);
      const registered = (yield* stateOf(facade)).unshielded.availableCoins.filter(
        (coin) => coin.meta.registeredForDustGeneration,
      );
      expect(registered.length).toBeGreaterThan(0);

      const result = yield* balancedThrough(facade, async () => ({
        recipe: await facade.deregisterFromDustGeneration(
          registered,
          keys.signatureVerifyingKey,
          keys.unshieldedKeystore.signDataAsync,
        ),
        callersCoins: [],
      }));

      // A Dust action is built with the facade's own TTL, so the record's is the one its intent carries.
      expectOneBalancedRecord(result, result.intentTtl);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/** The records that hold any identifier of `tx`. */
const recordsCovering = (lifecycle: Lifecycle.TransactionLifecycle<LifecycleTx>, tx: AnyTx) => {
  const ids = carried<{ identifiers(): string[] }>(tx).identifiers();
  return lifecycle.records.filter((record) => record.identifiers.some((id) => ids.includes(id)));
};

describe('A finalized transaction’s lifecycle record', () => {
  it.each([
    {
      recipe: 'an unproven recipe of one part',
      balance: (facade: WalletFacade, _keys: WalletKeys, ttl: Date) =>
        facade.unshielded
          .getAddress()
          .then((address) =>
            facade.transferTransaction(
              [{ type: 'unshielded', outputs: [{ type: NIGHT, receiverAddress: address, amount: tokenValue(1n) }] }],
              { ttl },
            ),
          ),
    },
    {
      recipe: 'a finalized recipe of two parts',
      balance: (facade: WalletFacade, keys: WalletKeys, ttl: Date) =>
        facade.balanceFinalizedTransaction(simulatedFinalized(callersShieldedTransaction(keys)), { ttl }),
    },
    {
      recipe: 'an unbound recipe',
      balance: (facade: WalletFacade, keys: WalletKeys, ttl: Date) =>
        facade.balanceUnboundTransaction(simulatedUnbound(callersShieldedTransaction(keys)), { ttl }),
    },
  ])(
    'should fold $recipe into one finalized record holding the finalized transaction, begun when it was balanced by the facade’s clock',
    ({ balance }) =>
      Effect.gen(function* () {
        const { facade, keys } = yield* fundedFacade();
        yield* withDust(facade, keys);
        const ttl = ttlOn(facade);
        const balancedAt = facade.clock.now();

        const recipe = yield* Effect.promise((): Promise<BalancingRecipe> => balance(facade, keys, ttl));
        const finalizedTx = yield* Effect.promise(() => facade.finalizeRecipe(recipe));

        const records = recordsCovering(yield* lifecycleOf(facade), finalizedTx);
        expect(records).toHaveLength(1);
        const [record] = records;
        expect(record.state).toStrictEqual({ _tag: 'Finalized' });
        expect([...record.identifiers].sort()).toStrictEqual(
          [...carried<{ identifiers(): string[] }>(finalizedTx).identifiers()].sort(),
        );
        expect(
          Option.map(record.tx, (held) => Buffer.from(held.transaction.serialize()).toString('hex')),
        ).toStrictEqual(
          Option.some(Buffer.from(carried<{ serialize(): Uint8Array }>(finalizedTx).serialize()).toString('hex')),
        );
        expect(record.createdAt.epochMillis).toBe(balancedAt.getTime());
        expect(record.submittedAt).toStrictEqual(Option.none());
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('should show in the facade’s state as balanced with no transaction, then as finalized with the finalized transaction and no submission time', () =>
    Effect.gen(function* () {
      const { facade } = yield* fundedFacade();
      const entriesFor = (state: FacadeState, tx: AnyTx) => {
        const ids = carried<{ identifiers(): string[] }>(tx).identifiers();
        return state.lifecycle.filter((entry) => entry.identifiers.some((id) => ids.includes(id)));
      };
      const bytesOf = (handle: AnyTx): string =>
        Buffer.from(carried<{ serialize(): Uint8Array }>(handle).serialize()).toString('hex');

      const recipe = yield* Effect.promise(() => selfTransfer(facade, ttlOn(facade)));
      const [part] = BalancingRecipe.getTransactions(recipe);
      const balancedEntries = entriesFor(yield* stateOf(facade), part);
      expect(balancedEntries.map((entry) => [entry.status, entry.transaction, entry.submittedAt])).toStrictEqual([
        [{ _tag: 'Balanced' }, Option.none(), Option.none()],
      ]);

      const finalizedTx = yield* Effect.promise(() => facade.finalizeRecipe(recipe));
      const finalizedEntries = entriesFor(yield* stateOf(facade), finalizedTx);
      expect(finalizedEntries.map((entry) => [entry.status, entry.submittedAt])).toStrictEqual([
        [{ _tag: 'Finalized' }, Option.none()],
      ]);
      expect(finalizedEntries.map((entry) => Option.map(entry.transaction, bytesOf))).toStrictEqual([
        Option.some(bytesOf(finalizedTx)),
      ]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should begin a finalized record for a transaction the facade did not balance, when the facade’s clock says', () =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade();
      const finalizedAt = facade.clock.now();

      const finalizedTx = yield* Effect.promise(() =>
        facade.finalizeTransaction(unproven(callersShieldedTransaction(keys))),
      );

      const records = recordsCovering(yield* lifecycleOf(facade), finalizedTx);
      expect(records.map((record) => record.state)).toStrictEqual([{ _tag: 'Finalized' }]);
      expect(records.map((record) => record.createdAt.epochMillis)).toStrictEqual([finalizedAt.getTime()]);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('A submitted transaction’s lifecycle record', () => {
  it('should move the finalized record to submitted at the time the facade’s clock shows when it is submitted, keeping when it began', () =>
    Effect.gen(function* () {
      const { facade, keys, simulator } = yield* fundedFacade();
      yield* withDust(facade, keys);
      const ttl = ttlOn(facade);
      const balancedAt = facade.clock.now();
      const address = yield* Effect.promise(() => facade.unshielded.getAddress());
      const recipe = yield* Effect.promise(() =>
        facade.transferTransaction(
          [{ type: 'unshielded', outputs: [{ type: NIGHT, receiverAddress: address, amount: tokenValue(1n) }] }],
          { ttl },
        ),
      );
      const finalizedTx = yield* Effect.promise(() => facade.finalizeRecipe(recipe));

      yield* simulator.fastForward(60n);
      const submittedAt = facade.clock.now();
      expect(submittedAt.getTime()).toBeGreaterThan(balancedAt.getTime());
      yield* Effect.promise(() => facade.submitTransaction(finalizedTx));

      const records = recordsCovering(yield* lifecycleOf(facade), finalizedTx);
      expect(records.map((record) => record.state)).toStrictEqual([{ _tag: 'Submitted' }]);
      expect(records.map((record) => Option.map(record.submittedAt, (at) => at.epochMillis))).toStrictEqual([
        Option.some(submittedAt.getTime()),
      ]);
      expect(records.map((record) => record.createdAt.epochMillis)).toStrictEqual([balancedAt.getTime()]);
    }).pipe(Effect.scoped, Effect.runPromise));
});

/** An unshielded transfer to the wallet's own address, paying no fee, so no Dust is needed to build it. */
const selfTransfer = (facade: WalletFacade, ttl: Date, amount = tokenValue(1n)) =>
  facade.unshielded
    .getAddress()
    .then((address) =>
      facade.transferTransaction(
        [{ type: 'unshielded', outputs: [{ type: NIGHT, receiverAddress: address, amount }] }],
        { ttl, payFees: false },
      ),
    );

describe('A reverted transaction’s lifecycle record', () => {
  it.each([
    {
      reverting: 'a balanced recipe',
      revert: (facade: WalletFacade, recipe: BalancingRecipe) => facade.revert(recipe).then(() => recipe),
    },
    {
      reverting: 'a finalized transaction',
      revert: (facade: WalletFacade, recipe: BalancingRecipe) =>
        facade.finalizeRecipe(recipe).then((finalizedTx) => facade.revert(finalizedTx).then(() => recipe)),
    },
  ])('should end as reverted when $reverting is reverted, because no chain will be asked to include it', ({ revert }) =>
    Effect.gen(function* () {
      const { facade } = yield* fundedFacade();
      const recipe = yield* Effect.promise(() => selfTransfer(facade, ttlOn(facade)));

      yield* Effect.promise(() => revert(facade, recipe));

      const [part] = BalancingRecipe.getTransactions(recipe);
      expect(recordsCovering(yield* lifecycleOf(facade), part).map((record) => record.state)).toStrictEqual([
        { _tag: 'Reverted' },
      ]);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('should end as reverted when the node refuses it, because the facade gives its coins back', () =>
    Effect.gen(function* () {
      const refusal = yield* Effect.promise(() => nodeRefusal('the node refused the transaction'));
      const { facade } = yield* fundedFacade({
        submissionService: () => ({
          // Refuses every submission, whichever status it was asked to wait for.
          submitTransaction: (): Promise<never> => Promise.reject(refusal),
          close: () => Promise.resolve(),
        }),
      });
      const recipe = yield* Effect.promise(() => selfTransfer(facade, ttlOn(facade)));
      const finalizedTx = yield* Effect.promise(() => facade.finalizeRecipe(recipe));

      const failure = yield* Effect.flip(Effect.tryPromise(() => facade.submitTransaction(finalizedTx)));

      expect(failure.error).toBe(refusal);
      expect(recordsCovering(yield* lifecycleOf(facade), finalizedTx).map((record) => record.state)).toStrictEqual([
        { _tag: 'Reverted' },
      ]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should await an answer again when a submission that threw is retried and goes through, because the transaction is in flight', () =>
    Effect.gen(function* () {
      const attempts = { count: 0 };
      const unreachable = yield* Effect.promise(() => nodeUnreachable('the node was unreachable'));
      const { facade } = yield* fundedFacade({
        submissionService: () => ({
          // Refuses the first submission only, as a node that was briefly unreachable does.
          submitTransaction: (): Promise<never> =>
            ++attempts.count === 1 ? Promise.reject(unreachable) : new Promise<never>(() => undefined),
          close: () => Promise.resolve(),
        }),
      });
      const recipe = yield* Effect.promise(() => selfTransfer(facade, ttlOn(facade)));
      const finalizedTx = yield* Effect.promise(() => facade.finalizeRecipe(recipe));
      yield* Effect.flip(Effect.tryPromise(() => facade.submitTransaction(finalizedTx)));
      expect(recordsCovering(yield* lifecycleOf(facade), finalizedTx).map((record) => record.state)).toStrictEqual([
        { _tag: 'Reverted' },
      ]);

      // The retry is in flight: it has been handed to the node and no answer has come back.
      void facade.submitTransaction(finalizedTx);
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));

      expect(attempts.count).toBe(2);
      expect(recordsCovering(yield* lifecycleOf(facade), finalizedTx).map((record) => record.state)).toStrictEqual([
        { _tag: 'Submitted' },
      ]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should not be left live by a builder that fails, because the builder gives back what it booked', () =>
    Effect.gen(function* () {
      const { facade } = yield* fundedFacade();
      const recordsBefore = (yield* lifecycleOf(facade)).records;

      yield* Effect.flip(Effect.tryPromise(() => selfTransfer(facade, ttlOn(facade), tokenValue(10_000_000n))));

      expect((yield* lifecycleOf(facade)).records).toStrictEqual(recordsBefore);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('A lifecycle service the application restores from the store it kept', () => {
  // The simulator's clock is far from the system's, so a record stamped by any other clock shows it at once.
  it('should stamp its records with the facade’s clock, which the facade hands the factory that builds it', () =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade({
        transactionLifecycleService: (configuration, { clock }) =>
          TransactionLifecycleServiceImpl.restore(
            Lifecycle.serialize(Lifecycle.empty<LifecycleTx>(), lifecycleTransactionTraits(configuration.forks)),
            lifecycleTransactionTraits(configuration.forks),
            configuration,
            clock,
          ),
      });
      const finalizedAt = facade.clock.now();
      expect(Math.abs(finalizedAt.getTime() - Date.now())).toBeGreaterThan(60_000);

      const finalizedTx = yield* Effect.promise(() =>
        facade.finalizeTransaction(unproven(callersShieldedTransaction(keys))),
      );

      expect(
        recordsCovering(yield* lifecycleOf(facade), finalizedTx).map((record) => record.createdAt.epochMillis),
      ).toStrictEqual([finalizedAt.getTime()]);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('The lifecycle store the application saves through the facade', () => {
  // An unproven transaction carries every proof preimage: the coin and Dust secret keys, coin values and nonces. The
  // store must hold a balanced transaction with its proofs erased, so no saved string carries a secret.
  it('should hold no proof preimage for a balanced spend, only the transaction with its proofs erased', () =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade();
      yield* withDust(facade, keys);
      const shieldedAddress = yield* Effect.promise(() => facade.shielded.getAddress());
      yield* Effect.promise(() =>
        facade.transferTransaction(
          [
            {
              type: 'shielded',
              outputs: [{ type: SHIELDED, receiverAddress: shieldedAddress, amount: tokenValue(1n) }],
            },
          ],
          { ttl: ttlOn(facade) },
        ),
      );

      const saved = JSON.parse(yield* Effect.promise(() => facade.transactionLifecycleService.serializeState())) as {
        records: readonly { state: { _tag: string }; tx?: string; txForm?: string }[];
      };
      const balanced = saved.records.filter((record) => record.state._tag === 'Balanced');
      const bytesOf = (record: { tx?: string }) => Buffer.from(record.tx ?? '', 'hex');

      expect(balanced).toHaveLength(1);
      expect(balanced.map((record) => record.txForm)).toStrictEqual(['Erased']);
      expect(balanced.map((record) => bytesOf(record).toString('latin1').includes('proof-preimage'))).toStrictEqual([
        false,
      ]);
      expect(() =>
        ledger.Transaction.deserialize('signature', 'no-proof', 'no-binding', bytesOf(balanced[0])),
      ).not.toThrow();
    }).pipe(Effect.scoped, Effect.runPromise));

  // Saving through the service writes with the traits the facade built it with, so the application never picks a set:
  // the facade's records hold proof-erased and finalized transactions, which only the facade's own traits can write.
  it('should be saved by the facade’s own service, and restore every record it held', () =>
    Effect.gen(function* () {
      const { facade, keys } = yield* fundedFacade();
      yield* Effect.promise(() => facade.finalizeTransaction(unproven(callersShieldedTransaction(keys))));
      const held = yield* lifecycleOf(facade);
      expect(held.records).not.toHaveLength(0);

      const saved = yield* Effect.promise(() => facade.transactionLifecycleService.serializeState());

      // A ledger transaction is a WASM object, which two separate reads never make the same object: each record is
      // compared field by field, its transaction by its bytes, the form it is held in, and its stamp.
      const comparable = (lifecycle: Lifecycle.TransactionLifecycle<LifecycleTx>) =>
        lifecycle.records.map((record) => ({
          ...record,
          tx: Option.map(record.tx, (tx) => ({
            bytes: Buffer.from(tx.transaction.serialize()).toString('hex'),
            form: tx.form,
            protocolVersion: tx.protocolVersion,
          })),
        }));

      // Read back as an application restoring it would: with the facade's traits at the facade's own schedule, which
      // for the simulator facade puts forks.v9 at the bottom of the range.
      expect(
        Either.map(
          Lifecycle.deserialize(
            saved,
            lifecycleTransactionTraits({
              v9: ProtocolVersion.MinSupportedVersion,
              v10: ProtocolVersion.V10NativeForkVersion,
            }),
          ),
          comparable,
        ),
      ).toStrictEqual(Either.right(comparable(held)));
    }).pipe(Effect.scoped, Effect.runPromise));
});
