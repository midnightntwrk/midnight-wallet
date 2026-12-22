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
import type { Sync } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { Array as EArray, Either, HashMap, Option, Order, pipe, Record as ERecord } from 'effect';
import {
  type RowPlace,
  TRANSACTIONS_A_BLOCK,
  type UnshieldedFrame,
  type UnshieldedFrameRow,
  type UnshieldedRow,
} from '../../umbradb/chain.js';
import { UmbraAnswerError } from '../../umbradb/errors.js';

/** What the SDK's sync capability folds into the wallet. */
export type SyncUpdate = Parameters<ReturnType<typeof Sync.makeDefaultSyncCapability>['applyUpdate']>[1];
export type TransactionUpdate = Extract<SyncUpdate, { readonly type: 'UnshieldedTransaction' }>;
export type Output = TransactionUpdate['createdUtxos'][number];

/** What one transaction did to the outputs of the address. */
export interface Movement {
  readonly position: number;
  readonly place: RowPlace;
  readonly created: readonly Output[];
  readonly spent: readonly Output[];
}

/** The address's unspent outputs, by `keyOf`. */
export type Held = HashMap.HashMap<string, Output>;

const NIGHT = '00'.repeat(32);

/**
 * A transaction's id in the wallet. It grows along the chain, and is above 0, a new wallet's position, for every
 * transaction.
 */
export const positionOf = ({ height, transactionIndex }: RowPlace): number =>
  height * TRANSACTIONS_A_BLOCK + transactionIndex + 1;

/** The height of a position; negative for a new wallet's. */
export const heightOf = (position: number): number => Math.floor((position - 1) / TRANSACTIONS_A_BLOCK);

export const keyOf = ({ intentHash, outputNo }: { readonly intentHash: string; readonly outputNo: number }): string =>
  `${intentHash}#${outputNo}`;

/** A block's time as the ledger and midnight-wallet have it: whole seconds. UmbraDB's rows carry the milliseconds. */
const ledgerTime = (timeMs: number): Date => new Date(Math.floor(timeMs / 1000) * 1000);

const outputOf = (
  row: Pick<UnshieldedRow, 'intentHash' | 'outputNo' | 'tokenType' | 'value'>,
  owner: string,
  createdAtMs: number,
  registeredForDustGeneration: boolean,
): Output => ({
  utxo: { value: row.value, owner, type: row.tokenType, intentHash: row.intentHash, outputNo: row.outputNo },
  meta: { ctime: ledgerTime(createdAtMs), registeredForDustGeneration },
});

const byPosition = Order.mapInput(Order.number, ({ position }: Movement) => position);

/** One movement a transaction, along the chain. */
const together = (parts: readonly Movement[]): readonly Movement[] =>
  pipe(
    ERecord.values(EArray.groupBy(parts, ({ position }) => String(position))),
    EArray.map((group) => ({
      ...EArray.headNonEmpty(group),
      created: group.flatMap(({ created }) => created),
      spent: group.flatMap(({ spent }) => spent),
    })),
    EArray.sort(byPosition),
  );

const part = (place: RowPlace, moved: Partial<Pick<Movement, 'created' | 'spent'>>): Movement => ({
  position: positionOf(place),
  place,
  created: [],
  spent: [],
  ...moved,
});

/**
 * The movements of rows read over HTTP.
 *
 * @param rows Each output once, with where it was created and spent.
 * @param owner The address the rows are of.
 * @param eraFirstHeight The first height of the Dust era.
 * @returns The movements along the chain, or the refusal of a held NIGHT output whose registration is unknown: read as
 *   unregistered, it would be offered for a registration it already has.
 */
export const movementsOfRows = (
  rows: readonly UnshieldedRow[],
  owner: string,
  eraFirstHeight: number,
): Either.Either<readonly Movement[], UmbraAnswerError> =>
  rows.some(
    ({ registeredForDustGeneration, spent, tokenType, created }) =>
      registeredForDustGeneration === null && spent === null && tokenType === NIGHT && created.height >= eraFirstHeight,
  )
    ? Either.left(new UmbraAnswerError('a held NIGHT output does not say whether it is registered for Dust'))
    : Either.right(
        together(
          rows.flatMap((row) => {
            const output = outputOf(row, owner, row.createdAtMs, row.registeredForDustGeneration ?? false);
            return [
              part(row.created, { created: [output] }),
              ...(row.spent === null ? [] : [part(row.spent, { spent: [output] })]),
            ];
          }),
        ),
      );

/**
 * The movements of one block's messages.
 *
 * @param messages The block's messages of the address.
 * @param block The block's height and time.
 * @param owner The address the messages are of.
 * @param held The address's unspent outputs before the block: a message says too little of a spent one.
 * @returns The movements along the block, or none when the messages do not hold them all: the block has more changes
 *   than a message carries, a spent output is not held, or a NIGHT output's registration is unknown.
 */
export const movementsOfFrame = (
  messages: readonly UnshieldedFrame[],
  block: { readonly height: number; readonly timeMs: number },
  owner: string,
  held: Held,
): Option.Option<readonly Movement[]> =>
  Option.gen(function* () {
    const changes = yield* Option.all(
      messages.map((message) => (message.incomplete ? Option.none() : Option.some(message))),
    );
    const partOf = (row: UnshieldedFrameRow, moved: Parameters<typeof part>[1]): Movement =>
      part({ height: block.height, transactionIndex: row.transactionIndex }, moved);
    const created = yield* Option.all(
      changes.flatMap((change) =>
        change.created.map((row) =>
          row.registeredForDustGeneration === null && row.tokenType === NIGHT
            ? Option.none()
            : Option.some(
                partOf(row, {
                  created: [outputOf(row, owner, block.timeMs, row.registeredForDustGeneration ?? false)],
                }),
              ),
        ),
      ),
    );
    const known = heldAfter(held, created);
    const spent = yield* Option.all(
      changes.flatMap((change) =>
        change.spent.map((row) =>
          Option.map(HashMap.get(known, keyOf(row)), (output) => partOf(row, { spent: [output] })),
        ),
      ),
    );
    return together([...created, ...spent]);
  });

/** The unspent outputs after the movements. */
export const heldAfter = (held: Held, movements: readonly Movement[]): Held =>
  EArray.reduce(movements, held, (before, { created, spent }) =>
    pipe(
      before,
      HashMap.union(HashMap.fromIterable(created.map((output) => [keyOf(output.utxo), output] as const))),
      HashMap.removeMany(spent.map(({ utxo }) => keyOf(utxo))),
    ),
  );
