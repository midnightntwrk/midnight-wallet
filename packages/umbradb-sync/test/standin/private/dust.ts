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
import * as ledger from '@midnightntwrk/ledger-v9';
import {
  type DustGenerationInfo,
  dustCommitment,
  dustFirstNonce,
  dustNullifier,
  DustParameters,
  type DustSecretKey,
  LedgerParameters,
  type QualifiedDustOutput,
  successorDustUtxo,
} from '@midnightntwrk/ledger-v9';
import { generationValue } from '../../../src/vendor/umbradb/ledger/merkle-hash.js';
import { GroupedTree } from '../../../src/vendor/umbradb/private-sync/merkle/index.js';
import {
  dustKeyBytes,
  encodeSpendChunk,
  firstCoinChange,
  firstCoinMapEntry,
  firstCoinRecord,
  SPEND_CHUNK_ENTRIES,
  type SpendFileEntry,
  spendPrefixOfElement,
  withSpentTime,
} from '../../../src/vendor/umbradb/private-sync/tables/index.js';
import { DateMapWriter } from '../../../src/vendor/umbradb/private-sync/tables/files/date-map.js';
import type { StandInBlock, StandInChain } from '../index.js';
import { type AreaContents, type StandInAreaOptions, StandInPrivateArea } from './area.js';
import { hex, joined, le, noise, ofLe, treeHash, unhex } from './bytes.js';

/** The three Dust parameters, as the ledger holds them. */
export type DustValues = Pick<DustParameters, 'nightDustRatio' | 'generationDecayRate' | 'dustGracePeriodSeconds'>;

/** A wallet's Dust on the stand-in chain: the coin a NIGHT output's Dust stands at. */
export interface StandInDustCoin {
  readonly generationIndex: number;
  readonly coin: QualifiedDustOutput;
}

interface Era {
  readonly firstHeight: number;
  readonly nights: DustGenerationInfo[];
  readonly map: Uint8Array[];
  readonly records: Uint8Array[];
  readonly changes: Uint8Array[];
  readonly spends: { readonly height: number; readonly entry: SpendFileEntry }[];
  readonly commitments: GroupedTree;
  readonly generations: GroupedTree;
  readonly days: DateMapWriter;
  dateMap: Uint8Array;
  /** Entries of the map, the change log and the spend file before the newest block. */
  before: readonly [number, number, number];
}

const newEra = (firstHeight: number): Era => ({
  firstHeight,
  nights: [],
  map: [],
  records: [],
  changes: [],
  spends: [],
  commitments: new GroupedTree(treeHash),
  generations: new GroupedTree(treeHash, { inPlace: true }),
  days: new DateMapWriter(),
  dateMap: new Uint8Array(),
  before: [0, 0, 0],
});

const seconds = (timeMs: number): number => Math.floor(timeMs / 1000);

/** The spend file: a chunk for each 4,096 entries. */
const spendFile = (spends: Era['spends'], first = 0): Uint8Array => {
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < spends.length; at += SPEND_CHUNK_ENTRIES) {
    const chunk = spends.slice(at, at + SPEND_CHUNK_ENTRIES);
    chunks.push(
      encodeSpendChunk(
        first + at,
        chunk[0].height,
        chunk.map(({ entry }) => entry),
      ),
    );
  }
  return joined(chunks);
};

/**
 * `mod-dust` over a stand-in chain. A block that registers NIGHT or spends Dust keeps the chain's own time, six seconds
 * after the block before it: the ledger's values depend on it.
 *
 * ```ts
 * const dust = new StandInDust(chain);
 * const first = dust.register(key, { value: 1_000_000n });
 * standIn.append();
 * const second = dust.spend(key, first, { fee: 1_000n });
 * standIn.append();
 * dust.end(second); // the NIGHT output behind it is spent
 * standIn.append();
 * ```
 */
export class StandInDust extends StandInPrivateArea {
  #era: Era = newEra(0);
  /** The parameters by the first block they govern. */
  readonly #parameters: { readonly from: number; readonly values: DustValues }[];

  constructor(chain: StandInChain, options: StandInAreaOptions = {}) {
    super('dust', chain, options);
    const { nightDustRatio, generationDecayRate, dustGracePeriodSeconds } = LedgerParameters.initialParameters().dust;
    this.#parameters = [{ from: 0, values: { nightDustRatio, generationDecayRate, dustGracePeriodSeconds } }];
  }

  /** NIGHT registered to the key's owner: its first Dust coin, worth nothing at its block's time. */
  register(key: DustSecretKey, { value }: { readonly value: bigint }): StandInDustCoin {
    return this.#register(key.publicKey, value);
  }

  /** Registrations that are nobody's of the test; `like` gives their owners the same first four bytes as this key's. */
  strangers(count: number, like?: DustSecretKey): void {
    for (let i = 0; i < count; i += 1) {
      const owner = noise();
      if (like !== undefined) owner.set(dustKeyBytes(like.publicKey).subarray(0, 4));
      this.#register(ofLe(owner), 1_000_000n);
    }
  }

  /** The coin's spend and the coin it makes; with `listed: false` the spend file leaves the spend out. */
  spend(
    key: DustSecretKey,
    { generationIndex, coin }: StandInDustCoin,
    options: { readonly fee?: bigint; readonly declaredAtMs?: number; readonly listed?: boolean } = {},
  ): StandInDustCoin {
    const { height, timeMs } = this.next();
    const { fee = 1_000n, declaredAtMs = timeMs, listed = true } = options;
    const declared = seconds(declaredAtMs);
    const { nightDustRatio, generationDecayRate, dustGracePeriodSeconds } = this.#governing(height);
    const successor = successorDustUtxo(
      coin,
      new Date(declared * 1000),
      fee,
      BigInt(this.#era.commitments.size),
      this.#era.nights[generationIndex],
      key,
      new DustParameters(nightDustRatio, generationDecayRate, dustGracePeriodSeconds),
    );
    const position = this.#era.commitments.append(le(dustCommitment(successor)));
    const entry = { prefix: spendPrefixOfElement(dustNullifier(coin, key)), declaredTime: declared, fee, position };
    if (listed) this.#era.spends.push({ height, entry });
    return { generationIndex, coin: successor };
  }

  /** Spends that are nobody's of the test; `like` gives them the first four bytes of this coin's nullifier. */
  strangerSpends(
    count: number,
    like?: { readonly key: DustSecretKey; readonly coin: StandInDustCoin },
    { fee = 7n, declaredAtMs }: { readonly fee?: bigint; readonly declaredAtMs?: number } = {},
  ): void {
    const { height, timeMs } = this.next();
    for (let i = 0; i < count; i += 1) {
      const prefix = like === undefined ? noise(4) : spendPrefixOfElement(dustNullifier(like.coin.coin, like.key));
      const position = this.#era.commitments.append(noise());
      this.#era.spends.push({
        height,
        entry: { prefix, declaredTime: seconds(declaredAtMs ?? timeMs), fee, position },
      });
    }
  }

  /**
   * The NIGHT output behind the coin is spent: its Dust starts to decay. With `loggedAtMs` the file and the record give
   * another time than the tree holds.
   */
  end({ generationIndex }: StandInDustCoin, { loggedAtMs }: { readonly loggedAtMs?: number } = {}): void {
    const { timeMs } = this.next();
    const spentAt = BigInt(seconds(timeMs));
    const loggedAt = BigInt(seconds(loggedAtMs ?? timeMs));
    const night = { ...this.#era.nights[generationIndex], dtime: new Date(Number(spentAt) * 1000) };
    this.#era.nights[generationIndex] = night;
    this.#era.generations.set(generationIndex, leafOf(night));
    this.#era.records[generationIndex] = withSpentTime(this.#era.records[generationIndex], loggedAt);
    this.#era.changes.push(firstCoinChange(generationIndex, loggedAt));
  }

  /** Stored at the next block, so they govern the block after it. */
  changeParameters(values: Partial<DustValues>): void {
    const { height } = this.next();
    this.#parameters.push({ from: height + 1, values: { ...this.#governing(height + 1), ...values } });
  }

  /** Ledger parameters as `/chain/parameters` answers them, with this area's Dust values: for a server's `edit` fault. */
  readonly editParameters = (text: string): string => {
    // Type cast required because: the text is the stand-in server's own answer.
    const answer = JSON.parse(text) as { readonly height: string };
    const { nightDustRatio, generationDecayRate, dustGracePeriodSeconds } = this.#governing(Number(answer.height) + 1);
    const dust = {
      nightDustRatio: String(nightDustRatio),
      generationDecayRate: String(generationDecayRate),
      dustGracePeriodSeconds: String(dustGracePeriodSeconds),
    };
    return JSON.stringify({ ...answer, dust });
  };

  /** A new ledger era starts with the next block: everything held is gone. */
  startEra(): void {
    this.#era = newEra(this.next().height);
  }

  #governing(height: number): DustValues {
    // The first entry governs from height 0, so one is always found.
    return this.#parameters.findLast(({ from }) => from <= height)!.values;
  }

  #register(owner: bigint, value: bigint): StandInDustCoin {
    const { timeMs } = this.next();
    const createdAt = seconds(timeMs);
    const backingNight = hex(noise());
    const night = { value, owner, nonce: backingNight, dtime: undefined };
    const generationIndex = this.#era.nights.push(night) - 1;
    const coin: QualifiedDustOutput = {
      initialValue: 0n,
      owner,
      nonce: dustFirstNonce(backingNight, owner),
      seq: 0,
      ctime: new Date(createdAt * 1000),
      backingNight,
      mtIndex: BigInt(this.#era.commitments.size),
    };
    const position = this.#era.commitments.append(le(dustCommitment(coin)));
    this.#era.generations.append(leafOf(night));
    this.#era.map.push(firstCoinMapEntry(dustKeyBytes(owner)));
    this.#era.records.push(
      firstCoinRecord({
        initialNonce: unhex(backingNight),
        initialValue: 0n,
        creationTime: BigInt(createdAt),
        position: BigInt(position),
        nightValue: value,
        spentTime: null,
      }),
    );
    return { generationIndex, coin };
  }

  protected contents(block: StandInBlock): AreaContents {
    const era = this.#era;
    const [mapped, changed, spent] = era.before;
    const day = era.days.block(seconds(block.timeMs), [spent, mapped]);
    day.commit();
    era.dateMap = Uint8Array.from(joined([era.dateMap, day.bytes]));
    era.before = [era.map.length, era.changes.length, era.spends.length];
    era.commitments.commit();
    era.generations.commit();
    const records = (tree: GroupedTree): Uint8Array[] => Array.from({ length: tree.groups }, (_, g) => tree.record(g));
    const roots = (tree: GroupedTree) => ({
      fileBytes: 32,
      root: hex(tree.root()),
      openRoot: hex(tree.openRoot()),
    });
    // What a manifest names is as stored at its height: the parameters that govern the next block.
    const stored = this.#governing(block.height + 1);
    return {
      files: {
        spends: spendFile(era.spends),
        paths: era.commitments.closedRoots(),
        'first-coins': joined(era.map),
        'first-coins-changes': joined(era.changes),
        'generation-paths': era.generations.closedRoots(),
        'date-map': era.dateMap,
      },
      tables: {
        paths: { recordBytes: 8192, records: records(era.commitments) },
        'first-coins': { recordBytes: 64, records: [...era.records] },
        'generation-paths': { recordBytes: 8192, records: records(era.generations) },
      },
      fields: {
        spends: { chunkEntries: SPEND_CHUNK_ENTRIES, entries: era.spends.length },
        paths: { ...roots(era.commitments), leaves: era.commitments.size },
        'first-coins': { fileBytes: 4, entries: era.map.length },
        'first-coins-changes': { fileBytes: 8, entries: era.changes.length },
        'generation-paths': roots(era.generations),
        'date-map': { entries: era.days.days },
      },
      top: {
        eraFirstHeight: era.firstHeight,
        parameters: {
          nightDustRatio: String(stored.nightDustRatio),
          generationDecayRate: String(stored.generationDecayRate),
          dustGracePeriodSeconds: String(stored.dustGracePeriodSeconds),
        },
      },
      added: {
        spends: spendFile(era.spends.slice(spent), spent),
        'first-coins': joined(era.map.slice(mapped)),
        'first-coins-changes': joined(era.changes.slice(changed)),
      },
    };
  }
}

const leafOf = ({ value, owner, nonce, dtime }: DustGenerationInfo): Uint8Array =>
  generationValue(ledger, {
    value,
    owner,
    nonce: unhex(nonce),
    dtime: dtime === undefined ? undefined : BigInt(dtime.getTime() / 1000),
  });
