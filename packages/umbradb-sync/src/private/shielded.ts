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
import { coinCommitment, coinNullifier, type ShieldedCoinInfo, type ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import type { ScanPool } from '../platform/platform.js';
import type { Kernel } from '../vendor/universal-client/scan/web/kernel.js';
import { encryptionSecretKeyScalar } from '../vendor/universal-client/scan/web/secret-key.js';
import {
  COMMITMENT_ENTRY_BYTES,
  type Manifest,
  NULLIFIER_ENTRY_BYTES,
} from '../vendor/umbradb/private-sync/tables/index.js';
import { decodeDateMap } from '../vendor/umbradb/private-sync/tables/files/date-map.js';
import { type AddedEntries, type AreaWork, type HeldState, PrivateArea } from './area.js';
import { toHex } from './bytes.js';
import { FailedRecords, PassChecks } from './checks.js';
import { type HeldGroups, noGroups, readGroups } from './groups.js';
import { openKernel } from './kernel.js';
import { type HeldMasks, masksAt } from './masks.js';
import { readRecords } from './private-call.js';
import { isRecordOf, openRecord } from './read-record.js';
import { documented, type PassReads, sideBySide } from './reads.js';
import { loadedArea, savedArea } from './saved.js';
import {
  type Candidate,
  groupOf,
  isInTree,
  nullifierStarts,
  type OwnCoin,
  ownShielded,
  recordsWaited,
  settled,
  type ShieldedOwn,
  withMatches,
} from './shielded-coins.js';
import { findStarts } from './starts.js';
import { carryFullNodes, checkRoot, kernelTreeHash, type TreeRoots } from './tree.js';
import type {
  FoundOutput,
  PrivateClientContext,
  SavedArea,
  ShieldedCoin,
  ShieldedCoinStatus,
  ShieldedPass,
  ShieldedSync,
  WaitsFor,
} from './types.js';

interface ShieldedState extends HeldState {
  readonly files: Readonly<Record<(typeof FILES)[number], Uint8Array>>;
  readonly masks: HeldMasks | undefined;
  readonly groups: HeldGroups;
  readonly candidates: readonly Candidate[];
  readonly coins: readonly OwnCoin[];
}

const FILES = ['commitments', 'nullifiers', 'paths', 'date-map'] as const;

const entriesOf = (manifest: Manifest, name: string): number => manifest.names[name].entries ?? 0;

const treeOf = ({ manifest, files }: Pick<ShieldedState, 'manifest' | 'files'>): TreeRoots => {
  const { root = '', openRoot = '' } = manifest.names['paths'];
  return { size: entriesOf(manifest, 'commitments'), root, openRoot, closedRoots: files.paths };
};

/** The shielded area: a scan for outputs, seven bytes for spends, and the records that settle both. */
class ShieldedWork implements AreaWork<ShieldedState, ShieldedPass> {
  readonly area = 'shielded';
  readonly #keys: ZswapSecretKeys;
  readonly #kernel: Kernel;
  readonly #scalar: Uint8Array;
  readonly #pool: ScanPool;
  readonly #failed: FailedRecords;
  /** Outputs the wallet was told of, by position, until an accepted pass has them. */
  readonly #found: Map<number, FoundOutput>;
  /** The positions the held state knows, as a coin or as a record still to read. */
  #known: ReadonlySet<number>;

  constructor(
    keys: ZswapSecretKeys,
    kernel: Kernel,
    scalar: Uint8Array,
    pool: ScanPool,
    failed: FailedRecords,
    { found, ...held }: ShieldedOwn,
  ) {
    this.#keys = keys;
    this.#kernel = kernel;
    this.#scalar = scalar;
    this.#pool = pool;
    this.#failed = failed;
    this.#found = new Map(found.map((output) => [output.position, output]));
    this.#known = positionsOf(held);
  }

  /** An output whose coin does not give its commitment is not the wallet's, and is left out. */
  addFound(outputs: readonly FoundOutput[]): boolean {
    for (const output of outputs) {
      const { nonce, type, value, commitment, position } = output;
      const isOwn = coinCommitment({ nonce, type, value }, this.#keys.coinPublicKey) === commitment;
      if (isOwn && !this.#known.has(position)) this.#found.set(position, output);
    }
    return this.#found.size > 0;
  }

  covers(manifest: Manifest): boolean {
    const outputs = entriesOf(manifest, 'commitments');
    return [...this.#found.keys()].every((position) => position < outputs);
  }

  async grow(reads: PassReads, held: ShieldedState | undefined, manifest: Manifest): Promise<ShieldedState> {
    const { height } = manifest;
    const files = await this.#files(reads, held, manifest, FILES);
    if (held !== undefined) carryFullNodes(held.files.paths, files.paths);
    checkRoot(kernelTreeHash(this.#kernel), treeOf({ manifest, files }), 'the shielded commitments');

    const [outputs, spends] = held === undefined ? [0, 0] : countsOf(held.manifest);
    const added = files.commitments.subarray(outputs * COMMITMENT_ENTRY_BYTES);
    const hits = await this.#pool.scan(added, this.#scalar, reads.signal);
    const known = new Set(held && positionsOf(held));
    const candidates: Candidate[] = hits.map((index) => ({ position: outputs + index, since: height }));
    for (const { position } of candidates) known.add(position);
    for (const { position, ...found } of this.#found.values()) {
      if (!known.has(position)) candidates.push({ position, since: height, found });
    }
    return {
      manifest,
      files,
      masks: held?.masks,
      groups: held?.groups ?? noGroups,
      candidates: [...(held?.candidates ?? []), ...candidates],
      coins: withMatches(held?.coins ?? [], files.nullifiers, spends, height),
    };
  }

  async read(reads: PassReads, state: ShieldedState): Promise<ShieldedState> {
    const { manifest, files } = state;
    const checks = new PassChecks(this.#failed, manifest.height);
    const ipir = await reads.context.platform.privateReads();
    const masks = await masksAt(reads, state.masks, manifest, ['commitments', 'nullifiers', 'paths']);
    const call = (name: string, keys: readonly number[]): Promise<ReadonlyMap<number, Uint8Array>> =>
      readRecords(reads, ipir, manifest, masks, name, keys);

    const candidates = this.#failed.inOrder(state.candidates, ({ position }) => `commitments/${position}`);
    const outputs = await call(
      'commitments',
      candidates.map(({ position }) => position),
    );
    const opened = this.#opened(state, outputs, checks);
    const held = [...state.coins, ...withMatches(opened, files.nullifiers, 0, manifest.height)];

    // One read at this height already has nothing new to say before the next.
    const matches = held
      .flatMap((coin) => coin.matches)
      .filter(({ cleanAt }) => cleanAt !== manifest.height)
      .sort((a, b) => a.since - b.since);
    const spends = await call(
      'nullifiers',
      this.#failed.inOrder(matches, ({ entry }) => `nullifiers/${entry}`).map(({ entry }) => entry),
    );
    const coins = held.map((coin) => settled(coin, spends, checks, manifest.height));

    const own = coins.filter(({ spent, matches: waiting }) => spent === undefined && waiting.length === 0);
    const groups = await readGroups(
      {
        name: 'paths',
        tree: treeOf(state),
        hash: kernelTreeHash(this.#kernel),
        height: manifest.height,
        checks,
        call: (keys) => call('paths', keys),
      },
      state.groups,
      own.map(({ position }) => groupOf(position)),
    );
    for (const coin of own) if (isInTree(groups, coin) === false) checks.failed(`leaf/${coin.position}`);
    checks.settle();

    const positions = new Set(opened.map(({ position }) => position));
    const waiting = state.candidates.filter(({ position }) => !positions.has(position));
    return { manifest, files, masks, groups, candidates: waiting, coins };
  }

  /** The coins of the candidates whose records were read and pass their check. */
  #opened(
    { candidates, files }: ShieldedState,
    records: ReadonlyMap<number, Uint8Array>,
    checks: PassChecks,
  ): readonly OwnCoin[] {
    const opened: OwnCoin[] = [];
    for (const { position, found } of candidates) {
      const record = records.get(position);
      if (record === undefined) continue;
      const entry = files.commitments.subarray(
        position * COMMITMENT_ENTRY_BYTES,
        (position + 1) * COMMITMENT_ENTRY_BYTES,
      );
      if (found !== undefined && !isRecordOf(record, found.commitment)) {
        checks.failed(`commitments/${position}`);
        continue;
      }
      const coin = found ?? this.#open(entry, record);
      if (coin === undefined) {
        // Anybody can encrypt to the wallet a coin that the commitment beside it is not of: the network does not check it.
        checks.passedOver(`commitments/${position}`);
        continue;
      }
      checks.passed(`commitments/${position}`);
      const { nonce, type, value, commitment } = coin;
      const nullifier = coinNullifier({ nonce, type, value }, this.#keys.coinSecretKey);
      opened.push({ position, commitment, nullifier, nonce, type, value, matches: [] });
    }
    return opened;
  }

  #open(entry: Uint8Array, record: Uint8Array): (ShieldedCoinInfo & { readonly commitment: string }) | undefined {
    const opened = openRecord(this.#kernel, this.#scalar, this.#keys.coinPublicKey, entry, record);
    return opened && { ...opened.coin, commitment: opened.commitment };
  }

  passOf(state: ShieldedState, ms: number): ShieldedPass {
    const { manifest, files, groups, coins } = state;
    const { t0, pointers } = documented('the date map', () => decodeDateMap(files['date-map']));
    const statusOf = (coin: OwnCoin): ShieldedCoinStatus =>
      coin.spent ?? (recordsWaited(coin, groups).length === 0 ? { kind: 'unspent' } : { kind: 'held-back' });
    return {
      area: 'shielded',
      height: manifest.height,
      blockHash: manifest.blockHash,
      blockTimeMs: Date.parse(manifest.blockTime),
      complete: this.#awaited(state).length === 0,
      unreadable: this.#failed.outcome(waitingOf(state)).unreadable,
      ms,
      tree: { ...treeOf(state), groups: groups.records },
      coins: coins
        .map((coin): ShieldedCoin => {
          const { position, commitment, nullifier, nonce, type, value } = coin;
          return { position, commitment, nullifier, nonce, type, value, status: statusOf(coin) };
        })
        .sort((a, b) => a.position - b.position),
      dateMap: {
        t0Ms: t0 * 1000,
        commitments: pointers.map(([outputs]) => outputs),
        nullifiers: pointers.map(([, spends]) => spends),
      },
    };
  }

  async added(reads: PassReads, held: ShieldedState, manifest: Manifest): Promise<AddedEntries> {
    const { commitments, nullifiers } = await this.#files(reads, held, manifest, ['commitments', 'nullifiers']);
    const [outputs, spends] = countsOf(held.manifest);
    return {
      commitments: commitments.subarray(outputs * COMMITMENT_ENTRY_BYTES),
      nullifiers: nullifiers.subarray(spends * NULLIFIER_ENTRY_BYTES),
    };
  }

  async matches(held: ShieldedState, { commitments, nullifiers }: AddedEntries, signal: AbortSignal): Promise<boolean> {
    const hits = await this.#pool.scan(commitments, this.#scalar, signal);
    let isMatched = hits.length > 0;
    findStarts(nullifiers, NULLIFIER_ENTRY_BYTES, nullifierStarts(held.coins), () => {
      isMatched = true;
    });
    return isMatched;
  }

  /** The records the wallet waits for: none that was given up, nor one of an output that was passed over. */
  #awaited(state: ShieldedState): readonly string[] {
    const candidates = state.candidates.filter((candidate) => !this.#isPassedOver(candidate));
    return waitingOf({ ...state, candidates })
      .flat()
      .filter((record) => !this.#failed.isGivenUp(record));
  }

  /** Whether the output's record was read and gave no coin of the wallet's, and nothing but the scan says there is one. */
  #isPassedOver({ position, found }: Candidate): boolean {
    return found === undefined && this.#failed.hasFailed(`commitments/${position}`);
  }

  waitsFor(state: ShieldedState): WaitsFor {
    const records = this.#awaited(state);
    if (records.length === 0) {
      // An output the wallet was told of waits for a height that has it.
      if (this.#found.size > 0) return 'height';
      const isLeft = ({ position }: Candidate): boolean => !this.#failed.isGivenUp(`commitments/${position}`);
      return state.candidates.some(isLeft) ? 'another try' : 'nothing';
    }
    const readHere = new Set(
      state.coins.flatMap(({ matches }) =>
        matches.filter(({ cleanAt }) => cleanAt === state.manifest.height).map(({ entry }) => `nullifiers/${entry}`),
      ),
    );
    return records.every((record) => readHere.has(record)) ? 'height' : 'room';
  }

  accepted(state: ShieldedState): ShieldedState {
    for (const position of positionsOf(state)) this.#found.delete(position);
    const held = { ...state, coins: state.coins.filter(({ spent }) => spent === undefined) };
    this.#known = positionsOf(held);
    this.#failed.keepOnly(new Set(waitingOf(held).flat()));
    return held;
  }

  save({ manifest, files, masks, groups, candidates, coins }: ShieldedState): Promise<SavedArea> {
    const own = { candidates, coins, found: [...this.#found.values()] };
    return savedArea('shielded', { manifest, files, masks, groups: { paths: groups } }, this.#failed, own);
  }

  async close(): Promise<void> {
    await this.#pool.close();
    this.#scalar.fill(0);
  }

  async #files<Name extends (typeof FILES)[number]>(
    reads: PassReads,
    held: ShieldedState | undefined,
    manifest: Manifest,
    names: readonly Name[],
  ): Promise<Record<Name, Uint8Array>> {
    const files = await sideBySide(names, async (name) => {
      const bytes = await reads.file(manifest, name, held?.files[name] ?? new Uint8Array());
      return [name, bytes] as const;
    });
    // Type cast required because: `fromEntries` forgets that every name has an entry.
    return Object.fromEntries(files) as Record<Name, Uint8Array>;
  }
}

const positionsOf = ({ candidates, coins }: Pick<ShieldedState, 'candidates' | 'coins'>): ReadonlySet<number> =>
  new Set([...candidates, ...coins].map(({ position }) => position));

/** For each coin still without a record it needs, the records it waits for. */
const waitingOf = ({ candidates, coins, groups }: ShieldedState): readonly (readonly string[])[] => [
  ...candidates.map(({ position }) => [`commitments/${position}`]),
  ...coins.filter(({ spent }) => spent === undefined).map((coin) => recordsWaited(coin, groups)),
];

const countsOf = (manifest: Manifest): readonly [outputs: number, spends: number] => [
  entriesOf(manifest, 'commitments'),
  entriesOf(manifest, 'nullifiers'),
];

/** The scan key of the wallet, as the kernel takes it. */
const viewingScalarOf = (kernel: Kernel, keys: ZswapSecretKeys): Uint8Array => {
  const serialized = keys.encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize();
  const scalar = encryptionSecretKeyScalar(serialized);
  serialized.fill(0);
  if (toHex(kernel.publicKey(scalar)) !== keys.encryptionPublicKey) {
    throw new Error('the scan key does not give the wallet its encryption public key');
  }
  return scalar;
};

class ShieldedArea extends PrivateArea<ShieldedState, ShieldedPass> implements ShieldedSync {
  readonly addFound: (outputs: readonly FoundOutput[]) => boolean;

  constructor(context: PrivateClientContext, work: ShieldedWork, state: ShieldedState | undefined) {
    super(context, work, state);
    this.addFound = (outputs) => work.addFound(outputs);
  }
}

/** A wallet's shielded private sync, from a saved state when one of this chain is given. */
export const openShielded = async (
  context: PrivateClientContext,
  keys: ZswapSecretKeys,
  saved?: SavedArea,
): Promise<ShieldedSync> => {
  const { platform, genesis, threads } = context;
  const kernel = await openKernel(platform);
  const loaded = saved && (await loadedArea(saved, { area: 'shielded', genesis, fileNames: FILES, own: ownShielded }));
  if (saved !== undefined && loaded === undefined)
    context.onLog?.('the saved shielded state is not used: a first sync');
  const pool = platform.scanPool({
    kernel: await platform.scanKernel(),
    inline: (entries, scalar) => kernel.scan(entries, scalar),
    threads,
  });
  const own = loaded?.own ?? { candidates: [], coins: [], found: [] };
  const work = new ShieldedWork(
    keys,
    kernel,
    viewingScalarOf(kernel, keys),
    pool,
    loaded?.failed ?? new FailedRecords(),
    own,
  );
  const state = loaded && {
    manifest: loaded.manifest,
    files: loaded.files,
    masks: loaded.masks,
    groups: loaded.groups['paths'],
    ...loaded.own,
  };
  return new ShieldedArea(context, work, state);
};
