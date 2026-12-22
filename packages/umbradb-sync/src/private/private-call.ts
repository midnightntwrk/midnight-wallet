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
import { nextTask } from '../platform/scan-pool.js';
import { UmbraAnswerError } from '../umbradb/errors.js';
import type { IpirClient, IpirRequestState } from '../vendor/umbradb/private-sync/ipir-sp/client/index.js';
import {
  callLayout,
  countsParameter,
  cryptoRandom,
  type Manifest,
  placeKey,
  recordOfRow,
  tablesOf,
} from '../vendor/umbradb/private-sync/tables/index.js';
import { type HeldMasks, maskKey } from './masks.js';
import type { PassReads } from './reads.js';

interface AskedRow {
  readonly row: number;
  /** The wallet's records in the row; none for a row that only fills the call. */
  readonly keys: number[];
}

/**
 * The rows a call asks of each table, `size` of each: the rows of the wallet's records in the order given, as many as
 * fit, then random ones. Records of a row already asked come along.
 */
const rowsToAsk = (manifest: Manifest, name: string, keys: readonly number[], size: number): readonly AskedRow[][] => {
  const { tables, rows } = tablesOf(manifest, name);
  const asked = Array.from({ length: tables }, (): AskedRow[] => []);
  for (const key of keys) {
    const { table, row } = placeKey(manifest, name, key);
    const same = asked[table].find((other) => other.row === row);
    if (same !== undefined) same.keys.push(key);
    else if (asked[table].length < size) asked[table].push({ row, keys: [key] });
  }
  for (const own of asked) while (own.length < size) own.push({ row: cryptoRandom(rows), keys: [] });
  return asked;
};

/** Milliseconds of work on the calling thread before timers and answers are let through. */
const WORK_MS = 10;

/** Lets the thread's other tasks through when it has worked for long, and stops where the signal says so. */
const breaks = ({ context, signal }: PassReads): (() => Promise<void>) => {
  const { monotonic } = context.platform;
  let since = monotonic();
  return async () => {
    if (monotonic() - since > WORK_MS) {
      await nextTask();
      since = monotonic();
    }
    signal.throwIfAborted();
  };
};

/**
 * One private call of a name, at the manifest's height: as many requests and bytes whatever is asked, every answer
 * decoded. A name without a record yet has no call, for any wallet.
 *
 * @param keys The records wanted, the most wanted first.
 * @returns The bytes of each record whose row had room in the call; the others wait for the next pass.
 */
export const readRecords = async (
  reads: PassReads,
  ipir: IpirClient,
  manifest: Manifest,
  masks: HeldMasks,
  name: string,
  keys: readonly number[],
): Promise<ReadonlyMap<number, Uint8Array>> => {
  const { context, area, signal } = reads;
  const { profile } = manifest;
  const { tables, geometry, rows, cols, records } = tablesOf(manifest, name);
  if (records === 0) return new Map();
  const full = callLayout(manifest, name).requestsPerTable;
  const size = Math.min(full, context.requestsPerTable ?? full);
  const layout = callLayout(
    manifest,
    name,
    Array.from({ length: tables }, () => size),
  );
  const asked = rowsToAsk(manifest, name, keys, size);

  const clients = asked.map((_, table) => {
    const own = masks.files.get(maskKey(name, table));
    if (own === undefined) throw new Error(`the masks of ${name} were not read`);
    return ipir.client({ rows, cols, masks: own });
  });
  try {
    const pause = breaks(reads);
    const body = new Uint8Array(layout.bodyBytes);
    const requests: { readonly table: number; readonly asked: AskedRow; readonly state: IpirRequestState }[] = [];
    for (const [table, own] of asked.entries()) {
      for (const row of own) {
        const { bytes, state } = clients[table].request(row.row);
        body.set(bytes, requests.length * layout.requestBytes);
        requests.push({ table, asked: row, state });
        await pause();
      }
    }

    const started = context.platform.monotonic();
    const answer = await reads.patiently(() =>
      area.query(name, manifest.height, body, countsParameter(layout), { signal }),
    );
    context.onPrivateCall?.({
      area: area.area,
      table: name,
      height: manifest.height,
      requests: requests.length,
      bytesUp: body.length,
      bytesDown: answer.length,
      ms: context.platform.monotonic() - started,
    });
    if (answer.length !== layout.answerBodyBytes) {
      throw new UmbraAnswerError(`the answer to a private call of ${name} has another length than its call's`);
    }

    // The bytes of whole cells: a record of odd length keeps the byte after it, which its reader checks.
    const recordBytes = geometry.cellsPerRecord * profile.cellBytes;
    const found = new Map<number, Uint8Array>();
    for (const [i, { table, asked: row, state }] of requests.entries()) {
      const own = answer.subarray(i * layout.answerBytes, (i + 1) * layout.answerBytes);
      const cells = clients[table].decode(state, own);
      for (const key of row.keys) found.set(key, recordOfRow(profile, recordBytes, { rows, tables }, key, cells));
      await pause();
    }
    return found;
  } finally {
    for (const client of clients) client.free();
  }
};
