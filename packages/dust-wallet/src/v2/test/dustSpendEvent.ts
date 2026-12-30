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
import * as ledger from '@midnightntwrk/ledger-v9';
import { DustAddress } from '@midnightntwrk/wallet-sdk-address-format';
import { InMemoryTransactionHistoryStorage, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { V9 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { DateOps } from '@midnightntwrk/wallet-sdk-utilities';
import { Effect, Stream, SubscriptionRef } from 'effect';
import { createUnshieldedKeystore } from '../../../test/UnshieldedKeyStore.js';
import { getDustSeed } from '../../../test/utils.js';
import { CoreWallet } from '../CoreWallet.js';
import { makeSimulatorSyncCapability, makeSimulatorSyncService } from '../Sync.js';
import { DustTransactionHistoryEntrySchema, makeSimulatorTransactionHistoryService } from '../TransactionHistory.js';
import { makeSimulatorTransactingCapability } from '../Transacting.js';
import type { UtxoWithMeta } from '../types/index.js';
import { V2Builder } from '../V2Builder.js';

const NETWORK = 'undeployed';

/** The Night UTXOs `address` holds in a simulator state, as registration takes them. */
const nightHeldBy = (state: V9.SimulatorState, address: ledger.UserAddress): ReadonlyArray<UtxoWithMeta> =>
  [...state.ledger.utxo.filter(address)]
    .filter((utxo) => utxo.type === ledger.nativeToken().raw)
    .map((utxo) => ({
      ...utxo,
      ctime: state.ledger.utxo.lookupMeta(utxo)!.ctime,
      registeredForDustGeneration: false,
    }));
const NIGHT = ledger.nativeToken().raw;
const NIGHT_AWARD = 150_000_000_000n;
/** Long enough after registering for the generated Dust to cover a fee several times over. */
const SECONDS_OF_GENERATION = 3_600n;

/** A wallet's own Dust spend, as ledger-v9 recorded it, and the wallet as it stood just before making it. */
export type DustSpendFixture = Readonly<{
  /** The serialized `dustSpendProcessed` event, exactly as a ledger-v9 block carries it. */
  spendEventBytes: Uint8Array;
  /** The seed of the Dust key whose coin the event spends, for deriving that key under any ledger version. */
  dustSeed: Uint8Array;
  /** The wallet synced to the block before the spend: it holds the coin the event spends and has booked nothing. */
  walletBeforeSpend: CoreWallet;
}>;

/**
 * Drives a real ledger-v9 chain to the point where a wallet pays a fee in Dust, and returns that spend's event.
 *
 * @remarks
 *   Night is rewarded and registered for Dust generation, time passes until the Dust covers a fee, and the wallet then
 *   balances a transaction of its own with it. The spend is the only `dustSpendProcessed` event on the chain, so it is
 *   the event a wallet reading this history after a fork has to recognise as its own.
 * @returns The spend event's bytes, the seed of the key that owns the spent Dust, and the wallet before it spent.
 */
export const buildDustSpend = (): Promise<DustSpendFixture> =>
  Effect.gen(function* () {
    const keyStore = createUnshieldedKeystore({ kind: 'schnorr', secret: getDustSeed('00'.repeat(31) + '03') });
    const dustSeed = keyStore.getSecretKey();
    const dustSecretKey = ledger.DustSecretKey.fromSeed(dustSeed);
    const simulator = yield* V9.Simulator.init({ networkId: NETWORK });

    const variant = new V2Builder()
      .withTransactionType<ledger.ProofErasedTransaction>()
      .withCoinSelectionDefaults()
      .withTransacting(makeSimulatorTransactingCapability)
      .withSync(makeSimulatorSyncService, makeSimulatorSyncCapability)
      .withCoinsAndBalancesDefaults()
      .withKeysDefaults()
      .withStartAuxDefaults()
      .withSerializationDefaults()
      .withTransactionHistory(makeSimulatorTransactionHistoryService)
      .build({
        simulator,
        networkId: NETWORK,
        costParameters: { feeBlocksMargin: 5 },
        txHistoryStorage: new InMemoryTransactionHistoryStorage(DustTransactionHistoryEntrySchema),
        indexerClientConnection: { indexerHttpUrl: '' },
      });
    const stateRef = yield* SubscriptionRef.make(
      CoreWallet.initEmpty(ledger.LedgerParameters.initialParameters().dust, dustSecretKey, NETWORK),
    );
    const wallet = yield* variant.start({
      stateRef,
      activationRange: ProtocolVersion.makeRange(
        ProtocolVersion.MinSupportedVersion,
        ProtocolVersion.MaxSupportedVersion,
      ),
    });
    yield* wallet.startSyncInBackground(dustSecretKey);
    const syncedTo = (block: bigint) =>
      Stream.runLast(stateRef.changes.pipe(Stream.find((state) => state.progress.appliedIndex >= block + 1n)));

    yield* simulator.rewardNight(keyStore.getPublicKey(), NIGHT_AWARD);
    yield* syncedTo(1n);

    const rewarded = yield* simulator.getLatestState();
    const nightUtxos = nightHeldBy(rewarded, keyStore.getAddress());
    const registeredAt = DateOps.addSeconds(rewarded.currentTime, 1);
    const registration = yield* wallet.createDustGenerationTransaction(
      registeredAt,
      DateOps.addSeconds(registeredAt, 1),
      nightUtxos,
      keyStore.getPublicKey(),
      new DustAddress((yield* SubscriptionRef.get(stateRef)).publicKey.publicKey),
    );
    const signed = yield* wallet.addDustGenerationSignature(
      registration,
      keyStore.signData(registration.intents!.get(1)!.signatureData(1)),
    );
    yield* simulator.submitTransaction(signed.eraseProofs());
    yield* syncedTo(2n);

    // Moves the clock only: no block is produced, so the wallet is already synced to everything there is.
    yield* simulator.fastForward(SECONDS_OF_GENERATION);
    const generated = yield* simulator.getLatestState();

    // A Night transfer back to the same owner, so the transaction has something to pay a fee for; the fee is the Dust
    // spend this fixture is after.
    const transferTime = generated.currentTime;
    const ttl = DateOps.addSeconds(transferTime, 1);
    const night = nightHeldBy(generated, keyStore.getAddress())[0];
    const intent = ledger.Intent.new(ttl);
    intent.guaranteedUnshieldedOffer = ledger.UnshieldedOffer.new(
      [{ ...night, owner: keyStore.getPublicKey() }],
      [{ type: NIGHT, owner: keyStore.getAddress(), value: night.value }],
      [],
    );
    const transfer = ledger.Transaction.fromParts(NETWORK, undefined, undefined, intent);
    const walletBeforeSpend = yield* SubscriptionRef.get(stateRef);
    const { transaction: feePayment } = yield* wallet.balanceTransactions(dustSecretKey, [transfer], ttl, transferTime);
    yield* simulator.submitTransaction(transfer.merge(feePayment).eraseProofs());

    const spent = yield* simulator.getLatestState();
    const spends = [...V9.getBlockEventsFrom(spent, 0n)].filter((event) => event.content.tag === 'dustSpendProcessed');
    if (spends.length !== 1) {
      return yield* Effect.die(new Error(`Expected exactly one dust spend on the chain, found ${spends.length}`));
    }
    return { spendEventBytes: spends[0].serialize(), dustSeed, walletBeforeSpend };
  }).pipe(Effect.scoped, Effect.runPromise);
