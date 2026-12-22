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
import { type StandInChain, hash32 } from './chain.js';
import { refusal } from './answers.js';
import type { StandInArea } from './types.js';

/** The first height of the Dust era in the manifests of `manifestArea`. */
export const DUST_ERA = 0;

const PROFILE = { name: 'ipir-sp-1', ring: 2048, cellBytes: 2, maxRows: 32768, maxCells: 2 ** 30, callRequests: 32 };
const TABLE = { tables: 1, rows: 2048, cols: 2048 };
const GROUPS = { fileBytes: 32, tableBytes: 8192, tables: 1, rows: 2048, cols: 4096 };
const ROOTS = { root: hash32('root'), openRoot: hash32('open root') };

const etag = (name: string) => ({ etag: hash32(`etag ${name}`) });

const NAMES = {
  shielded: {
    commitments: { fileBytes: 36, tableBytes: 98, entries: 300, ...TABLE, ...etag('commitments') },
    nullifiers: { fileBytes: 7, tableBytes: 33, entries: 300, ...TABLE, ...etag('nullifiers') },
    paths: { ...GROUPS, ...ROOTS, ...etag('paths') },
    'date-map': { entries: 1, ...etag('date-map') },
  },
  dust: {
    spends: { chunkEntries: 4096, entries: 5, ...etag('spends') },
    paths: { ...GROUPS, leaves: 300, ...ROOTS, ...etag('dust paths') },
    'first-coins': { fileBytes: 4, tableBytes: 64, entries: 300, ...TABLE, changed: [[0]], ...etag('first-coins') },
    'first-coins-changes': { fileBytes: 8, entries: 1, ...etag('first-coins-changes') },
    'generation-paths': { ...GROUPS, ...ROOTS, changed: [[0, 0]], ...etag('generation-paths') },
    'date-map': { entries: 1, ...etag('dust date-map') },
  },
};

/** The manifest of an area at the chain's last block, as the JSON value UmbraDB answers. */
export const manifestOf = (area: 'shielded' | 'dust', { last, blocks }: StandInChain): Record<string, unknown> => ({
  format: 1,
  genesis: blocks[0]?.hash,
  height: last.height,
  blockHash: last.hash,
  blockTime: `${new Date(last.timeMs).toISOString().slice(0, 19)}Z`,
  oldestHeight: Math.max(0, last.height - 19),
  globalTtl: 1_209_600,
  ...(area === 'dust'
    ? {
        eraFirstHeight: DUST_ERA,
        parameters: { nightDustRatio: '5000000000', generationDecayRate: '8267', dustGracePeriodSeconds: '10800' },
      }
    : {}),
  profile: PROFILE,
  ...NAMES[area],
});

/** An area that answers its manifests and nothing else: enough for `connect`, with no file or table behind it. */
export const manifestArea = (area: 'shielded' | 'dust', chain: StandInChain): StandInArea => ({
  area,
  generations: () => undefined,
  answer: ({ path }) =>
    path === 'manifest' || path === `${chain.last.height}/manifest`
      ? {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify(manifestOf(area, chain)),
        }
      : refusal(404, 'not-found'),
});
