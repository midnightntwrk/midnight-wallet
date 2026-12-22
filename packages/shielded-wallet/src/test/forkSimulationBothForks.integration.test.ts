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
 * The fidelity link across both forks: the tree a wallet carries onto ledger-v10 is the tree the real translations
 * produced.
 *
 * @remarks
 *   `forkSimulationBothForks.test.ts` proves the wallet crosses both forks, against stand-in translations that rebuild
 *   each tree from the coins the suite paid. This puts the ledger team's real translations in both slots: the ledger-v8
 *   chain's own ledger goes through the v8-to-v9 translation, the ledger-v9 chain continues from it and pays the wallet
 *   again, and its own ledger goes through the v9-to-v10 translation. The wallet crosses independently, carrying its
 *   local state through the V1-to-V2 and V2-to-V3 migrations. The two accounts of one tree are checked against each
 *   other the way `forkSimulation.integration.test.ts` checks them at the v9 fork: the roots agree, and the translated
 *   ledger-v10 chain accepts a spend whose Merkle path the wallet built from the tree it carried.
 *
 *   **Integration tier because of a build step, not infra**, as for that suite: the translations are a WASM artifact,
 *   which `turbo` builds before `test:integration`. Nothing here needs Docker or a network.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
} from '@midnightntwrk/wallet-sdk-address-format';
import { ForkSimulator, V10, V8, V9, translatorFromAsync } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { translateV8ToV9LedgerState, translateV9ToV10LedgerState } from '@midnightntwrk/wallet-sdk-state-translation';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { V3Tag } from '../v3/index.js';
import { makeForkWallet } from './forkHarness.js';
import {
  type MintedCoin,
  mintable,
  simulatedChainRoot,
  simulatedV10ChainRoot,
  v8Payment,
  v9Payment,
} from './translationStub.js';
import { carried, coinIndices, coinValues, merkleRoot, totalValue, treeSize } from './forkWalletAssertions.js';

const networkId = NetworkId.NetworkId.Undeployed;

const v9ForkVersion = ProtocolVersion.ProtocolVersion(7n);
const v10ForkVersion = ProtocolVersion.ProtocolVersion(9n);
const v9ForkBlock = 4n;
const v10ForkBlock = 8n;

const seed = Buffer.alloc(32, 42);
const otherSeed = Buffer.alloc(32, 43);

const recipientOf = (fromSeed: Buffer) => {
  const keys = ledgerV9.ZswapSecretKeys.fromSeed(fromSeed);
  return { coinPublicKey: keys.coinPublicKey, encryptionPublicKey: keys.encryptionPublicKey };
};

/** What each epoch pays: the wallet twice below `forks.v9` with a stranger in between, and the wallet once after it. */
const epochCoins = (): Readonly<{ v8: readonly MintedCoin[]; v9: readonly MintedCoin[] }> => {
  const tokenType = ledgerV8.shieldedToken().raw;
  const us = recipientOf(seed);
  const them = recipientOf(otherSeed);
  return {
    v8: [mintable(tokenType, 100n, us), mintable(tokenType, 50n, them), mintable(tokenType, 200n, us)],
    v9: [mintable(tokenType, 300n, us)],
  };
};

const walletValues = [100n, 200n, 300n];
const walletTotal = 600n;
/** The stranger's coin takes index 1, so a tree that lost or re-ordered a commitment moves the wallet's coins. */
const walletIndices = [0n, 2n, 3n];
const treeSizeAcrossBothForks = 4n;

/** The stranger's address, from the ledger-v10 keys of the seed the stranger was paid with below `forks.v9`. */
const strangerAddress = (): ShieldedAddress => {
  const keys = ledgerV10.ZswapSecretKeys.fromSeed(otherSeed);
  return new ShieldedAddress(
    ShieldedCoinPublicKey.fromHexString(keys.coinPublicKey),
    ShieldedEncryptionPublicKey.fromHexString(keys.encryptionPublicKey),
  );
};

describe('a shielded wallet crossing both byte-faithful hard forks', () => {
  it('should arrive on ledger-v10 holding the tree both real translations produced, and spend against it', async () =>
    Effect.gen(function* () {
      const coins = epochCoins();
      const fork = yield* ForkSimulator.init({
        networkId,
        forks: {
          v9: {
            block: v9ForkBlock,
            version: v9ForkVersion,
            translator: translatorFromAsync(translateV8ToV9LedgerState),
          },
          v10: {
            block: v10ForkBlock,
            version: v10ForkVersion,
            translator: translatorFromAsync(translateV9ToV10LedgerState),
          },
        },
        // Genesis strictness throughout: these payments mint from nothing, which a fee-enforcing chain would reject
        // for reasons that have nothing to do with either fork.
        v8BlockProducer: V8.immediateBlockProducer(undefined, V8.genesisStrictness),
        v9BlockProducer: V9.immediateBlockProducer(undefined, V9.genesisStrictness),
        v10BlockProducer: V10.immediateBlockProducer(undefined, V10.genesisStrictness),
      });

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

      // --- ledger-v8 pays, and the chain's ledger goes through the real v8-to-v9 translation ---------------------
      yield* Effect.forEach(coins.v8, (coin) => fork.v8.submitTransaction(v8Payment(networkId, coin)), {
        discard: true,
      });
      yield* wallet.awaitState((state) => totalValue(state.state) === 300n);
      const v9 = yield* fork.advanceToFork('v9');

      // --- ledger-v9 pays, and the chain's ledger goes through the real v9-to-v10 translation --------------------
      yield* Effect.forEach(coins.v9, (coin) => v9.submitTransaction(v9Payment(networkId, coin)), { discard: true });
      yield* wallet.awaitState((state) => state.version >= v9ForkVersion && totalValue(state.state) === walletTotal);
      const v9Root = yield* v9.query(simulatedChainRoot);
      expect(v9Root).toBeDefined();

      const v10 = yield* fork.advanceToFork('v10');
      const translatedRoot = yield* v10.query(simulatedV10ChainRoot);

      // The translation preserved the tree the ledger-v9 chain ended with. Asserted before the wallet is involved, so
      // that a translation regression is distinguishable from a wallet one.
      expect(translatedRoot).toBe(v9Root);
      expect(yield* v10.query((state) => state.ledger.zswap.firstFree)).toBe(treeSizeAcrossBothForks);

      // --- the wallet hands over to the V3 variant carrying its whole local state --------------------------------
      yield* v10.produceEmptyBlock();
      const v3State = yield* wallet.awaitState(
        (state) => state.version >= v10ForkVersion && state.state.progress.appliedIndex > v10ForkBlock,
      );
      expect(yield* wallet.activeTag).toBe(V3Tag);
      expect(coinValues(v3State.state)).toEqual(walletValues);
      expect(coinIndices(v3State.state)).toEqual(walletIndices);
      expect(treeSize(v3State.state)).toBe(treeSizeAcrossBothForks);

      // **The fidelity link.** The wallet's tree crossed as bytes through two migrations; the chain's was produced by
      // the ledger team's two translations. Two independent crossings of one tree, and they agree down to the root.
      expect(merkleRoot(v3State.state)).toBe(translatedRoot);

      // --- the money test: a coin carried from ledger-v8 is spent against the translated ledger-v10 chain ---------
      const transferred = 150n;
      const transfer = yield* Effect.promise(() =>
        wallet.shielded.transferTransaction([
          { amount: transferred, type: ledgerV10.shieldedToken().raw, receiverAddress: strangerAddress() },
        ]),
      );
      const spend = carried<ledgerV10.UnprovenTransaction>(transfer, v9ForkVersion).eraseProofs();

      // The Merkle path in this spend was built from the tree the wallet carried across both boundaries; the chain
      // recognises it only if the root it resolves to is one the translated ledger holds.
      const onTranslatedChain = yield* v10.submitTransaction(spend);
      expect(onTranslatedChain.transactions[0].result.type).toBe('success');
      expect(onTranslatedChain.number).toBeGreaterThan(v10ForkBlock);

      const afterSpend = yield* wallet.awaitState(
        (state) => state.state.progress.appliedIndex > onTranslatedChain.number,
      );
      expect(totalValue(afterSpend.state)).toBe(walletTotal - transferred);
    }).pipe(Effect.scoped, Effect.runPromise));
});
