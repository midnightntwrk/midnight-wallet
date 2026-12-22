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
import { UmbraAnswerError } from '../umbradb/errors.js';
import { masksBytes } from '../vendor/umbradb/private-sync/ipir-sp/client/index.js';
import {
  blockMasksBytes,
  type Changes,
  changesSince,
  type Manifest,
  type MaskPart,
  masksOf,
  servesTable,
  tablesOf,
} from '../vendor/umbradb/private-sync/tables/index.js';
import { joined, sha256 } from './bytes.js';
import { documented, type PassReads, sideBySide } from './reads.js';

/** The published masks of an area's tables as of one height. */
export interface HeldMasks {
  readonly manifest: Manifest;
  /** By `<name>/<table>`: as many as the manifest has tables. */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export const maskKey = (name: string, table: number): string => `${name}/${table}`;

/** What the masks' file starts with: a mark, and the identifier of the scheme's setup for a table of so many rows. */
const HEADER_BYTES = 36;

const u64s = (values: readonly number[]): Uint8Array => {
  const bytes = new Uint8Array(8 * values.length);
  const view = new DataView(bytes.buffer);
  values.forEach((value, i) => view.setBigUint64(8 * i, BigInt(value), true));
  return bytes;
};

/** The setup identifier of a table of `rows` rows: every parameter of the scheme, hashed. */
export const setupIdentifier = (rows: number): Promise<Uint8Array> => {
  const text = new TextEncoder();
  return sha256(
    joined([
      text.encode('ipir-sp/native/v1/setup/umbradb-without-columns-v1/reinspiring-native-experimental-v1'),
      u64s([2_048, 2 ** 54, 2 ** 16, 19, 2, 16, 0]),
      text.encode('/two-mask-one-key-v1//rounded-public-masks-v1/'),
      u64s([29, rows, 49, 22]),
      // A seed and a snapshot of 32 zero bytes each.
      new Uint8Array(64),
    ]),
  );
};

/** The blocks to read of a name: all of them when a table's masks are not held or its layout is another. */
const partsToRead = (
  held: HeldMasks | undefined,
  changes: Changes | undefined,
  now: Manifest,
  name: string,
): readonly MaskPart[] => {
  const all = masksOf(now, name);
  if (held === undefined || all.some(({ table }) => !held.files.has(maskKey(name, table)))) return all;
  if (name !== 'nullifiers') return changes?.names.find((change) => change.name === name)?.masks ?? [];
  // The change rule leaves this name out. Its records are only added, so with as many of them nothing changed.
  const [old, entry] = [held.manifest.names[name], now.names[name]];
  const isSame = old.entries === entry.entries && old.rows === entry.rows && old.tables === entry.tables;
  return isSame ? [] : all;
};

/** The masks of these names at the height of `now`: those held, with every block changed since read again. */
export const masksAt = async (
  reads: PassReads,
  held: HeldMasks | undefined,
  now: Manifest,
  names: readonly string[],
): Promise<HeldMasks> => {
  const missing = names.find((name) => !servesTable(now, name));
  if (missing !== undefined) throw new UmbraAnswerError(`the ${reads.area.area} table ${missing} is not served`);
  const changes = held && documented('the change of the manifest', () => changesSince(held.manifest, now));
  const parts = names.flatMap((name) => partsToRead(held, changes, now, name));
  const read = new Map<string, Uint8Array>();
  await sideBySide(parts, async ({ name, table, block }) => {
    const { signal } = reads;
    const bytes = await reads.patiently(() => reads.area.masks(name, now.height, table, block, { signal }));
    read.set(`${maskKey(name, table)}/${block}`, bytes);
  });

  const files = new Map<string, Uint8Array>();
  const half = blockMasksBytes(now.profile) / 2;
  for (const name of names) {
    const { tables, rows, cols, records } = tablesOf(now, name);
    if (records === 0) continue;
    const blocks = cols / now.profile.ring;
    for (let table = 0; table < tables; table += 1) {
      const key = maskKey(name, table);
      const old = held?.files.get(key);
      const isTouched = parts.some((part) => part.name === name && part.table === table);
      if (old !== undefined && !isTouched) {
        files.set(key, old);
        continue;
      }
      // The first masks of every block, then the second masks of every block.
      const file = new Uint8Array(masksBytes(cols));
      file.set(new TextEncoder().encode('RNP3'));
      file.set(await setupIdentifier(rows), 4);
      const oldBlocks = old === undefined ? 0 : (old.length - HEADER_BYTES) / (2 * half);
      for (let block = 0; block < blocks; block += 1) {
        const fresh = read.get(`${key}/${block}`);
        const at = HEADER_BYTES + block * half;
        if (fresh !== undefined) {
          file.set(fresh.subarray(0, half), at);
          file.set(fresh.subarray(half), at + blocks * half);
        } else if (old !== undefined) {
          file.set(old.subarray(at, at + half), at);
          file.set(old.subarray(at + oldBlocks * half, at + (oldBlocks + 1) * half), at + blocks * half);
        }
      }
      files.set(key, file);
    }
  }
  return { manifest: now, files };
};
