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
import { z } from 'zod';
import type { SyncArea } from '../umbradb/types.js';
import { type Manifest, parseManifest, writeManifest } from '../vendor/umbradb/private-sync/tables/index.js';
import { sha256, toHex } from './bytes.js';
import { FailedRecords } from './checks.js';
import type { HeldGroups } from './groups.js';
import type { HeldMasks } from './masks.js';
import type { SavedArea } from './types.js';

/** The parts of a state both areas have. */
export interface SavedParts {
  readonly manifest: Manifest;
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly masks: HeldMasks | undefined;
  /** By table name. */
  readonly groups: Readonly<Record<string, HeldGroups>>;
}

/** Files a height can change before their end; the others only grow. */
const REWRITTEN = ['spends', 'generation-paths'];

/** A height, a position, an index: a whole number of at least 0. */
export const whole = z.int().nonnegative();
/** A bigint, written as its decimal digits. */
export const decimal = z.string().regex(/^\d+$/).transform(BigInt);
export const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

const savedState = z.object({
  manifest: z.string(),
  /** The SHA-256 of every blob: one that has another is read again, not used. */
  digests: z.record(z.string(), hex32),
  /** By table name: the groups still to read, and since when. */
  waiting: z.record(z.string(), z.array(z.tuple([whole, whole]))),
  failed: z.array(z.tuple([z.string(), z.array(whole)])),
  own: z.unknown(),
});

/** Bigints as decimal digits, everything else as JSON has it. */
const jsonSafe = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_, part: unknown) => (typeof part === 'bigint' ? String(part) : part)));

/** A state as bytes and plain values. The files are given whole, from their first byte. */
export const savedArea = async (
  area: SyncArea,
  { manifest, files, masks, groups }: SavedParts,
  failed: FailedRecords,
  own: object,
): Promise<SavedArea> => {
  // Read before anything is waited for: a pass may run meanwhile, and note what failed.
  const failedNow = failed.entries();
  const blobs: Record<string, Uint8Array> = {};
  for (const [key, bytes] of masks?.files ?? []) blobs[`masks/${key}`] = bytes;
  for (const [name, { records }] of Object.entries(groups)) {
    for (const [group, record] of records) blobs[`groups/${name}/${group}`] = record;
  }
  const digests: Record<string, string> = {};
  for (const [key, bytes] of Object.entries(blobs)) digests[key] = toHex(await sha256(bytes));
  const waiting = Object.fromEntries(Object.entries(groups).map(([name, held]) => [name, [...held.waiting]]));
  return {
    area,
    genesis: manifest.genesis,
    height: manifest.height,
    eraFirstHeight: manifest.eraFirstHeight ?? null,
    files: Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => [name, { from: 0, bytes, rewritten: REWRITTEN.includes(name) }]),
    ),
    blobs,
    state: jsonSafe({ manifest: writeManifest(manifest), digests, waiting, failed: failedNow, own }),
  };
};

/**
 * The parts of a saved state, or undefined when it is not one of this area and chain. Damaged masks and records are
 * left out, so the next pass reads them again; the files are checked by their tags when they are read next.
 */
export const loadedArea = async <Own>(
  saved: SavedArea,
  { area, genesis, fileNames, own }: LoadedAs<Own>,
): Promise<(SavedParts & { readonly failed: FailedRecords; readonly own: Own }) | undefined> => {
  const state = savedState.extend({ own }).safeParse(saved.state);
  if (saved.area !== area || saved.genesis !== genesis || !state.success) return undefined;
  if (fileNames.some((name) => saved.files[name]?.from !== 0)) return undefined;
  const { digests, waiting, failed } = state.data;
  const manifest = readManifest(area, state.data.manifest);
  if (manifest?.genesis !== genesis || manifest.height !== saved.height) return undefined;

  const masks = new Map<string, Uint8Array>();
  const groups: Record<string, { records: Map<number, Uint8Array>; waiting: Map<number, number> }> = {};
  for (const [name, own] of Object.entries(waiting)) groups[name] = { records: new Map(), waiting: new Map(own) };
  for (const [key, bytes] of Object.entries(saved.blobs)) {
    if (digests[key] !== toHex(await sha256(bytes))) continue;
    const [kind, name, number] = key.split('/');
    if (kind === 'masks') masks.set(`${name}/${number}`, bytes);
    else groups[name]?.records.set(Number(number), bytes);
  }
  const files = Object.fromEntries(fileNames.map((name) => [name, saved.files[name].bytes]));
  return {
    manifest,
    files,
    masks: { manifest, files: masks },
    groups,
    failed: new FailedRecords(failed),
    own: state.data.own,
  };
};

export interface LoadedAs<Own> {
  readonly area: SyncArea;
  readonly genesis: string;
  readonly fileNames: readonly string[];
  /** What the area itself saved. */
  readonly own: z.ZodType<Own>;
}

/** The manifest of a saved state's height; undefined when the state is not in the form it is saved in. */
export const savedManifest = (saved: SavedArea): Manifest | undefined => {
  const state = savedState.safeParse(saved.state);
  return state.success ? readManifest(saved.area, state.data.manifest) : undefined;
};

const readManifest = (area: SyncArea, text: string): Manifest | undefined => {
  try {
    return parseManifest(`mod-${area}`, text);
  } catch {
    return undefined;
  }
};
