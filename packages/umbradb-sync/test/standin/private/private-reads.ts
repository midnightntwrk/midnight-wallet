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
import { createHash } from 'node:crypto';
import { nodePlatform } from '../../../src/platform/node.js';
import type { Platform } from '../../../src/platform/platform.js';
import {
  type IpirClient,
  masksBytes,
  requestBytes,
  responseBytes,
} from '../../../src/vendor/umbradb/private-sync/ipir-sp/client/index.js';

/**
 * Private reads without their cryptography: a request names its row in the clear and an answer carries the row's cells,
 * both as long as the real ones. An answer says which masks it was made with, and one decoded with others gives noise,
 * as the real one does.
 */
const RING = 2048;
const HEADER = 36;
const DIGEST = 32;
const BLOCK_CELLS = RING * 2;
/** Of an answer, for each column block. */
const BLOCK_ANSWER = (22 * RING) / 8;
/** Of one block's masks: the first mask and the second, each as long. */
export const HALF_MASK_BYTES = 7_424;

const sha256 = (...parts: readonly (Uint8Array | string)[]): Uint8Array => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return Uint8Array.from(hash.digest());
};

/** The masks of a column block whose content has this digest: the digest, and noise that follows from it. */
export const blockMasks = (digest: Uint8Array): Uint8Array => {
  const out = new Uint8Array(2 * HALF_MASK_BYTES);
  for (let at = 0, i = 0; at < out.length; at += DIGEST, i += 1) {
    out.set(sha256(digest, `mask ${i}`).subarray(0, out.length - at), at);
  }
  out.set(digest, 0);
  return out;
};

const setupPreimage = (rows: number): Uint8Array => {
  const u64s = (...values: readonly bigint[]): Uint8Array => new Uint8Array(BigUint64Array.from(values).buffer);
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from('ipir-sp/native/v1/setup/umbradb-without-columns-v1/reinspiring-native-experimental-v1'),
      u64s(2048n, 2n ** 54n, 2n ** 16n, 19n, 2n, 16n, 0n),
      Buffer.from('/two-mask-one-key-v1//rounded-public-masks-v1/'),
      u64s(29n, BigInt(rows), 49n, 22n),
      new Uint8Array(64),
    ]),
  );
};

/** The setup identifier of a table of so many rows, from UmbraDB's `setup-identifier.md`. */
export const setupOf = (rows: number): Uint8Array => sha256(setupPreimage(rows));

/** A request of the fake scheme, or undefined when the bytes are none. */
export const rowAsked = (request: Uint8Array, rows: number): number | undefined => {
  if (Buffer.compare(request.subarray(4, HEADER), setupOf(rows)) !== 0) return undefined;
  const row = new DataView(request.buffer, request.byteOffset).getUint32(HEADER, true);
  return row < rows ? row : undefined;
};

/** The answer that carries a row: its cells, block by block, each with the digest of the block it was read from. */
export const answerOf = (rows: number, cells: Uint8Array, digests: readonly Uint8Array[]): Uint8Array => {
  const answer = new Uint8Array(responseBytes(cells.length / 2));
  answer.set(setupOf(rows), 4);
  digests.forEach((digest, block) => {
    const at = HEADER + DIGEST + block * BLOCK_ANSWER;
    answer.set(digest, at);
    answer.set(cells.subarray(block * BLOCK_CELLS, (block + 1) * BLOCK_CELLS), at + DIGEST);
  });
  return answer;
};

/** Every row asked through the fake clients of this process, in order. */
export interface RowsAsked {
  readonly rows: number;
  readonly row: number;
}

const fakeTable = (rows: number, cols: number, masks: Uint8Array, asked: RowsAsked[]) => {
  if (masks.length !== masksBytes(cols)) throw new Error(`the masks of ${cols} columns have another length`);
  if (Buffer.from(masks.subarray(0, 4)).toString() !== 'RNP3') throw new Error('these are not masks');
  if (Buffer.compare(masks.subarray(4, HEADER), setupOf(rows)) !== 0) throw new Error('the masks are of another setup');
  const blocks = cols / RING;
  const halves = (block: number): readonly [Uint8Array, Uint8Array] => [
    masks.subarray(HEADER + block * HALF_MASK_BYTES, HEADER + (block + 1) * HALF_MASK_BYTES),
    masks.subarray(HEADER + (blocks + block) * HALF_MASK_BYTES, HEADER + (blocks + block + 1) * HALF_MASK_BYTES),
  ];
  let open = true;
  return {
    request: (row: number) => {
      if (!open) throw new Error('the table client was freed');
      asked.push({ rows, row });
      const bytes = new Uint8Array(requestBytes(rows));
      bytes.set(setupOf(rows), 4);
      new DataView(bytes.buffer).setUint32(HEADER, row, true);
      return { bytes, state: { freed: false, free: () => undefined } };
    },
    decode: (_state: unknown, answer: Uint8Array): Uint16Array => {
      if (!open) throw new Error('the table client was freed');
      if (answer.length !== responseBytes(cols)) throw new Error('an answer has another length');
      const cells = new Uint8Array(cols * 2);
      for (let block = 0; block < blocks; block += 1) {
        const at = HEADER + DIGEST + block * BLOCK_ANSWER;
        const digest = answer.subarray(at, at + DIGEST);
        const made = blockMasks(digest);
        const [first, second] = halves(block);
        const isMade =
          Buffer.compare(first, made.subarray(0, HALF_MASK_BYTES)) === 0 &&
          Buffer.compare(second, made.subarray(HALF_MASK_BYTES)) === 0;
        cells.set(
          isMade
            ? answer.subarray(at + DIGEST, at + DIGEST + BLOCK_CELLS)
            : crypto.getRandomValues(new Uint8Array(BLOCK_CELLS)),
          block * BLOCK_CELLS,
        );
      }
      return new Uint16Array(cells.buffer);
    },
    free: () => {
      open = false;
    },
  };
};

/** Node's platform with the fake private reads, and every row asked through it. */
export const standInPlatform = (
  over: Partial<Platform> = {},
): { readonly platform: Platform; readonly asked: readonly RowsAsked[] } => {
  const asked: RowsAsked[] = [];
  const fake = {
    client: ({ rows, cols, masks }: { rows: number; cols: number; masks: Uint8Array }) =>
      fakeTable(rows, cols, masks, asked),
  };
  return {
    // Type cast required because: IpirClient is a class with private fields, and this gives the one method in use.
    platform: { ...nodePlatform, privateReads: () => Promise.resolve(fake as unknown as IpirClient), ...over },
    asked,
  };
};
