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
/** The SDK's history services, with the package's directory where the SDK reads an indexer. */
import { TransactionHistory as DustHistory, WalletError as DustError } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import {
  TransactionHistory as ShieldedHistory,
  WalletError as ShieldedError,
} from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Effect } from 'effect';
import type { TransactionDirectory } from './directory.js';

const unknownTransaction = (hash: string): { readonly message: string } => ({
  message: `transaction ${hash} is in no directory of this wallet`,
});

/** Writes as the SDK does, and answers a transaction's details from `directory` only. */
export const shieldedHistoryService = (
  configuration: ShieldedHistory.DefaultTransactionHistoryConfiguration,
  directory: TransactionDirectory,
): ShieldedHistory.TransactionHistoryService => {
  const sdk = ShieldedHistory.makeDefaultTransactionHistoryService(configuration, () => undefined);
  return {
    ...sdk,
    write: (change, details) =>
      (sdk.write?.(change, details) ?? Effect.void).pipe(Effect.tap(() => directory.written(change.hash))),
    getTransactionDetails: (hash) =>
      Effect.suspend(() => {
        const details = directory.details(hash);
        return details === undefined
          ? Effect.fail(new ShieldedError.TransactionHistoryError(unknownTransaction(hash)))
          : Effect.succeed(details);
      }),
  };
};

/** As `shieldedHistoryService`; an entry's fee is the Dust the wallet spent in the transaction. */
export const dustHistoryService = (
  configuration: DustHistory.DefaultTransactionHistoryConfiguration,
  directory: TransactionDirectory,
): DustHistory.TransactionHistoryService => {
  const sdk = DustHistory.makeDefaultTransactionHistoryService(configuration, () => undefined);
  return {
    ...sdk,
    write: (change, details) =>
      (sdk.write?.(change, details) ?? Effect.void).pipe(Effect.tap(() => directory.written(change.hash))),
    getTransactionDetails: (hash) =>
      Effect.suspend(() => {
        const details = directory.details(hash);
        return details === undefined
          ? Effect.fail(new DustError.TransactionHistoryError(unknownTransaction(hash)))
          : Effect.succeed(details);
      }),
  };
};
