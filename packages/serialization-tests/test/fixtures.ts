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
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProtocolVersion, TransactionHistoryFormat } from '@midnightntwrk/wallet-sdk-abstractions';
import { LifecycleFormat } from '@midnightntwrk/wallet-sdk-capabilities/transactionLifecycle';
import { Serialization as DustV1Serialization } from '@midnightntwrk/wallet-sdk-dust-wallet/v1';
import { Serialization as DustV2Serialization } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { Serialization as DustV3Serialization } from '@midnightntwrk/wallet-sdk-dust-wallet/v3';
import { Serialization as ShieldedV1Serialization } from '@midnightntwrk/wallet-sdk-shielded/v1';
import { Serialization as ShieldedV2Serialization } from '@midnightntwrk/wallet-sdk-shielded/v2';
import { Serialization as ShieldedV3Serialization } from '@midnightntwrk/wallet-sdk-shielded/v3';
import { Serialization as UnshieldedV1Serialization } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v1';
import { Serialization as UnshieldedV2Serialization } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { Serialization as UnshieldedV3Serialization } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v3';

const FIXTURES_DIR = fileURLToPath(new URL('../fixtures', import.meta.url));

/**
 * Where the drift baselines live: what the current code writes, for every surface, one folder per writer.
 *
 * They are rewritten whenever the current output changes, so they carry no compatibility promise and are never frozen
 * fixtures. The leading underscore keeps the folder out of the surface listing.
 */
export const BASELINE_DIR = '_baseline';

/**
 * The wallet variants that write snapshots: V1 on ledger-v8 below `forks.v9`, V2 on ledger-v9 from it, V3 on ledger-v10
 * from `forks.v10`.
 *
 * All are real writers of the same surfaces, and a change to any is a change to a persisted format, so the gate runs
 * every check against each. The transaction-history and pending-transaction surfaces have one writer apiece, outside
 * the twins; they are listed under every variant so that every check has one shape of case to iterate.
 */
export const WRITERS = ['v1', 'v2', 'v3'] as const;

export type Writer = (typeof WRITERS)[number];

/**
 * The five persisted surfaces — the strings the SDK hands an application to store and hand back later.
 *
 * Each has its own format-version line, because a format version belongs to a surface, not to a release: the shielded
 * snapshot is still on `v1` while the transaction history and the transaction lifecycle store are on `v2`.
 */
export const SURFACES = ['shielded', 'unshielded', 'dust', 'tx-history', 'transaction-lifecycle'] as const;

export type Surface = (typeof SURFACES)[number];

/**
 * The format version each writer's code says it writes today, per surface, read from the code rather than restated here
 * — so this cannot drift from the source it is checking.
 *
 * The variants may write different versions of one surface: the V2 and V3 unshielded writers are on `v2`, because their
 * verifying key carries a tag the V1 writer's bare string does not.
 */
export const currentVersionOf: Record<Writer, Record<Surface, string>> = {
  v1: {
    shielded: ShieldedV1Serialization.SNAPSHOT_FORMAT_VERSION,
    unshielded: UnshieldedV1Serialization.SNAPSHOT_FORMAT_VERSION,
    dust: DustV1Serialization.SNAPSHOT_FORMAT_VERSION,
    'tx-history': TransactionHistoryFormat.CURRENT_FORMAT_VERSION,
    'transaction-lifecycle': LifecycleFormat.SNAPSHOT_FORMAT_VERSION,
  },
  v2: {
    shielded: ShieldedV2Serialization.SNAPSHOT_FORMAT_VERSION,
    unshielded: UnshieldedV2Serialization.SNAPSHOT_FORMAT_VERSION,
    dust: DustV2Serialization.SNAPSHOT_FORMAT_VERSION,
    'tx-history': TransactionHistoryFormat.CURRENT_FORMAT_VERSION,
    'transaction-lifecycle': LifecycleFormat.SNAPSHOT_FORMAT_VERSION,
  },
  v3: {
    shielded: ShieldedV3Serialization.SNAPSHOT_FORMAT_VERSION,
    unshielded: UnshieldedV3Serialization.SNAPSHOT_FORMAT_VERSION,
    dust: DustV3Serialization.SNAPSHOT_FORMAT_VERSION,
    'tx-history': TransactionHistoryFormat.CURRENT_FORMAT_VERSION,
    'transaction-lifecycle': LifecycleFormat.SNAPSHOT_FORMAT_VERSION,
  },
};

/**
 * One captured payload.
 *
 * `serialized` is verbatim — the exact string a published SDK handed an application to store. Nothing in this package
 * may edit it; that is what the frozen-file check in CI enforces. Everything else describes where it came from and what
 * it should contain once restored, so a test can assert on content rather than settling for "it did not throw".
 */
export type Fixture = {
  /** The surface this payload belongs to. */
  readonly surface: Surface;
  /** The format version of the payload's shape, e.g. `v1`. */
  readonly formatVersion: string;
  /** Where it came from: the release that wrote it, plus a variant suffix when a release has several. */
  readonly origin: string;
  /** `<surface>/<formatVersion>/<origin>`, for test names. */
  readonly id: string;
  /** The stored payload, exactly as it was written. */
  readonly serialized: string;
  /** What the payload should contain once restored. Which keys are present varies by fixture. */
  readonly expected: Record<string, unknown>;
  /** The package that wrote it, and its version, as recorded at capture time. */
  readonly writtenBy: { readonly name: string; readonly version: string };
};

/**
 * Format versions whose frozen fixtures sit under the name their surface had when they were written.
 *
 * The transaction lifecycle store was the pending transactions store while every release that wrote `v1` shipped.
 * Published fixtures are frozen, so those stay where they were captured; every later version is captured under the
 * surface's own name.
 */
const FOLDERS_BY_VERSION: Partial<Record<Surface, Readonly<Record<string, string>>>> = {
  'transaction-lifecycle': { v1: 'pending-transactions' },
};

/** The folder holding a surface's frozen fixtures of one format version. */
const folderOf = (surface: Surface, formatVersion: string): string =>
  FOLDERS_BY_VERSION[surface]?.[formatVersion] ?? surface;

const read = (surface: Surface, formatVersion: string, file: string): Fixture => {
  const folder = folderOf(surface, formatVersion);
  const raw = JSON.parse(readFileSync(join(FIXTURES_DIR, folder, formatVersion, file), 'utf8')) as Record<
    string,
    unknown
  >;
  const origin = file.replace(/\.json$/, '');
  return {
    surface,
    formatVersion,
    origin,
    id: `${folder}/${formatVersion}/${origin}`,
    serialized: raw['serialized'] as string,
    expected: (raw['expected'] ?? {}) as Record<string, unknown>,
    writtenBy: { name: raw['name'] as string, version: raw['version'] as string },
  };
};

const dirsIn = (path: string): readonly string[] =>
  existsSync(path)
    ? readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];

/**
 * Every format version that has frozen fixtures for a surface, oldest first.
 *
 * @param surface - The persisted surface.
 * @returns The version folder names, e.g. `['v1', 'v2']`.
 */
export const frozenVersionsOf = (surface: Surface): readonly string[] =>
  [
    ...new Set([
      ...dirsIn(join(FIXTURES_DIR, surface)),
      ...Object.entries(FOLDERS_BY_VERSION[surface] ?? {})
        .filter(([formatVersion, folder]) => existsSync(join(FIXTURES_DIR, folder, formatVersion)))
        .map(([formatVersion]) => formatVersion),
    ]),
  ].sort();

/**
 * Every frozen payload for a surface, across every format version it has fixtures for.
 *
 * @param surface - The persisted surface.
 * @returns Every fixture, ordered by format version then origin.
 */
export const fixturesFor = (surface: Surface): readonly Fixture[] =>
  frozenVersionsOf(surface).flatMap((formatVersion) =>
    readdirSync(join(FIXTURES_DIR, folderOf(surface, formatVersion), formatVersion))
      .filter((file) => file.endsWith('.json'))
      .sort()
      .map((file) => read(surface, formatVersion, file)),
  );

/**
 * The drift baseline file names for a writer and surface — one per fixture variant, so a surface with several shapes
 * keeps them all.
 *
 * @param writer - The variant whose output the baseline records.
 * @param surface - The persisted surface.
 * @returns The baseline filenames, e.g. `['shielded-deep.json', 'shielded.json']`; empty when none was captured.
 */
export const baselineFilesFor = (writer: Writer, surface: Surface): readonly string[] => {
  const dir = join(FIXTURES_DIR, BASELINE_DIR, writer);
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((file) => file === `${surface}.json` || file.startsWith(`${surface}-`))
        .sort()
    : [];
};

/**
 * Which readers a stored payload could actually be handed.
 *
 * The wallet layer routes a snapshot to the variant that owns its `protocolVersion`, so a payload written below
 * `forks.v9` reaches the V1 reader, one written from it the V2 reader and one written from `forks.v10` the V3 reader. A
 * build that registers only the V2 or only the V3 variant has nothing else to open anything with, so those readers are
 * additionally handed everything — which is the reason the checks in this package run per writer in the first place.
 *
 * The combination that is left out is the V1 reader against a payload written past the fork. Routing never produces it,
 * no single-variant build produces it either, and asking for it would hold the V1 reader to a shape it was never going
 * to meet: for shielded and dust the twins share one format version, so such a payload decodes against the V1 schema
 * and the V2-only fields on it are simply not V1's to account for. Every frozen payload today was written by a V1-era
 * release, so nothing is skipped yet; this exists so the first captured ledger-v9 fixture does not turn the
 * preservation gates red for a question routing forbids.
 *
 * The two single-writer surfaces are not routed at all and are read the same way whichever writer a case is filed
 * under, so they are handed to both.
 *
 * @param writer - The variant whose reader is being considered.
 * @param surface - The persisted surface.
 * @param serialized - The stored payload.
 * @returns Whether that reader could be handed that payload.
 */
export const isHandedTo = (writer: Writer, surface: Surface, serialized: string): boolean => {
  if (surface === 'tx-history' || surface === 'transaction-lifecycle') return true;
  if (writer !== 'v1') return true;
  const payload: unknown = JSON.parse(serialized);
  const declared =
    typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)['protocolVersion']
      : undefined;
  // A payload that declares no protocol version predates the field, so it can only have been written below the fork.
  return declared === undefined || BigInt(declared as string | number) < ProtocolVersion.V9NativeForkVersion;
};

/**
 * The format version a payload is in, read from the payload itself.
 *
 * A payload with no envelope is the first version of its surface — the envelope did not exist when it was written, so
 * its absence is the marker. No payload has ever been written carrying the literal `v1`.
 *
 * Deliberately not `TransactionHistoryFormat.detectVersion`, whose fallback is `unrecognised`. This one answers a
 * different question: it reads the declared version of any persisted surface, in a corpus where every payload is known
 * to be one this repo wrote, so a payload with no envelope is the first format by definition rather than one that
 * failed to parse. Refusing an unrecognised shape is the SDK's job; here it would only hide which fixture is wrong
 * behind a fixture-loading error.
 *
 * @param serialized - The stored payload.
 * @returns The format version, e.g. `v1`.
 */
export const declaredVersionOf = (serialized: string): string => {
  const payload: unknown = JSON.parse(serialized);
  if (Array.isArray(payload)) return 'v1';
  if (typeof payload === 'object' && payload !== null) {
    const version = (payload as Record<string, unknown>)['version'];
    if (typeof version === 'string') return version;
  }
  return 'v1';
};

/** Where an upgrade step puts the content a superseded format held, and the paths it gives a new name. */
export type Upgrade = Readonly<{ contentKey: string; renamed: Readonly<Record<string, string>> }>;

/**
 * The upgrade steps that re-root or rename what they carry, per surface and the version they leave. The preservation
 * checks hold a renamed path to its new name, so they still fail when the field itself goes missing.
 */
const UPGRADES: Readonly<Partial<Record<Surface, Readonly<Record<string, Upgrade>>>>> = {
  // v2 keeps one lifecycle record per transaction under `records`, and a record began when its item was created.
  'transaction-lifecycle': { v1: { contentKey: 'records', renamed: { '[].creationTime': '[].createdAt' } } },
};

/**
 * The upgrade a rewrite went through: the step for the version a payload was stored in, when it was written back in
 * another.
 *
 * @param surface - The persisted surface.
 * @param stored - The stored payload.
 * @param rewritten - What the current code wrote back for it.
 * @returns The step, or `undefined` when the payload kept its version or the step moved nothing.
 */
export const upgradeOf = (surface: Surface, stored: string, rewritten: string): Upgrade | undefined =>
  declaredVersionOf(stored) === declaredVersionOf(rewritten)
    ? undefined
    : UPGRADES[surface]?.[declaredVersionOf(stored)];

/**
 * One recorded baseline: what the current code wrote the last time the baseline was captured.
 *
 * It is not a compatibility fixture and carries no promise — it exists so that a change to what this build _writes_
 * cannot pass unnoticed.
 *
 * @param writer - The variant whose output the baseline records.
 * @param file - The baseline filename, from {@link baselineFilesFor}.
 * @returns The baseline payload and the format version it declares.
 * @throws When the baseline is missing, which means it was never captured.
 */
export const baseline = (
  writer: Writer,
  file: string,
): { readonly serialized: string; readonly formatVersion: string } => {
  const path = join(FIXTURES_DIR, BASELINE_DIR, writer, file);
  if (!existsSync(path)) {
    throw new Error(`no drift baseline '${writer}/${file}'. Capture one with: yarn capture`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const serialized = raw['serialized'] as string;
  return { serialized, formatVersion: declaredVersionOf(serialized) };
};
