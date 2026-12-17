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
 * A shielded wallet at the v10 fork: where it starts, how it hands over, and what it builds on ledger-v10.
 *
 * @remarks
 *   The wallet is the one the package ships, registered with all three variants, on a chain whose schedule puts
 *   `forks.v10` within reach. Everything is asserted by comparison with the schedule and never by the native numbers:
 *   which protocol version a chain reports is a property of the chain.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
} from '@midnightntwrk/wallet-sdk-address-format';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { V10, V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { Effect, Option } from 'effect';
import * as rx from 'rxjs';
import { describe, expect, it } from 'vitest';
import { V2Tag } from '../v2/index.js';
import { V3Tag } from '../v3/index.js';
import { coinValues, totalValue } from './forkWalletAssertions.js';
import { type MintedCoin, makePayingV9Chain, mintable } from './translationStub.js';
import { makeV10ForkWallet } from './v10ForkHarness.js';

const networkId = NetworkId.NetworkId.Undeployed;

const forks: ProtocolVersion.ForkSchedule = {
  v9: ProtocolVersion.ProtocolVersion(7n),
  v10: ProtocolVersion.ProtocolVersion(11n),
};
/** A chain on ledger-v9: past `forks.v9`, short of `forks.v10`. */
const v9Version = ProtocolVersion.ProtocolVersion(9n);
/** A chain past `forks.v10` — deliberately past it rather than exactly at it. */
const v10Version = ProtocolVersion.ProtocolVersion(12n);

const seed = Buffer.alloc(32, 42);
const otherSeed = Buffer.alloc(32, 43);

const walletValues = [100n, 200n] as const;
const walletTotal = walletValues.reduce((sum, value) => sum + value, 0n);

const walletRecipient = () => {
  const keys = ledgerV10.ZswapSecretKeys.fromSeed(seed);
  return { coinPublicKey: keys.coinPublicKey, encryptionPublicKey: keys.encryptionPublicKey };
};

const strangerAddress = (): ShieldedAddress => {
  const stranger = ledgerV10.ZswapSecretKeys.fromSeed(otherSeed);
  return new ShieldedAddress(
    ShieldedCoinPublicKey.fromHexString(stranger.coinPublicKey),
    ShieldedEncryptionPublicKey.fromHexString(stranger.encryptionPublicKey),
  );
};

const chainCoins = (): readonly MintedCoin[] =>
  walletValues.map((value) => mintable(ledgerV9.shieldedToken().raw, value, walletRecipient()));

/** The ledger-v10 transaction that pays `coin`: one output, therefore one commitment. */
const v10Payment = (coin: MintedCoin): ledgerV10.ProofErasedTransaction => {
  const output = ledgerV10.ZswapOutput.new(
    { type: coin.type, nonce: coin.nonce, value: coin.value },
    0,
    coin.recipient.coinPublicKey,
    coin.recipient.encryptionPublicKey,
  );
  const offer = ledgerV10.ZswapOffer.fromOutput<ledgerV10.PreProof>(output, coin.type, coin.value);
  return ledgerV10.Transaction.fromParts(networkId, offer).eraseProofs();
};

/** A ledger-v10 chain stamped with `version` from its genesis block, paying `coins` one per block. */
const v10ChainAt = (version: ProtocolVersion.ProtocolVersion, coins: readonly MintedCoin[]) =>
  Effect.gen(function* () {
    const chain = yield* V10.Simulator.init({
      networkId,
      protocolVersion: version,
      blockProducer: V10.immediateBlockProducer(undefined, V10.genesisStrictness),
    });
    yield* Effect.forEach(coins, (coin) => chain.submitTransaction(v10Payment(coin)), { discard: true });
    return chain;
  });

/** A ledger-v9 chain stamped with `version` from its genesis block, paying `coins` one per block. */
const v9ChainAt = (version: ProtocolVersion.ProtocolVersion, coins: readonly MintedCoin[]) =>
  Effect.gen(function* () {
    const genesisTime = new Date(0);
    return yield* makePayingV9Chain({
      networkId,
      protocolVersion: version,
      genesisBlockNumber: 0n,
      genesisTime,
      blockProducer: V9.immediateBlockProducer(undefined, V9.genesisStrictness),
      coins,
    });
  });

const chainReporting =
  (version: ProtocolVersion.ProtocolVersion): ChainVersionProbe =>
  () =>
    Promise.resolve(version);

/** A wallet started on a ledger-v10 chain that has paid it, and synced to hold what it was paid. */
const syncedOnV10 = Effect.gen(function* () {
  const v10 = yield* v10ChainAt(v10Version, chainCoins());
  const v9 = yield* v9ChainAt(v9Version, []);
  const wallet = yield* makeV10ForkWallet({
    v9,
    v10: Effect.succeed(v10),
    networkId,
    forks,
    seed,
    chainVersionProbe: chainReporting(v10Version),
  });
  yield* Effect.addFinalizer(() => wallet.stop);
  yield* wallet.start;
  const synced = yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
  return { wallet, synced };
});

describe('a shielded wallet that asks the chain where it is starting, at the v10 fork', () => {
  it('starts on the V3 variant of a chain past forks.v10, without a hand-over at all', async () =>
    Effect.gen(function* () {
      const v10 = yield* v10ChainAt(v10Version, chainCoins());
      const v9 = yield* v9ChainAt(v9Version, []);
      const wallet = yield* makeV10ForkWallet({
        v9,
        v10: Effect.succeed(v10),
        networkId,
        forks,
        seed,
        chainVersionProbe: chainReporting(v10Version),
      });
      yield* Effect.addFinalizer(() => wallet.stop);

      // Before sync has started, the variant is already the ledger-v10 one, at the version the chain answered.
      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect((yield* wallet.currentState).version).toBe(v10Version);

      yield* wallet.start;

      const synced = yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
      expect(coinValues(synced.state)).toEqual([...walletValues]);
      expect(synced.version).toBeGreaterThanOrEqual(forks.v10);
      expect(yield* wallet.migration).toStrictEqual(Option.none());
      expect(yield* wallet.activeTag).toBe(V3Tag);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('starts on the V2 variant of a chain between forks.v9 and forks.v10', async () =>
    Effect.gen(function* () {
      const v9 = yield* v9ChainAt(v9Version, chainCoins());
      const v10 = yield* v10ChainAt(forks.v10, []);
      const wallet = yield* makeV10ForkWallet({
        v9,
        v10: Effect.succeed(v10),
        networkId,
        forks,
        seed,
        chainVersionProbe: chainReporting(v9Version),
      });
      yield* Effect.addFinalizer(() => wallet.stop);

      expect(yield* wallet.activeTag).toBe(V2Tag);

      yield* wallet.start;

      const synced = yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);
      expect(synced.version).toBeLessThan(forks.v10);
      expect(yield* wallet.activeTag).toBe(V2Tag);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('a shielded wallet on a ledger-v9 chain that reaches forks.v10', () => {
  it('hands over to the V3 variant, carrying the coins it read on ledger-v9 and its identity', async () =>
    Effect.gen(function* () {
      const v9 = yield* v9ChainAt(v9Version, chainCoins());
      const v10 = yield* v10ChainAt(forks.v10, []);
      const wallet = yield* makeV10ForkWallet({
        v9,
        v10: Effect.succeed(v10),
        networkId,
        forks,
        seed,
        chainVersionProbe: chainReporting(v9Version),
      });
      yield* Effect.addFinalizer(() => wallet.stop);
      yield* wallet.start;
      yield* wallet.awaitState((state) => totalValue(state.state) === walletTotal);

      // The next block the ledger-v9 chain produces is stamped with forks.v10: the chain has reached the v10 fork.
      const nextHeight = (yield* v9.query(V9.getCurrentBlockNumber)) + 1n;
      yield* v9.scheduleFork(nextHeight, forks.v10);
      yield* v9.produceEmptyBlock();

      const migration = yield* wallet.awaitMigration;

      expect(migration.from.protocolVersion).toBeGreaterThanOrEqual(forks.v10);
      expect(migration.to.coinCount).toBe(walletValues.length);
      expect(migration.to.coinPublicKey).toBe(ledgerV10.ZswapSecretKeys.fromSeed(seed).coinPublicKey);
      expect(migration.to.coinPublicKey).toBe(migration.from.coinPublicKey);

      const crossed = yield* wallet.awaitState((state) => state.version >= forks.v10);
      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect(coinValues(crossed.state)).toEqual([...walletValues]);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('a shielded wallet on the V3 variant', () => {
  it('restores a snapshot it wrote onto the V3 variant, with what it held', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedOnV10;

      const snapshot = yield* Effect.promise(() => wallet.shielded.serializeState());
      const restored = wallet.walletClass.restore(snapshot);
      yield* Effect.addFinalizer(() => Effect.promise(() => restored.stop()));

      const tag = yield* restored.runtime.currentVariant.pipe(
        Effect.map((current) => current.runningVariant.__polyTag__),
      );
      expect(tag).toBe(V3Tag);
      const state = yield* Effect.promise(() => rx.firstValueFrom(restored.state));
      expect(state.balances[ledgerV10.shieldedToken().raw]).toBe(walletTotal);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('stamps a transaction it builds with forks.v10, the floor of the ledger-v10 epoch', async () =>
    Effect.gen(function* () {
      const { wallet } = yield* syncedOnV10;

      const built = yield* Effect.promise(() =>
        wallet.shielded.transferTransaction([
          { amount: 1n, type: ledgerV10.shieldedToken().raw, receiverAddress: strangerAddress() },
        ]),
      );

      expect(built.protocolVersion).toBe(forks.v10);
    }).pipe(Effect.scoped, Effect.runPromise));
});
