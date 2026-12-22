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
import { TransactionHistory } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { Effect } from 'effect';
import { isBeforeSession } from './updates.js';

/**
 * The SDK's history service without what has no transaction to write: updates from before the session, and every update
 * when history is off.
 *
 * @param isOn The connection's `history` option.
 * @param configuration Where the entries go.
 * @returns The service.
 */
export const makeUnshieldedHistory = (
  isOn: boolean,
  configuration: TransactionHistory.DefaultTransactionHistoryConfiguration,
): TransactionHistory.TransactionHistoryService => {
  const written = TransactionHistory.makeDefaultTransactionHistoryService(configuration, () => ({}));
  return { put: (update) => (isOn && !isBeforeSession(update) ? written.put(update) : Effect.void) };
};
