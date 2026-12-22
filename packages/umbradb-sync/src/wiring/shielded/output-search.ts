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
 * An output the wallet waits for may carry no ciphertext: no scan finds it then, only its commitment in a block. Every
 * block is looked in once, in order. Those that were not followed, because the wallet was saved or away meanwhile, are
 * read while a transaction may still bring such an output, and up to its end.
 */
import type { ShieldedPort } from '../../ports/types.js';
import type { FollowedBlock } from '../../umbradb/chain.js';
import { messageOf } from '../../umbradb/redact.js';
import type { UmbraConnection } from '../types.js';
import type { ShieldedReservations } from './reservations.js';

interface SearchParts {
  readonly connection: Pick<UmbraConnection, 'blocks' | 'client'>;
  readonly reservations: ShieldedReservations;
  /** Reads what is found, and confirms it. */
  readonly port: Pick<ShieldedPort, 'found'>;
  /** More blocks were looked in. */
  readonly onLooked: () => void;
  readonly failed: (line: string) => void;
  readonly closed: AbortSignal;
}

interface Heights {
  readonly from: number;
  readonly to: number;
}

/** Looks in the blocks kept now, those missed before them, and every block after them, until the connection closes. */
export const searchOutputs = ({ connection, reservations, port, onLooked, failed, closed }: SearchParts): void => {
  const { blocks, client } = connection;
  const missed = { isRead: false };

  const lookIn = (block: FollowedBlock): void => {
    const outputs = reservations.foundIn(block);
    if (outputs.length > 0) port.found(outputs);
  };

  /** Looks in the kept blocks that are next. @returns The missed heights to be read before them, if any. */
  const lookInKept = (): Heights | undefined => {
    const kept = blocks.range();
    if (kept === undefined) return undefined;
    const next = (reservations.lookedTo ?? kept.from - 1) + 1;
    if (next < kept.from && reservations.waitsUntilMs !== undefined) return { from: next, to: kept.from - 1 };
    const from = Math.max(next, kept.from);
    Array.from({ length: Math.max(0, kept.to + 1 - from) }, (_, index) => blocks.at(from + index))
      .filter((block) => block !== undefined)
      .forEach(lookIn);
    reservations.looked(Math.max(next - 1, kept.to));
    onLooked();
    return undefined;
  };

  const readMissed = async ({ from, to }: Heights): Promise<void> => {
    const tells = 'the wallet prepares a transaction';
    const page = await client.blocks({ from, to, skipEmpty: true, tells }, { signal: closed });
    page.blocks.forEach(lookIn);
    const untilMs = reservations.waitsUntilMs ?? Number.NEGATIVE_INFINITY;
    const isOver = page.blocks.some(({ timeMs }) => timeMs > untilMs);
    reservations.looked(isOver ? to : page.to);
  };

  const look = (): void => {
    if (missed.isRead) return;
    const heights = lookInKept();
    if (heights === undefined) return;
    missed.isRead = true;
    void readMissed(heights).then(
      () => {
        missed.isRead = false;
        look();
      },
      (error: unknown) => {
        // Asked again with the next block.
        missed.isRead = false;
        failed(`the outputs the wallet expects wait: ${messageOf(error)}`);
      },
    );
  };

  look();
  blocks.onBlock(look);
};
