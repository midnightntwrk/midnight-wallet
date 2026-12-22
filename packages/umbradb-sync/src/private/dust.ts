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
import type { DustSecretKey } from '@midnightntwrk/ledger-v9';
import type { TreeHash } from '../vendor/umbradb/private-sync/merkle/index.js';
import {
  dustKeyBytes,
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  FIRST_COIN_RECORD_BYTES,
  firstCoinChanges,
  firstCoinMatches,
  type Manifest,
} from '../vendor/umbradb/private-sync/tables/index.js';
import { type AddedEntries, type AreaWork, type HeldState, PrivateArea } from './area.js';
import { FailedRecords, PassChecks } from './checks.js';
import {
  advance,
  branchesOf,
  type DustCandidate,
  type DustGroups,
  groupOf,
  groupsWaited,
  isProven,
  type OwnChain,
  ownDust,
  type Reached,
  recordsWaited,
  spendStart,
  walk,
} from './dust-chains.js';
import { firstCoinOf } from './dust-coins.js';
import { type ParameterRange, parametersTo, parametersWithin } from './dust-parameters.js';
import { groupRecord, noGroups, readGroups } from './groups.js';
import { openTreeHash } from './kernel.js';
import { type HeldMasks, masksAt } from './masks.js';
import { readRecords } from './private-call.js';
import { documented, type PassReads, sideBySide } from './reads.js';
import { loadedArea, savedArea } from './saved.js';
import { closedChunks, SpendChunks } from './spend-chunks.js';
import { carryFullNodes, checkRoot, type TreeRoots } from './tree.js';
import type { DustPass, DustSync, PrivateClientContext, SavedArea, WaitsFor } from './types.js';

const FILES = ['spends', 'paths', 'first-coins', 'first-coins-changes', 'generation-paths'] as const;

interface DustState extends HeldState {
  readonly files: Readonly<Record<(typeof FILES)[number], Uint8Array>>;
  readonly masks: HeldMasks | undefined;
  readonly groups: DustGroups;
  readonly candidates: readonly DustCandidate[];
  readonly chains: readonly OwnChain[];
  /** The Dust parameters of every block of the spend file, for the chunks still to come and those a walk returns to. */
  readonly parameters: readonly ParameterRange[];
}

const entriesOf = (manifest: Manifest | undefined, name: string): number => manifest?.names[name].entries ?? 0;

const treesOf = ({ manifest, files }: Pick<DustState, 'manifest' | 'files'>): Record<keyof DustGroups, TreeRoots> => {
  const tree = (name: keyof DustGroups, size: number): TreeRoots => {
    const { root = '', openRoot = '' } = manifest.names[name];
    return { size, root, openRoot, closedRoots: files[name] };
  };
  return {
    paths: tree('paths', manifest.names['paths'].leaves ?? 0),
    'generation-paths': tree('generation-paths', entriesOf(manifest, 'first-coins')),
  };
};

/** The Dust area: a map for first coins, a spend file for every coin after, and two trees that prove both. */
class DustWork implements AreaWork<DustState, DustPass> {
  readonly area = 'dust';
  readonly #key: DustSecretKey;
  readonly #owner: bigint;
  readonly #hash: TreeHash;
  readonly #failed: FailedRecords;

  constructor(key: DustSecretKey, hash: TreeHash, failed: FailedRecords) {
    this.#key = key;
    this.#owner = key.publicKey;
    this.#hash = hash;
    this.#failed = failed;
  }

  covers(): boolean {
    return true;
  }

  async grow(reads: PassReads, held: DustState | undefined, manifest: Manifest): Promise<DustState> {
    const files = await this.#files(reads, held, manifest, FILES);
    if (held !== undefined) carryFullNodes(held.files.paths, files.paths);
    const trees = treesOf({ manifest, files });
    checkRoot(this.#hash, trees.paths, 'the Dust commitments');
    checkRoot(this.#hash, trees['generation-paths'], 'the Dust generation tree');

    const spends = new SpendChunks(files.spends);
    // The newest block is governed by what the block before it stored.
    const heights = [...spends.chunks.map(({ firstHeight }) => firstHeight), manifest.height];
    const parameters = await parametersTo(reads, held?.parameters ?? [], heights);

    const firsts = entriesOf(held?.manifest, 'first-coins');
    const candidates = this.#firstCoins(files['first-coins'].subarray(firsts * FIRST_COIN_MAP_ENTRY_BYTES)).map(
      (index): DustCandidate => ({ generationIndex: firsts + index, since: manifest.height }),
    );
    const added = {
      ended: files['first-coins-changes'].subarray(
        entriesOf(held?.manifest, 'first-coins-changes') * FIRST_COIN_CHANGE_BYTES,
      ),
      spends,
      from: entriesOf(held?.manifest, 'spends'),
    };
    const known = (held?.candidates ?? []).map((candidate) =>
      candidate.chain === undefined ? candidate : { ...candidate, chain: grown([candidate.chain], added)[0] },
    );
    return {
      manifest,
      files,
      masks: held?.masks,
      groups: held?.groups ?? { paths: noGroups, 'generation-paths': noGroups },
      candidates: [...known, ...candidates],
      chains: grown(held?.chains ?? [], added),
      parameters,
    };
  }

  async read(reads: PassReads, state: DustState): Promise<DustState> {
    const { manifest, files, parameters } = state;
    const { height } = manifest;
    const trees = treesOf(state);
    const checks = new PassChecks(this.#failed, height);
    const ipir = await reads.context.platform.privateReads();
    const masks = await masksAt(reads, state.masks, manifest, ['first-coins', 'paths', 'generation-paths']);
    const call = (name: string, keys: readonly number[]): Promise<ReadonlyMap<number, Uint8Array>> =>
      readRecords(reads, ipir, manifest, masks, name, keys);

    const spends = new SpendChunks(files.spends);
    const asked = this.#failed.inOrder(
      state.candidates.filter(({ chain }) => chain === undefined),
      ({ generationIndex }) => `first-coins/${generationIndex}`,
    );
    const records = await call(
      'first-coins',
      asked.map(({ generationIndex }) => generationIndex),
    );
    const candidates = state.candidates.map((candidate) => this.#opened(candidate, records, spends, trees, checks));

    const within = (first: number, last: number): ReturnType<typeof parametersWithin> =>
      parametersWithin(parameters, first, last);
    const context = { key: this.#key, spends, leaves: trees.paths.size, height, parameters: within };
    const own = [...state.chains, ...candidates.flatMap(({ chain }) => chain ?? [])];
    const walks = new Map<OwnChain, Reached>(own.map((chain) => [chain, walk(chain, context)]));
    const coins = [...walks.values()].flatMap((reached) => [...reached.keys()]);
    const read = (name: keyof DustGroups, wanted: readonly number[]): ReturnType<typeof readGroups> =>
      readGroups(
        { name, tree: trees[name], hash: this.#hash, height, checks, call: (keys) => call(name, keys) },
        state.groups[name],
        wanted.map(groupOf),
      );
    const paths = await read(
      'paths',
      coins.map(({ position }) => position),
    );
    const generationPaths = await read(
      'generation-paths',
      own.map(({ generationIndex }) => generationIndex),
    );
    const groups = { paths, 'generation-paths': generationPaths };

    const moved = (chain: OwnChain): OwnChain => advance(chain, walks.get(chain) ?? new Map(), paths, this.#owner);
    const chains = state.chains.map(moved);
    const waiting: DustCandidate[] = [];
    for (const { chain, ...candidate } of candidates) {
      const proven = chain && isProven(chain, groups, this.#owner);
      const record = `first-coins/${candidate.generationIndex}`;
      if (proven === true && chain !== undefined) {
        checks.passed(record);
        chains.push(moved(chain));
      } else {
        if (proven === false) checks.failed(record);
        // A record the trees refuse is read again.
        waiting.push(proven === false ? candidate : { ...candidate, chain });
      }
    }
    for (const chain of chains) {
      const [first] = recordsWaited(chain, groups, this.#owner);
      if (first?.startsWith('leaf/')) checks.failed(first);
    }
    checks.settle();
    return { manifest, files, masks, groups, candidates: waiting, chains, parameters };
  }

  /** The candidate with the chain its record gives, when the call had room for it. */
  #opened(
    candidate: DustCandidate,
    records: ReadonlyMap<number, Uint8Array>,
    spends: SpendChunks,
    trees: Record<keyof DustGroups, TreeRoots>,
    checks: PassChecks,
  ): DustCandidate {
    const { generationIndex } = candidate;
    const record = records.get(generationIndex)?.subarray(0, FIRST_COIN_RECORD_BYTES);
    if (record === undefined) return candidate;
    const { first, generation } = firstCoinOf(record, this.#key);
    if (first.position >= trees.paths.size) {
      checks.failed(`first-coins/${generationIndex}`);
      return candidate;
    }
    const branches = branchesOf(spends, first, 0);
    return {
      ...candidate,
      chain: { generationIndex, generation, first, current: first, spends: [], branches, unread: [] },
    };
  }

  /** The entries of a run of the first-coins map that begin as the wallet's key does. */
  #firstCoins(map: Uint8Array): readonly number[] {
    return firstCoinMatches(map, [dustKeyBytes(this.#owner)]).map(({ index }) => index);
  }

  passOf(state: DustState, ms: number): DustPass {
    const { manifest, groups, chains } = state;
    const { eraFirstHeight = 0, parameters } = manifest;
    const trees = treesOf(state);
    return {
      area: 'dust',
      height: manifest.height,
      blockHash: manifest.blockHash,
      blockTimeMs: Date.parse(manifest.blockTime),
      ...this.#failed.outcome(this.#waiting(state)),
      ms,
      eraFirstHeight,
      parameters: {
        nightDustRatio: BigInt(parameters?.nightDustRatio ?? 0),
        generationDecayRate: BigInt(parameters?.generationDecayRate ?? 0),
        dustGracePeriodSeconds: BigInt(parameters?.dustGracePeriodSeconds ?? 0),
      },
      commitmentTree: { ...trees.paths, groups: groups.paths.records },
      generationTree: { ...trees['generation-paths'], groups: groups['generation-paths'].records },
      chains: chains
        .map((chain) => {
          const { generationIndex, generation, first, current, spends } = chain;
          return {
            generationIndex,
            generation,
            first,
            current,
            settled: this.#waited(chain, groups).length === 0,
            spends,
          };
        })
        .sort((a, b) => a.generationIndex - b.generationIndex),
    };
  }

  async added(reads: PassReads, held: DustState, manifest: Manifest): Promise<AddedEntries> {
    const files = await this.#files(reads, held, manifest, ['spends', 'first-coins', 'first-coins-changes']);
    const from = (name: 'first-coins' | 'first-coins-changes', bytes: number): Uint8Array =>
      files[name].subarray(entriesOf(held.manifest, name) * bytes);
    return {
      // Whole: `matches` leaves out the entries that were held.
      spends: files.spends,
      'first-coins': from('first-coins', FIRST_COIN_MAP_ENTRY_BYTES),
      'first-coins-changes': from('first-coins-changes', FIRST_COIN_CHANGE_BYTES),
    };
  }

  matches(held: DustState, added: AddedEntries): Promise<boolean> {
    const chains = [...held.chains, ...held.candidates.flatMap(({ chain }) => chain ?? [])];
    const own = new Set(chains.map(({ generationIndex }) => generationIndex));
    const ended = documented('the change log', () => firstCoinChanges(added['first-coins-changes']));
    let isMatched = this.#firstCoins(added['first-coins']).length > 0 || ended.some(({ index }) => own.has(index));
    new SpendChunks(added['spends']).find(
      chains.map(({ current }) => spendStart(undefined, current)),
      entriesOf(held.manifest, 'spends'),
      () => {
        isMatched = true;
      },
    );
    return Promise.resolve(isMatched);
  }

  #waited(chain: OwnChain, groups: DustGroups): readonly string[] {
    return recordsWaited(chain, groups, this.#owner);
  }

  /** For each chain still without a record it needs, the records it waits for. */
  #waiting({ candidates, chains, groups }: DustState): readonly (readonly string[])[] {
    const first = ({ generationIndex, chain }: DustCandidate): readonly string[] =>
      chain === undefined ? [`first-coins/${generationIndex}`] : groupsWaited(chain, groups);
    return [...candidates.map(first), ...chains.map((chain) => this.#waited(chain, groups))];
  }

  waitsFor(state: DustState): WaitsFor {
    return this.#failed.outcome(this.#waiting(state)).complete ? 'nothing' : 'room';
  }

  accepted(state: DustState): DustState {
    const queued = Object.entries({ ...state.groups }).flatMap(([name, { waiting }]) =>
      [...waiting.keys()].map((group) => groupRecord(name, group)),
    );
    this.#failed.keepOnly(new Set([...this.#waiting(state).flat(), ...queued]));
    return { ...state, chains: state.chains.map((chain) => ({ ...chain, spends: [] })) };
  }

  save({ manifest, files, masks, groups, candidates, chains, parameters }: DustState): Promise<SavedArea> {
    const own = { candidates, chains, parameters };
    return savedArea('dust', { manifest, files, masks, groups: { ...groups } }, this.#failed, own);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  async #files<Name extends (typeof FILES)[number]>(
    reads: PassReads,
    held: DustState | undefined,
    manifest: Manifest,
    names: readonly Name[],
  ): Promise<Record<Name, Uint8Array>> {
    /** The part of a held file that stays as it is: its later bytes are read again. */
    const kept = (name: Name): Uint8Array => {
      if (held === undefined || name === 'generation-paths') return new Uint8Array();
      const bytes = held.files[name];
      return name === 'spends' ? closedChunks(bytes) : bytes;
    };
    const files = await sideBySide(
      names,
      async (name) => [name, await reads.file(manifest, name, kept(name))] as const,
    );
    // Type cast required because: `fromEntries` forgets that every name has an entry.
    return Object.fromEntries(files) as Record<Name, Uint8Array>;
  }
}

/** The chains with the ends of their NIGHT outputs and the possible spends of their current coins in the added entries. */
const grown = (
  chains: readonly OwnChain[],
  { ended, spends, from }: { readonly ended: Uint8Array; readonly spends: SpendChunks; readonly from: number },
): readonly OwnChain[] => {
  const ends = new Map(
    documented('the change log', () => firstCoinChanges(ended)).map(({ index, spentTime }) => [index, spentTime]),
  );
  const branches = new Map<OwnChain, number[]>(chains.map((chain) => [chain, [...chain.branches]]));
  spends.find(
    chains.map((chain) => spendStart(chain, chain.current)),
    from,
    (chain, entry) => branches.get(chain)?.push(entry),
  );
  return chains.map((chain) => {
    const end = ends.get(chain.generationIndex);
    const generation = end === undefined ? chain.generation : { ...chain.generation, endedAtMs: Number(end) * 1000 };
    return { ...chain, generation, branches: branches.get(chain) ?? [] };
  });
};

/** A wallet's private sync of Dust, from a saved state when one of this chain is given. */
export const openDust = async (
  context: PrivateClientContext,
  key: DustSecretKey,
  saved?: SavedArea,
): Promise<DustSync> => {
  const { platform, genesis } = context;
  const loaded = saved && (await loadedArea(saved, { area: 'dust', genesis, fileNames: FILES, own: ownDust }));
  if (saved !== undefined && loaded === undefined) context.onLog?.('the saved Dust state is not used: a first sync');
  const work = new DustWork(key, await openTreeHash(platform), loaded?.failed ?? new FailedRecords());
  const state = loaded && {
    manifest: loaded.manifest,
    files: loaded.files,
    masks: loaded.masks,
    groups: { paths: loaded.groups['paths'], 'generation-paths': loaded.groups['generation-paths'] },
    ...loaded.own,
  };
  return new PrivateArea(context, work, state);
};
