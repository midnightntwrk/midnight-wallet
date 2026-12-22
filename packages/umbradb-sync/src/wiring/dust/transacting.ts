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
/** The SDK's own way of paying fees, with each payment remembered: its follow-up coins name its transaction later. */
import type { DustSecretKey, FinalizedTransaction, LedgerParameters } from '@midnightntwrk/ledger-v9';
import { type CoreWallet, Transacting } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { Either } from 'effect';
import type { BuiltSpends } from '../history/built-spends.js';

type Balance = Transacting.TransactingCapabilityImplementation<FinalizedTransaction>['balanceTransactions'];

class RecordingTransacting extends Transacting.TransactingCapabilityImplementation<FinalizedTransaction> {
  readonly #built: BuiltSpends;

  constructor(
    configuration: Transacting.DefaultTransactingConfiguration,
    getContext: () => Transacting.DefaultTransactingContext,
    built: BuiltSpends,
  ) {
    super(
      configuration.networkId,
      configuration.costParameters,
      () => getContext().coinSelection,
      () => getContext().coinsAndBalancesCapability,
      () => getContext().keysCapability,
    );
    this.#built = built;
  }

  override balanceTransactions(
    key: DustSecretKey,
    wallet: CoreWallet,
    transactions: Parameters<Balance>[2],
    ttl: Date,
    currentTime: Date,
    parameters: LedgerParameters,
  ): ReturnType<Balance> {
    return Either.map(
      super.balanceTransactions(key, wallet, transactions, ttl, currentTime, parameters),
      ([transaction, after]) => {
        this.#built.add(transaction, ttl.getTime());
        return [transaction, after];
      },
    );
  }
}

export const recordingTransacting =
  (built: BuiltSpends) =>
  (
    configuration: Transacting.DefaultTransactingConfiguration,
    getContext: () => Transacting.DefaultTransactingContext,
  ): Transacting.TransactingCapability<DustSecretKey, CoreWallet, FinalizedTransaction> =>
    new RecordingTransacting(configuration, getContext, built);
