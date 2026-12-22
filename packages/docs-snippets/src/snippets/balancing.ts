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
import { type FacadeState, generateRandomSeed, Token, WalletTransaction } from '@midnightntwrk/wallet-sdk';
import * as v8 from '@midnightntwrk/wallet-sdk/ledger/v8';
import * as v10 from '@midnightntwrk/wallet-sdk/ledger/v10';
import * as v9 from '@midnightntwrk/wallet-sdk/ledger/v9';
import { Buffer } from 'buffer';
import * as rx from 'rxjs';
import { makeConfiguration, initWalletWithSeed } from '../utils.ts';

const configuration = makeConfiguration();

const sender = await initWalletWithSeed(
  Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex'),
);
const receiver = await initWalletWithSeed(Buffer.from(generateRandomSeed()));

const initialSenderState = await rx.firstValueFrom(sender.wallet.state().pipe(rx.filter((s) => s.isSynced)));
const initialBalance = initialSenderState.unshielded.balances[Token.night] ?? 0n;

// Authoring is choosing a ledger version, and the wallet says which: the version the wallets are acting at decides
// whether the bytes follow ledger-v8's rules, ledger-v9's or ledger-v10's. It is read when the transaction is built, not
// once at start — a wallet that follows the chain across a fork moves from one ledger to the next, and the code that
// authors for it has to move with it. The three bodies below are the same call for call; only the module differs. The
// handle is sealed with that version, which is how the wallet knows which of its variants may read it.
const makeTransactionBlueprint = (state: FacadeState) => {
  const ttl = new Date(Date.now() + 30 * 60 * 1000);
  const output = { value: initialBalance, owner: receiver.unshieldedKeystore.getAddress(), type: Token.night };
  const authoredFor = state.activeProtocolVersion;
  const authorV8 = () => {
    const intent = v8.Intent.new(ttl);
    intent.fallibleUnshieldedOffer = v8.UnshieldedOffer.new([], [output], []);
    return v8.Transaction.fromParts(configuration.networkId, undefined, undefined, intent);
  };
  const authorV9 = () => {
    const intent = v9.Intent.new(ttl);
    intent.fallibleUnshieldedOffer = v9.UnshieldedOffer.new([], [output], []);
    return v9.Transaction.fromParts(configuration.networkId, undefined, undefined, intent);
  };
  const authorV10 = () => {
    const intent = v10.Intent.new(ttl);
    intent.fallibleUnshieldedOffer = v10.UnshieldedOffer.new([], [output], []);
    return v10.Transaction.fromParts(configuration.networkId, undefined, undefined, intent);
  };
  return WalletTransaction.adopt(
    'Unproven',
    authoredFor < configuration.forks.v9
      ? authorV8()
      : authoredFor < configuration.forks.v10
        ? authorV9()
        : authorV10(),
    authoredFor,
  );
};

await sender.wallet
  .balanceUnprovenTransaction(makeTransactionBlueprint(initialSenderState), {
    ttl: new Date(Date.now() + 30 * 60 * 1000),
  })
  .then((recipe) => {
    return sender.wallet.signRecipe(recipe, sender.unshieldedKeystore.signDataAsync);
  })
  .then((tx) => sender.wallet.finalizeRecipe(tx))
  .then((finalizedTransaction) => sender.wallet.submitTransaction(finalizedTransaction));

// `isSynced` is already true when the submission returns, before the sender's wallet has applied the spend, and the
// coins balancing booked are not in the available balance either way. Wait until no coin is still booked: the spend
// has then either been applied, leaving the Night gone, or released, returning it to the balance.
const finalSenderState = await rx.firstValueFrom(
  sender.wallet.state().pipe(
    rx.filter((s) => s.isSynced),
    rx.filter((s) => s.unshielded.pendingCoins.length === 0),
  ),
);
const receiverState = await rx.firstValueFrom(
  receiver.wallet.state().pipe(
    rx.filter((s) => s.isSynced),
    rx.filter((s) => (s.unshielded.balances[Token.night] ?? 0n) !== 0n),
  ),
);

console.log('Unshielded transfer by balancing completed');
console.log('Did sender send all its Night?', (finalSenderState.unshielded.balances[Token.night] ?? 0n) === 0n);
console.log(
  'Did receiver receive all the Night?',
  (receiverState.unshielded.balances[Token.night] ?? 0n) === initialBalance,
);

await receiver.wallet.stop();
await sender.wallet.stop();
