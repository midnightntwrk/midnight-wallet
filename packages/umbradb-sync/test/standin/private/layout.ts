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
import {
  IPIR_SP_1,
  type Manifest,
  placeRecord,
  recordCells,
  recordGeometry,
  recordRuns,
  recordsPerBlock,
  tablesFor,
} from '../../../src/vendor/umbradb/private-sync/tables/index.js';

/** The records of one table's name as of a height, laid out as UmbraDB lays them out. */
export interface TableContent {
  readonly recordBytes: number;
  readonly records: readonly Uint8Array[];
  readonly tables: number;
  readonly rows: number;
  readonly cols: number;
  /** By table and column block, a digest of what the block holds: its masks follow from it. */
  readonly digests: readonly (readonly Uint8Array[])[];
}

/** One height of an area: what its routes answer from. */
export interface AreaAt {
  readonly manifest: Manifest;
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly tables: Readonly<Record<string, TableContent>>;
}

const { ring } = IPIR_SP_1;

/** The records laid out over at least `tables` tables. */
export const layOut = (recordBytes: number, records: readonly Uint8Array[], atLeast: number): TableContent => {
  const layout = tablesFor(IPIR_SP_1, recordBytes, records.length, atLeast);
  const hashes = Array.from({ length: layout.tables }, () =>
    Array.from({ length: layout.cols / ring }, () => createHash('sha256').update(`${layout.rows} ${recordBytes}`)),
  );
  records.forEach((record, key) => {
    for (const { table, block, row, col, cells } of recordRuns(IPIR_SP_1, recordBytes, layout, key, record)) {
      hashes[table][block].update(`${row} ${col}`).update(cells);
    }
  });
  const digests = hashes.map((blocks) => blocks.map((hash) => Uint8Array.from(hash.digest())));
  return { recordBytes, records, ...layout, digests };
};

/** The cells of one row, as bytes; `served` may change a record on its way out. */
export const rowOf = (
  content: TableContent,
  table: number,
  row: number,
  served: (key: number, record: Uint8Array) => Uint8Array,
): Uint8Array => {
  const { recordBytes, records, cols, tables } = content;
  const cells = new Uint16Array(cols);
  const geometry = recordGeometry(IPIR_SP_1, recordBytes);
  const inUnit = recordsPerBlock(geometry, content.rows);
  for (let index = row * geometry.recordsPerRow; index * tables + table < records.length; index += inUnit) {
    for (let slot = 0; slot < geometry.recordsPerRow; slot += 1) {
      const key = (index + slot) * tables + table;
      const record = records[key];
      if (record === undefined) break;
      const { firstColumn } = placeRecord(IPIR_SP_1, recordBytes, content, key);
      cells.set(recordCells(served(key, record), geometry.cellsPerRecord), firstColumn);
    }
  }
  return new Uint8Array(cells.buffer);
};

/** The heights a manifest gives for each column block of a table changed in place, from the height before. */
export const changedHeights = (
  content: TableContent,
  height: number,
  before: AreaAt | undefined,
  name: string,
): readonly (readonly number[])[] =>
  content.digests.map((blocks, table) =>
    blocks.map((digest, block) => {
      const old = before?.tables[name]?.digests[table]?.[block];
      const since = before?.manifest.names[name]?.changed?.[table]?.[block];
      return old !== undefined && since !== undefined && Buffer.compare(old, digest) === 0 ? since : height;
    }),
  );

/** The tag of a file, from UmbraDB's `public-files.md`. */
export const etagOf = (
  file: { readonly module: string; readonly name: string; readonly genesis: string; readonly era: number },
  bytes: Uint8Array,
): string => {
  const era = new Uint8Array(BigUint64Array.of(BigInt(file.era)).buffer);
  return createHash('sha256')
    .update('umbradb-file-etag-1\0')
    .update(Buffer.from(file.genesis, 'hex'))
    .update(era)
    .update(Uint8Array.of(file.module.length))
    .update(file.module)
    .update(Uint8Array.of(file.name.length))
    .update(file.name)
    .update(createHash('sha256').update(bytes).digest())
    .digest('hex');
};
