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
 * A shielded wallet following one chain from ledger-v8 through ledger-v9 to ledger-v10, carrying its own coins.
 *
 * @remarks
 *   `forkSimulation.test.ts` proves the v9 fork in depth; this proves the wallet goes on across the v10 fork too. A
 *   ledger-v8 chain pays the wallet, the chain hands over to ledger-v9 at `forks.v9`, pays it again there, and hands
 *   over to ledger-v10 at `forks.v10`. Neither later chain re-announces anything — each opens holding the tree the
 *   chain before it ended with — so a wallet that arrives on ledger-v10 holding every coin has carried its state
 *   through both migrations, V1 to V2 and V2 to V3.
 *
 *   Unit tier: both translations are the stand-ins of `translationStub.ts`, which rebuild each tree by re-paying the same
 *   coins on a throwaway chain of the next ledger version.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { ForkSimulator, V10, V8, V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { Effect, type Scope } from 'effect';
import { describe, expect, it } from 'vitest';
import { V3Tag } from '../v3/index.js';
import { type ForkWallet, makeForkWallet } from './forkHarness.js';
import {
  type MintedCoin,
  mintable,
  translationStub,
  v10Payment,
  simulatedV10ChainRoot,
  v10TranslationStub,
  v8Payment,
  v9Payment,
} from './translationStub.js';
import { coinIndices, coinValues, merkleRoot, totalValue, treeSize } from './forkWalletAssertions.js';

const networkId = NetworkId.NetworkId.Undeployed;

/** Both boundaries, as heights and as the versions the wallet registers its variants at. Arbitrary on purpose. */
const v9ForkVersion = ProtocolVersion.ProtocolVersion(7n);
const v10ForkVersion = ProtocolVersion.ProtocolVersion(9n);
const v9ForkBlock = 4n;
const v10ForkBlock = 8n;

const seed = Buffer.alloc(32, 42);

const recipientOf = (fromSeed: Buffer) => {
  const keys = ledgerV9.ZswapSecretKeys.fromSeed(fromSeed);
  return { coinPublicKey: keys.coinPublicKey, encryptionPublicKey: keys.encryptionPublicKey };
};

/** What each epoch pays: the wallet twice below `forks.v9`, a stranger in between, and the wallet once more after it. */
const epochCoins = (): Readonly<{ v8: readonly MintedCoin[]; v9: readonly MintedCoin[] }> => {
  const tokenType = ledgerV8.shieldedToken().raw;
  const us = recipientOf(seed);
  const them = recipientOf(Buffer.alloc(32, 43));
  return {
    v8: [mintable(tokenType, 100n, us), mintable(tokenType, 50n, them), mintable(tokenType, 200n, us)],
    v9: [mintable(tokenType, 300n, us)],
  };
};

/**
 * Where the wallet's coins sit once both earlier epochs have paid it: the stranger's coin takes index 1, so a tree that
 * lost or re-ordered a commitment moves the wallet's coins off these.
 */
const walletValuesAcrossBothForks = [100n, 200n, 300n];
const walletIndicesAcrossBothForks = [0n, 2n, 3n];
const treeSizeAcrossBothForks = 4n;

const valueTo = (coins: readonly MintedCoin[]): bigint =>
  coins
    .filter((coin) => coin.recipient.coinPublicKey === recipientOf(seed).coinPublicKey)
    .reduce((sum, coin) => sum + coin.value, 0n);

/** A chain crossing both forks, each later chain opening with the tree the chain before it ended with. */
const chainCrossingBothForks = (
  coins: ReturnType<typeof epochCoins>,
): Effect.Effect<ForkSimulator, never, Scope.Scope> =>
  ForkSimulator.init({
    networkId,
    forks: {
      v9: { block: v9ForkBlock, version: v9ForkVersion, translator: translationStub({ networkId, coins: coins.v8 }) },
      v10: {
        block: v10ForkBlock,
        version: v10ForkVersion,
        translator: v10TranslationStub({ networkId, coins: [...coins.v8, ...coins.v9] }),
      },
    },
    // Genesis strictness throughout: these payments mint from nothing, which a fee-enforcing chain would reject for
    // reasons that have nothing to do with either fork.
    v8BlockProducer: V8.immediateBlockProducer(undefined, V8.genesisStrictness),
    v9BlockProducer: V9.immediateBlockProducer(undefined, V9.genesisStrictness),
    v10BlockProducer: V10.immediateBlockProducer(undefined, V10.genesisStrictness),
  });

/**
 * Pays the wallet in both earlier epochs and drives the chain across both forks, returning once the wallet has applied
 * a ledger-v10 block past the boundary.
 */
const crossBothForks = (
  coins: ReturnType<typeof epochCoins>,
): Effect.Effect<Readonly<{ fork: ForkSimulator; wallet: ForkWallet; v10: V10.Simulator }>, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const fork = yield* chainCrossingBothForks(coins);
    const wallet = yield* makeForkWallet({
      v8: fork.v8,
      v9: fork.awaitV9(),
      v10: fork.awaitV10(),
      networkId,
      forkVersion: v9ForkVersion,
      v10ForkVersion,
      seed,
    });
    yield* Effect.addFinalizer(() => wallet.stop);
    yield* wallet.start;

    yield* Effect.forEach(coins.v8, (coin) => fork.v8.submitTransaction(v8Payment(networkId, coin)), { discard: true });
    yield* wallet.awaitState((state) => totalValue(state.state) === valueTo(coins.v8));

    const v9 = yield* fork.advanceToFork('v9');
    yield* Effect.forEach(coins.v9, (coin) => v9.submitTransaction(v9Payment(networkId, coin)), { discard: true });
    yield* wallet.awaitState(
      (state) => state.version >= v9ForkVersion && totalValue(state.state) === valueTo([...coins.v8, ...coins.v9]),
    );

    const v10 = yield* fork.advanceToFork('v10');
    yield* v10.produceEmptyBlock();
    yield* wallet.awaitState(
      (state) => state.version >= v10ForkVersion && state.state.progress.appliedIndex > v10ForkBlock,
    );
    return { fork, wallet, v10 };
  });

describe('A shielded wallet following one chain across both forks', () => {
  it('should hold on ledger-v10 every coin it was paid on ledger-v8 and ledger-v9, so both migrations carried its state', async () =>
    Effect.gen(function* () {
      const coins = epochCoins();
      const { wallet, v10 } = yield* crossBothForks(coins);

      const state = yield* wallet.currentState;
      const chain = yield* v10.getLatestState();

      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect(state.version).toBe(v10ForkVersion);
      expect(coinValues(state.state)).toEqual(walletValuesAcrossBothForks);
      expect(coinIndices(state.state)).toEqual(walletIndicesAcrossBothForks);
      // The stranger's commitment crossed too: the wallet's tree is the ledger-v10 chain's, not merely as tall.
      expect(treeSize(state.state)).toBe(treeSizeAcrossBothForks);
      expect(merkleRoot(state.state)).toBe(simulatedV10ChainRoot(chain));
    }).pipe(Effect.scoped, Effect.runPromise));

  it('should receive a ledger-v10 payment once it has crossed forks.v10', async () =>
    Effect.gen(function* () {
      const coins = epochCoins();
      const { wallet, v10 } = yield* crossBothForks(coins);
      const late = mintable(ledgerV10.shieldedToken().raw, 900n, recipientOf(seed));

      yield* v10.submitTransaction(v10Payment(networkId, late));
      const state = yield* wallet.awaitState(
        (current) => totalValue(current.state) === valueTo([...coins.v8, ...coins.v9]) + 900n,
      );

      const chain = yield* v10.getLatestState();

      expect(coinValues(state.state)).toEqual([...walletValuesAcrossBothForks, 900n]);
      expect(coinIndices(state.state)).toEqual([...walletIndicesAcrossBothForks, treeSizeAcrossBothForks]);
      expect(merkleRoot(state.state)).toBe(simulatedV10ChainRoot(chain));
    }).pipe(Effect.scoped, Effect.runPromise));
});
