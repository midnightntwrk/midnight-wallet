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
import { Either } from 'effect';
import type { ChainBlock, ChainTransaction } from '../../umbradb/chain.js';
import { UmbraAnswerError } from '../../umbradb/errors.js';
import type { Movement, TransactionUpdate } from './movements.js';

const BEFORE_SESSION = 'before-session:';

/** Whether an update was built by `updateBeforeSession`: it names no transaction, so no history entry is written of it. */
export const isBeforeSession = ({ transaction }: Pick<TransactionUpdate, 'transaction'>): boolean =>
  transaction.hash.startsWith(BEFORE_SESSION);

/**
 * A movement from before the session as the update that applies it, built without its transaction: UmbraDB's rows do
 * not name it, and a read of its block would tell UmbraDB more than the address.
 *
 * @param movement The movement. It happened, so its transaction succeeded, at least in the part that holds it.
 * @param protocolVersion The chain's.
 * @returns The update, with a hash `isBeforeSession` knows.
 */
export const updateBeforeSession = (movement: Movement, protocolVersion: number): TransactionUpdate => ({
  type: 'UnshieldedTransaction',
  transaction: {
    id: movement.position,
    hash: `${BEFORE_SESSION}${movement.position}`,
    type: 'RegularTransaction',
    protocolVersion,
    block: { hash: BEFORE_SESSION, height: movement.place.height, timestamp: timeOf(movement) },
  },
  createdUtxos: movement.created,
  spentUtxos: movement.spent,
  status: 'SUCCESS',
});

/** The newest time a movement's rows give, which is its block's when it created an output. */
const timeOf = ({ created, spent }: Movement): Date =>
  new Date(Math.max(...[...created, ...spent].map(({ meta }) => meta.ctime.getTime())));

const statusOf = {
  success: 'SUCCESS',
  partial: 'PARTIAL_SUCCESS',
} as const satisfies Partial<Record<ChainTransaction['outcome'], TransactionUpdate['status']>>;

/**
 * A movement as the update that applies it, with its transaction.
 *
 * @param movement The movement.
 * @param block Its block.
 * @returns The update, or a refusal when the block holds no transaction that can have made the movement.
 */
export const updateOf = (movement: Movement, block: ChainBlock): Either.Either<TransactionUpdate, UmbraAnswerError> => {
  const transaction = block.transactions?.find(({ index }) => index === movement.place.transactionIndex);
  if (transaction === undefined || transaction.outcome === 'failure') {
    return Either.left(new UmbraAnswerError('an unshielded change is of no applied transaction of its block'));
  }
  const { hash, kind, segments, identifiers } = transaction;
  const status = statusOf[transaction.outcome];
  return Either.right({
    type: 'UnshieldedTransaction',
    transaction: {
      id: movement.position,
      hash,
      type: kind === 'regular' ? 'RegularTransaction' : 'SystemTransaction',
      protocolVersion: block.protocolVersion,
      identifiers: identifiers ?? [],
      block: { hash: block.hash, height: block.height, timestamp: new Date(block.timeMs) },
      transactionResult: {
        status,
        segments: segments?.map(({ segment, success }) => ({ id: segment, success })) ?? null,
      },
    },
    createdUtxos: movement.created,
    spentUtxos: movement.spent,
    status,
  });
};
