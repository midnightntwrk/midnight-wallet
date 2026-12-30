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
import { InMemoryTransactionHistoryStorage } from '@midnightntwrk/wallet-sdk-abstractions';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { Lifecycle } from '@midnightntwrk/wallet-sdk-capabilities/transactionLifecycle';
import { Serialization as DustV1Serialization } from '@midnightntwrk/wallet-sdk-dust-wallet/v1';
import { Serialization as DustV2Serialization } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { Serialization as DustV3Serialization } from '@midnightntwrk/wallet-sdk-dust-wallet/v3';
import {
  DefaultForkSchedule,
  WalletEntrySchema,
  lifecycleTransactionTraits,
  mergeWalletEntries,
} from '@midnightntwrk/wallet-sdk-facade';
import {
  CoreWallet as ShieldedV1CoreWallet,
  Serialization as ShieldedV1Serialization,
} from '@midnightntwrk/wallet-sdk-shielded/v1';
import {
  CoreWallet as ShieldedV2CoreWallet,
  Serialization as ShieldedV2Serialization,
} from '@midnightntwrk/wallet-sdk-shielded/v2';
import {
  CoreWallet as ShieldedV3CoreWallet,
  Serialization as ShieldedV3Serialization,
} from '@midnightntwrk/wallet-sdk-shielded/v3';
import { Serialization as UnshieldedV1Serialization } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v1';
import { Serialization as UnshieldedV2Serialization } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { Serialization as UnshieldedV3Serialization } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v3';
import { EitherOps } from '@midnightntwrk/wallet-sdk-utilities';
import { fixturesFor, type Fixture, type Surface, type Writer } from './fixtures.js';

/**
 * The registry the facade itself keeps its lifecycle records with, built from the fork schedule it presets, so a
 * payload is rewritten here exactly as it would be by a wallet an application hands it back to.
 */
const lifecycleTraits = lifecycleTransactionTraits(DefaultForkSchedule);

type Rewriter = (serialized: string) => Promise<string> | string;

/** The surfaces with one writer outside the twins, rewritten the same way whichever variant a case is filed under. */
const singleWriterRewriters: Pick<Record<Surface, Rewriter>, 'tx-history' | 'transaction-lifecycle'> = {
  'tx-history': (s) => InMemoryTransactionHistoryStorage.restore(s, WalletEntrySchema, mergeWalletEntries).serialize(),
  'transaction-lifecycle': (s) =>
    Lifecycle.serialize(EitherOps.getOrThrowLeft(Lifecycle.deserialize(s, lifecycleTraits)), lifecycleTraits),
};

const shieldedV1 = ShieldedV1Serialization.makeDefaultV1SerializationCapability();
const shieldedV2 = ShieldedV2Serialization.makeDefaultV2SerializationCapability();
const shieldedV3 = ShieldedV3Serialization.makeDefaultV3SerializationCapability();
/**
 * A fixed instant for the unshielded readers. A booking stored without an expiry is dated a lifetime ahead of the
 * moment it is read back, so without a pinned clock the rewritten payload would differ on every run and the baseline
 * could never be matched.
 */
const frozenClock = { now: () => new Date('2026-03-01T12:00:00.000Z') };
const unshieldedV1 = UnshieldedV1Serialization.makeDefaultV1SerializationCapability({ clock: frozenClock });
const unshieldedV2 = UnshieldedV2Serialization.makeDefaultV2SerializationCapability({ clock: frozenClock });
const unshieldedV3 = UnshieldedV3Serialization.makeDefaultV3SerializationCapability({ clock: frozenClock });
const dustV1 = DustV1Serialization.makeDefaultV1SerializationCapability();
const dustV2 = DustV2Serialization.makeDefaultV2SerializationCapability();
const dustV3 = DustV3Serialization.makeDefaultV3SerializationCapability();

/**
 * Restore a stored payload with the current code and write it straight back out, per writer and surface.
 *
 * Used by the drift test to compare against the recorded baseline, and by the same test in capture mode to record a new
 * one. One implementation for both, so the thing being recorded and the thing being checked can never diverge. Every
 * variant is here because each is a writer of these surfaces: what the V2 variant writes from `forks.v9`, and the V3
 * variant from `forks.v10`, is as much a persisted format as what the V1 variant writes below `forks.v9`.
 */
const rewriters: Record<Writer, Record<Surface, Rewriter>> = {
  v1: {
    shielded: (s) => shieldedV1.serialize(EitherOps.getOrThrowLeft(shieldedV1.deserialize(null, s))),
    unshielded: (s) => unshieldedV1.serialize(EitherOps.getOrThrowLeft(unshieldedV1.deserialize(s))),
    dust: (s) => dustV1.serialize(EitherOps.getOrThrowLeft(dustV1.deserialize(null, s))),
    ...singleWriterRewriters,
  },
  v2: {
    shielded: (s) => shieldedV2.serialize(EitherOps.getOrThrowLeft(shieldedV2.deserialize(null, s))),
    unshielded: (s) => unshieldedV2.serialize(EitherOps.getOrThrowLeft(unshieldedV2.deserialize(s))),
    dust: (s) => dustV2.serialize(EitherOps.getOrThrowLeft(dustV2.deserialize(null, s))),
    ...singleWriterRewriters,
  },
  v3: {
    shielded: (s) => shieldedV3.serialize(EitherOps.getOrThrowLeft(shieldedV3.deserialize(null, s))),
    unshielded: (s) => unshieldedV3.serialize(EitherOps.getOrThrowLeft(unshieldedV3.deserialize(s))),
    dust: (s) => dustV3.serialize(EitherOps.getOrThrowLeft(dustV3.deserialize(null, s))),
    ...singleWriterRewriters,
  },
};

/**
 * Restore a payload with the current code and serialize it again.
 *
 * @param writer - The variant doing the reading and writing.
 * @param surface - The persisted surface the payload belongs to.
 * @param serialized - The stored payload.
 * @returns What that writer writes for that payload.
 */
export const rewriteWithCurrentCode = (
  writer: Writer,
  surface: Surface,
  serialized: string,
): Promise<string> | string => rewriters[writer][surface](serialized);

/** A fixture origin is `facade-<version>` with an optional `-<variant>` suffix, e.g. `facade-4.1.0-deep`. */
const parseOrigin = (origin: string): { readonly version: readonly number[]; readonly variant: string } => {
  const match = /^facade-(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(origin);
  if (match === null) return { version: [0, 0, 0], variant: '' };
  return { version: [Number(match[1]), Number(match[2]), Number(match[3])], variant: match[4] ?? '' };
};

/** A baseline filename is `<surface>.json` or `<surface>-<variant>.json`. */
export const variantOfBaseline = (surface: Surface, file: string): string =>
  file.replace(/\.json$/, '') === surface ? '' : file.replace(/\.json$/, '').slice(surface.length + 1);

/**
 * A baseline derived from a frozen fixture by one state step a running wallet takes, so that a shape only a running
 * wallet writes is frozen too.
 *
 * A plain rewrite records only what a stored payload already held. Some fields are written by the wallet after it has
 * been restored and nothing published has ever stored them, so no frozen fixture carries them and a rewrite can never
 * show them. The step is pure and runs at the pinned instant, so the capture is as deterministic as a rewrite.
 */
export type DerivedBaseline = Readonly<{
  surface: Surface;
  /** The baseline's own variant: the file is `<surface>-<variant>.json`. */
  variant: string;
  /** The frozen fixture variant the step starts from. */
  from: string;
  /** What the step does, recorded in the baseline file so a reader knows what it is looking at. */
  step: string;
}>;

/**
 * The history a shielded wallet owes: two transactions it has applied but not yet written, one applied by the V1
 * variant and carried across the v9 fork, one applied by the V2 variant. A coin value beyond 64 bits pins how the
 * section's amounts are written.
 */
const owedShieldedHistory = [
  {
    hash: 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204',
    protocolVersion: 8,
    shielded: {
      receivedCoins: [
        {
          type: '0000000000000000000000000000000000000000000000000000000000000000',
          nonce: 'aa'.repeat(32),
          value: 100n,
          mtIndex: 3n,
        },
      ],
      spentCoins: [],
    },
  },
  {
    hash: '9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7',
    protocolVersion: 9,
    shielded: {
      receivedCoins: [],
      spentCoins: [
        {
          type: '0000000000000000000000000000000000000000000000000000000000000000',
          nonce: 'bb'.repeat(32),
          value: 2n ** 70n,
          mtIndex: 0n,
        },
      ],
    },
  },
];

/** A dust UTxO the frozen dust wallet owes history for, whole as the ledger reports it. */
const owedDustUtxo = (nonce: bigint, initialValue: bigint, mtIndex: bigint) => ({
  initialValue,
  owner: 41375247691748868435111298282257970623714242361865791457190425084566622432751n,
  nonce,
  seq: 3,
  ctime: new Date('2026-03-01T12:00:00.123Z'),
  backingNight: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
  mtIndex,
});

/**
 * A backlog owing each of `owed`, as the wallet that applied them holds it. Each is for a transaction of its own, so
 * owing them reads only their hashes and never merges two.
 */
const owing = <TEntry>(
  hashOf: (entry: TEntry) => string,
  owed: readonly TEntry[],
): HistoryBacklog.HistoryBacklog<TEntry> =>
  HistoryBacklog.fromEntries({ hashOf, merge: (_owed, later) => later, equals: () => true }, owed);

/**
 * The history a dust wallet owes: two transactions it has applied but not yet written, one applied by the V1 variant
 * and carried across the v9 fork, one applied by the V2 variant. Each UTxO is owed whole, owner and creation time
 * included; an initial value beyond 64 bits pins how the amounts are written.
 */
const owedDustHistory = [
  {
    hash: 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204',
    protocolVersion: 8,
    dust: { receivedUtxos: [owedDustUtxo(11n, 100n, 3n)], spentUtxos: [] },
  },
  {
    hash: '9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7',
    protocolVersion: 9,
    dust: { receivedUtxos: [], spentUtxos: [owedDustUtxo(12n, 2n ** 70n, 0n)] },
  },
];

/** An unshielded UTxO the frozen unshielded wallet owes history for, as sync delivers it. */
const owedUnshieldedUtxo = (value: bigint, intentHash: string, outputNo: number) => ({
  utxo: {
    value,
    owner: '7e8874dfd9a2a2bd7dfed8d65f4d108708df76c564c79bb2e127c75bda9369ac',
    type: '0000000000000000000000000000000000000000000000000000000000000000',
    intentHash,
    outputNo,
  },
  meta: { ctime: new Date('2026-03-01T12:00:00.123Z'), registeredForDustGeneration: true },
});

/**
 * The history an unshielded wallet owes: two transactions it has applied but not yet written, each whole as sync
 * delivered it, one applied by the V1 variant and carried across the v9 fork, one applied by the V2 variant, the second
 * the last the frozen wallet applied. The first carries every optional field and the second none, so both shapes are
 * pinned; a value beyond 64 bits pins how the amounts are written.
 */
/** What a wallet's backlog field owes one of. */
type OwedIn<TField> = NonNullable<TField> extends HistoryBacklog.HistoryBacklog<infer TEntry> ? TEntry : never;

const owedUnshieldedHistory: readonly OwedIn<Parameters<typeof unshieldedV2.serialize>[0]['historyBacklog']>[] = [
  {
    type: 'UnshieldedTransaction',
    transaction: {
      id: 4,
      hash: 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204',
      type: 'RegularTransaction',
      protocolVersion: 8,
      identifiers: ['a1'.repeat(32)],
      block: { hash: 'b1'.repeat(32), height: 40, timestamp: new Date('2026-03-01T12:00:00.123Z') },
      fees: { paidFees: 2n ** 70n, estimatedFees: 2n ** 70n + 1n },
      transactionResult: { status: 'PARTIAL_SUCCESS', segments: [{ id: 1, success: false }] },
    },
    createdUtxos: [owedUnshieldedUtxo(2n ** 70n, 'c1'.repeat(32), 0)],
    spentUtxos: [owedUnshieldedUtxo(1000000n, '55'.repeat(32), 0)],
    status: 'PARTIAL_SUCCESS',
  },
  {
    type: 'UnshieldedTransaction',
    transaction: {
      id: 5,
      hash: '9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7',
      type: 'SystemTransaction',
      protocolVersion: 9,
      block: { hash: 'b2'.repeat(32), height: 41, timestamp: new Date('2026-03-01T12:00:06.000Z') },
    },
    createdUtxos: [owedUnshieldedUtxo(5n, 'c2'.repeat(32), 1)],
    spentUtxos: [],
    status: 'SUCCESS',
  },
];

/**
 * A booked coin's record — when sync first saw the booking, and its transaction's TTL — is written only once a sync
 * update has seen it, so no stored payload carries it before the wallet has run. The `pending` fixture holds the
 * booking itself; one sweep with no keys dates it without releasing it, which is exactly what a wallet writes after its
 * first update on a quiet chain.
 *
 * The history a wallet owes is likewise written only by a wallet that has applied a transaction and not yet recorded
 * it, which no published release ever stored.
 */
export const DERIVED_BASELINES: readonly DerivedBaseline[] = [
  {
    surface: 'shielded',
    variant: 'booked',
    from: 'pending',
    step: `one booking sweep with no keys at ${frozenClock.now().toISOString()}`,
  },
  {
    surface: 'shielded',
    variant: 'owing',
    from: '',
    step: 'owes the history of two applied transactions it has not yet written, one applied at ledger-v8, one at ledger-v9',
  },
  {
    surface: 'dust',
    variant: 'owing',
    from: '',
    step: 'owes the history of two applied transactions it has not yet written, one applied at ledger-v8, one at ledger-v9',
  },
  {
    surface: 'unshielded',
    variant: 'owing',
    from: '',
    step: 'owes the history of two applied transactions it has not yet written, one applied at ledger-v8, one at ledger-v9',
  },
];

/** The derived baseline a filename names, if it names one. */
export const derivedBaselineFor = (surface: Surface, baselineFile: string): DerivedBaseline | undefined =>
  DERIVED_BASELINES.find(
    (derived) => derived.surface === surface && derived.variant === variantOfBaseline(surface, baselineFile),
  );

/** The one state step each derived baseline applies, per writer. Keyed by `<surface>-<variant>`. */
const derivedSteps: Record<Writer, Record<string, (serialized: string) => string>> = {
  v1: {
    'shielded-booked': (s) =>
      shieldedV1.serialize(
        ShieldedV1CoreWallet.expireBookings(
          EitherOps.getOrThrowLeft(shieldedV1.deserialize(null, s)),
          undefined,
          frozenClock.now(),
        ),
      ),
    'shielded-owing': (s) =>
      shieldedV1.serialize({
        ...EitherOps.getOrThrowLeft(shieldedV1.deserialize(null, s)),
        historyBacklog: owing((owed) => owed.hash, owedShieldedHistory),
      }),
    'dust-owing': (s) =>
      dustV1.serialize({
        ...EitherOps.getOrThrowLeft(dustV1.deserialize(null, s)),
        historyBacklog: owing((owed) => owed.hash, owedDustHistory),
      }),
    'unshielded-owing': (s) =>
      unshieldedV1.serialize({
        ...EitherOps.getOrThrowLeft(unshieldedV1.deserialize(s)),
        historyBacklog: owing((owed) => owed.transaction.hash, owedUnshieldedHistory),
      }),
  },
  v2: {
    'shielded-booked': (s) =>
      shieldedV2.serialize(
        ShieldedV2CoreWallet.expireBookings(
          EitherOps.getOrThrowLeft(shieldedV2.deserialize(null, s)),
          undefined,
          frozenClock.now(),
        ),
      ),
    'shielded-owing': (s) =>
      shieldedV2.serialize({
        ...EitherOps.getOrThrowLeft(shieldedV2.deserialize(null, s)),
        historyBacklog: owing((owed) => owed.hash, owedShieldedHistory),
      }),
    'dust-owing': (s) =>
      dustV2.serialize({
        ...EitherOps.getOrThrowLeft(dustV2.deserialize(null, s)),
        historyBacklog: owing((owed) => owed.hash, owedDustHistory),
      }),
    'unshielded-owing': (s) =>
      unshieldedV2.serialize({
        ...EitherOps.getOrThrowLeft(unshieldedV2.deserialize(s)),
        historyBacklog: owing((owed) => owed.transaction.hash, owedUnshieldedHistory),
      }),
  },
  v3: {
    'shielded-booked': (s) =>
      shieldedV3.serialize(
        ShieldedV3CoreWallet.expireBookings(
          EitherOps.getOrThrowLeft(shieldedV3.deserialize(null, s)),
          undefined,
          frozenClock.now(),
        ),
      ),
    'shielded-owing': (s) =>
      shieldedV3.serialize({
        ...EitherOps.getOrThrowLeft(shieldedV3.deserialize(null, s)),
        historyBacklog: owing((owed) => owed.hash, owedShieldedHistory),
      }),
    'dust-owing': (s) =>
      dustV3.serialize({
        ...EitherOps.getOrThrowLeft(dustV3.deserialize(null, s)),
        historyBacklog: owing((owed) => owed.hash, owedDustHistory),
      }),
    'unshielded-owing': (s) =>
      unshieldedV3.serialize({
        ...EitherOps.getOrThrowLeft(unshieldedV3.deserialize(s)),
        historyBacklog: owing((owed) => owed.transaction.hash, owedUnshieldedHistory),
      }),
  },
};

/**
 * What a writer records for a baseline file: a plain rewrite, or the derived step when the file names a derived
 * baseline.
 *
 * @param writer - The variant doing the reading and writing.
 * @param surface - The persisted surface the payload belongs to.
 * @param baselineFile - The baseline filename, e.g. `shielded-booked.json`.
 * @param serialized - The stored payload the baseline is captured from.
 * @returns What that writer writes for that baseline.
 */
export const captureWithCurrentCode = (
  writer: Writer,
  surface: Surface,
  baselineFile: string,
  serialized: string,
): Promise<string> | string => {
  const derived = derivedBaselineFor(surface, baselineFile);
  const step = derived === undefined ? undefined : derivedSteps[writer][`${surface}-${derived.variant}`];
  if (derived !== undefined && step === undefined) {
    throw new Error(`derived baseline '${surface}-${derived.variant}' has no step for writer '${writer}'`);
  }
  return step === undefined ? rewriteWithCurrentCode(writer, surface, serialized) : step(serialized);
};

/**
 * The frozen payload a baseline is captured from: the newest fixture for the same surface and variant.
 *
 * Capturing from real stored data rather than building a wallet keeps the capture deterministic and needs no chain, no
 * network and no devnet.
 *
 * @param surface - The persisted surface.
 * @param baselineFile - The baseline filename, e.g. `shielded-deep.json`.
 * @returns The newest frozen fixture matching that surface and variant.
 * @throws When no frozen fixture matches, which means the baseline has nothing to be captured from.
 */
export const sourceForBaseline = (surface: Surface, baselineFile: string): Fixture => {
  // A derived baseline is captured from the frozen fixture its step starts from.
  const wanted = derivedBaselineFor(surface, baselineFile)?.from ?? variantOfBaseline(surface, baselineFile);
  const candidates = fixturesFor(surface)
    .filter((fixture) => parseOrigin(fixture.origin).variant === wanted)
    .sort((a, b) => {
      const [left, right] = [parseOrigin(a.origin).version, parseOrigin(b.origin).version];
      const at = left.findIndex((part, index) => part !== (right[index] ?? 0));
      return at === -1 ? 0 : (left[at] ?? 0) - (right[at] ?? 0);
    });
  const newest = candidates[candidates.length - 1];
  if (newest === undefined) {
    throw new Error(`no frozen fixture for surface '${surface}' variant '${wanted}' to capture a baseline from`);
  }
  return newest;
};
