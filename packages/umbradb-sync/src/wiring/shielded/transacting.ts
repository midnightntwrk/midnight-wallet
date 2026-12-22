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
/** The SDK's own way of building shielded transactions, with each one remembered by what it reserves and expects. */
import type { FinalizedTransaction, ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import { bookingDeadline, type CoreWallet, Transacting } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Either } from 'effect';
import type { ShieldedReservations } from './reservations.js';

type ShieldedTransacting = Transacting.TransactingCapability<ZswapSecretKeys, CoreWallet, FinalizedTransaction>;

/** @param now The wall clock: a transaction built without a TTL is given up as late as its reservation. */
export const recordingTransacting =
  (reservations: ShieldedReservations, now: () => number) =>
  (
    configuration: Transacting.DefaultTransactingConfiguration,
    getContext: () => Transacting.DefaultTransactingContext,
  ): ShieldedTransacting => {
    const sdk = Transacting.makeDefaultTransactingCapability(configuration, getContext);

    const record =
      (before: CoreWallet, ttl: Date | undefined) =>
      ([transaction, after]: readonly [Transacting.BalancingResult, CoreWallet]): void => {
        const untilMs = bookingDeadline(new Date(now()), ttl).getTime();
        if (transaction !== undefined) reservations.built(transaction, before, after, untilMs);
        reservations.expecting(after);
      };

    return {
      balanceTransaction: (keys, wallet, transaction, ttl) =>
        tapRight(sdk.balanceTransaction(keys, wallet, transaction, ttl), record(wallet, ttl)),
      makeTransfer: (keys, wallet, outputs, ttl) =>
        tapRight(sdk.makeTransfer(keys, wallet, outputs, ttl), record(wallet, ttl)),
      initSwap: (keys, wallet, inputs, outputs, ttl) =>
        tapRight(sdk.initSwap(keys, wallet, inputs, outputs, ttl), record(wallet, ttl)),
      revertTransaction: (wallet, transaction) =>
        tapRight(sdk.revertTransaction(wallet, transaction), (after) => {
          reservations.declined(transaction);
          reservations.expecting(after);
        }),
      revertFailedSegments: (wallet, transaction, segments) =>
        tapRight(sdk.revertFailedSegments(wallet, transaction, segments), (after) => {
          reservations.segmentsFailed(transaction, segments);
          reservations.expecting(after);
        }),
    };
  };

const tapRight = <Right, Left>(
  result: Either.Either<Right, Left>,
  effect: (right: Right) => void,
): Either.Either<Right, Left> =>
  Either.map(result, (right) => {
    effect(right);
    return right;
  });
