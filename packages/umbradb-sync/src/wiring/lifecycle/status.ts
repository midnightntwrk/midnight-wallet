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
import type { LocatedTransaction } from '../../umbradb/chain.js';

/** The answer of the SDK's transaction status query, as far as its poller reads it. */
export interface TransactionStatus {
  readonly transactions: readonly {
    readonly __typename: 'RegularTransaction' | 'SystemTransaction';
    readonly identifiers: readonly string[];
    readonly transactionResult: {
      readonly status: 'SUCCESS' | 'PARTIAL_SUCCESS' | 'FAILURE' | 'UNKNOWN';
      readonly segments: readonly { readonly id: number; readonly success: boolean }[] | null;
    };
  }[];
}

type Result = TransactionStatus['transactions'][number]['transactionResult'];

/**
 * Only a partial success needs its segments: they say which of the wallet's coins come back. Without them it is no
 * verdict, and the poller asks again.
 */
const resultOf = ({ outcome, segments }: LocatedTransaction): Result =>
  outcome === 'success'
    ? { status: 'SUCCESS', segments: null }
    : outcome === 'failure'
      ? { status: 'FAILURE', segments: null }
      : segments === null
        ? { status: 'UNKNOWN', segments: null }
        : { status: 'PARTIAL_SUCCESS', segments: segments.map(({ segment, success }) => ({ id: segment, success })) };

/**
 * UmbraDB's transactions of one identifier as the SDK's poller reads them. Identifiers are not unique, so there may be
 * several: the poller takes the regular one that carries every identifier it looks for.
 */
export const transactionStatusOf = (found: readonly LocatedTransaction[]): TransactionStatus => ({
  transactions: found.map((transaction) => ({
    __typename: transaction.kind === 'regular' ? 'RegularTransaction' : 'SystemTransaction',
    identifiers: transaction.identifiers ?? [],
    transactionResult: resultOf(transaction),
  })),
});
