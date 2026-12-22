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
import type { SyncArea } from '../../../src/umbradb/types.js';
import {
  chainChanged,
  fileChanged,
  IPIR_SP_1,
  type Manifest,
  masksRoute,
  type NameEntry,
  notFound,
  queryRoute,
  requestBytes,
  resolveHeight,
  type RouteRefusal,
  RouteRefused,
  BadRequest,
  servedState,
  type ServedState,
  writeManifest,
} from '../../../src/vendor/umbradb/private-sync/tables/index.js';
import type { StandInAnswer, StandInArea, StandInBlock, StandInChain } from '../index.js';
import { hex } from './bytes.js';
import { type AreaAt, changedHeights, etagOf, layOut, rowOf } from './layout.js';
import { answerOf, blockMasks, rowAsked } from './private-reads.js';

export interface StandInAreaOptions {
  /** At least so many tables of a name, where the records alone would give fewer. */
  readonly tables?: Readonly<Record<string, number>>;
  /** Heights served, the newest included. */
  readonly window?: number;
}

/** A request below `/<area>/`, as the server core hands it over. */
export type AreaRequest = Parameters<StandInArea['answer']>[0];

/** What an area holds as of a height, before its layout, tags and manifest are made. */
export interface AreaContents {
  readonly files: Readonly<Record<string, Uint8Array>>;
  /** Records by the name of their table, with the bytes of one. */
  readonly tables: Readonly<Record<string, { readonly recordBytes: number; readonly records: readonly Uint8Array[] }>>;
  /** Every other field of the manifest's names. */
  readonly fields: Readonly<Record<string, Omit<NameEntry, 'etag'>>>;
  /** Fields of the manifest itself. */
  readonly top?: Pick<Manifest, 'eraFirstHeight' | 'parameters'>;
  /** What the height added to each file of the `generations` message. */
  readonly added: Readonly<Record<string, Uint8Array>>;
}

const DEFAULT_WINDOW = 20;
const FILE_PART_BYTES = 8 * 1_048_576;
const OCTETS = { 'content-type': 'application/octet-stream' };

/**
 * One private-sync area over a stand-in chain. What a test adds belongs to the chain's next block and is served once
 * that block is appended; blocks appended without anything added are heights of their own.
 */
export abstract class StandInPrivateArea implements StandInArea {
  readonly area: SyncArea;
  protected readonly chain: StandInChain;
  /** Changes a record on its way into an answer; the files and the manifest stay as they are. */
  tamper: (at: { readonly name: string; readonly key: number }, record: Uint8Array) => Uint8Array = (_, record) =>
    record;
  /** Sees every answer before it is sent, and may give another. */
  intercept: (
    request: AreaRequest,
    answer: StandInAnswer | undefined,
  ) => StandInAnswer | undefined | Promise<StandInAnswer | undefined> = (_, answer) => answer;

  readonly #tables: Readonly<Record<string, number>>;
  readonly #window: number;
  readonly #served = new Map<number, AreaAt>();
  readonly #messages = new Map<number, unknown>();
  #published = -1;
  #extraTables: Readonly<Record<string, number>> = {};

  protected constructor(area: SyncArea, chain: StandInChain, { tables = {}, window }: StandInAreaOptions) {
    this.area = area;
    this.chain = chain;
    this.#tables = tables;
    this.#window = window ?? DEFAULT_WINDOW;
  }

  /** What the area holds now, with what was added for `block`. */
  protected abstract contents(block: StandInBlock): AreaContents;

  /** The block a change belongs to: the next one. Its time is the chain's own six seconds after the last. */
  protected next(): { readonly height: number; readonly timeMs: number } {
    this.publish();
    const { height, timeMs } = this.chain.last;
    return { height: height + 1, timeMs: timeMs + 6_000 };
  }

  /** The newest height served. */
  get height(): number {
    this.publish();
    return this.#published;
  }

  manifest(height = this.height): Manifest {
    this.publish();
    return this.at(height).manifest;
  }

  /** From the next block on, a name is split into at least so many tables: its layout changes. */
  splitInto(name: string, tables: number): void {
    this.next();
    this.#extraTables = { ...this.#extraTables, [name]: tables };
  }

  /** The server starts again: it serves the newest height alone. */
  restart(): void {
    this.publish();
    for (const height of this.#served.keys()) if (height < this.#published) this.#served.delete(height);
  }

  generations(height: number): unknown {
    this.publish();
    return this.#messages.get(height);
  }

  async answer(request: AreaRequest): Promise<StandInAnswer | undefined> {
    this.publish();
    return this.intercept(request, await this.#answerTo(request));
  }

  protected at(height: number): AreaAt {
    const served = this.#served.get(height);
    if (served === undefined) throw new Error(`the stand-in serves no height ${height}`);
    return served;
  }

  /** Publishes every block of the chain not published yet. */
  protected publish(): void {
    while (this.#published < this.chain.last.height) {
      const block = this.chain.at(this.#published + 1);
      const contents = this.contents(block);
      this.#served.set(block.height, this.#build(block, contents));
      this.#served.delete(block.height - this.#window);
      const entries = Object.fromEntries(Object.entries(contents.added).map(([name, bytes]) => [name, hex(bytes)]));
      this.#messages.set(block.height, { height: block.height, entries });
      this.#published = block.height;
    }
  }

  #build(block: StandInBlock, contents: AreaContents): AreaAt {
    const module = `mod-${this.area}` as const;
    const genesis = this.chain.at(0).hash;
    const before = this.#served.get(block.height - 1);
    const tables = Object.fromEntries(
      Object.entries(contents.tables).map(([name, { recordBytes, records }]) => [
        name,
        layOut(recordBytes, records, this.#extraTables[name] ?? this.#tables[name] ?? 1),
      ]),
    );
    const names = Object.fromEntries(
      Object.entries(contents.fields).map(([name, fields]): [string, NameEntry] => {
        const table = tables[name];
        const file = { module, name, genesis, era: contents.top?.eraFirstHeight ?? 0 };
        const etag = etagOf(file, contents.files[name]);
        if (table === undefined) return [name, { ...fields, etag }];
        const { recordBytes: tableBytes, rows, cols } = table;
        const shape = { ...fields, tableBytes, tables: table.tables, rows, cols, etag };
        const isInPlace = name === 'first-coins' || name === 'generation-paths';
        return [name, isInPlace ? { ...shape, changed: changedHeights(table, block.height, before, name) } : shape];
      }),
    );
    const heights = [...this.#served.keys(), block.height].filter((height) => height > block.height - this.#window);
    const manifest: Manifest = {
      module,
      format: 1,
      genesis,
      height: block.height,
      blockHash: block.hash,
      blockTime: `${new Date(block.timeMs).toISOString().slice(0, 19)}Z`,
      oldestHeight: Math.min(...heights),
      globalTtl: 1_209_600,
      ...contents.top,
      profile: IPIR_SP_1,
      names,
    };
    return { manifest, files: contents.files, tables };
  }

  #state(): ServedState {
    return servedState({
      module: `mod-${this.area}`,
      genesis: this.chain.at(0).hash,
      prefix: `/${this.area}`,
      manifests: [...this.#served.values()].map(({ manifest }) => manifest),
      maxTables: 32,
    });
  }

  async #answerTo(request: AreaRequest): Promise<StandInAnswer | undefined> {
    const [first, kind, name = '', ...rest] = request.path.split('/');
    const state = this.#state();
    try {
      if (first === 'manifest') return this.#manifestAnswer(this.at(this.#published).manifest);
      const height = Number(first);
      if (kind === 'manifest') return this.#manifestAnswer(resolveHeight(state, { height }));
      if (kind === 'file') return this.#file(state, height, name, request.headers);
      const genesis = request.query.get('genesis') ?? '';
      const options = { maxTables: 32 };
      const toError = (refusal: RouteRefusal): Error => new RouteRefused(refusal);
      const served = { current: () => state };
      if (kind === 'query') {
        const counts = request.query.get('counts') ?? undefined;
        const route = queryRoute(served, { answer: (at, body) => this.#answers(at, body) }, toError, options);
        const answer = await route.handle({ height, name, genesis, counts }, request.body);
        return { status: 200, headers: OCTETS, body: await answer.read(0, answer.size) };
      }
      if (kind === 'masks') {
        const [table, block] = rest.map(Number);
        const masks = async (at: { name: string; table: number; block: number; height: number }) =>
          Promise.resolve(blockMasks(this.at(at.height).tables[at.name].digests[at.table][at.block]));
        const answer = await masksRoute(served, { masks }, toError, options).handle({
          height,
          name,
          table,
          block,
          genesis,
        });
        return { status: 200, headers: OCTETS, body: await answer.read(0, answer.size) };
      }
      return undefined;
    } catch (error) {
      if (error instanceof RouteRefused) return refusalAnswer(error.refusal);
      throw error;
    }
  }

  #manifestAnswer(manifest: Manifest): StandInAnswer {
    return { status: 200, headers: { 'content-type': 'application/json' }, body: writeManifest(manifest) };
  }

  #file(state: ServedState, height: number, name: string, headers: AreaRequest['headers']): StandInAnswer {
    const { manifest, files } = this.at(resolveHeight(state, { height }).height);
    const bytes = files[name];
    const entry = manifest.names[name];
    if (bytes === undefined || entry === undefined) throw new RouteRefused(notFound(state, 'name'));
    const isRewritten = name === 'spends' || name === 'generation-paths';
    if (isRewritten && Buffer.compare(bytes, this.at(this.#published).files[name]) !== 0) {
      throw new RouteRefused(fileChanged(state));
    }
    const tag = { ...OCTETS, etag: `"${entry.etag}"` };
    const wanted = headers['if-match'];
    if (wanted !== undefined && wanted !== tag.etag) return { status: 412, headers: tag, body: '' };
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(headers['range'] ?? '') ?? [];
    if (from === undefined) return { status: 200, headers: tag, body: bytes };
    const start = Number(from);
    if (start >= bytes.length) {
      return { status: 416, headers: { ...tag, 'content-range': `bytes */${bytes.length}` }, body: '' };
    }
    const end = Math.min(to === '' ? Infinity : Number(to) + 1, bytes.length, start + FILE_PART_BYTES);
    return {
      status: 206,
      headers: { ...tag, 'content-range': `bytes ${start}-${end - 1}/${bytes.length}` },
      body: bytes.subarray(start, end),
    };
  }

  #answers(
    { name, table, height }: { readonly name: string; readonly table: number; readonly height: number },
    body: Uint8Array,
  ): Promise<Uint8Array> {
    const content = this.at(height).tables[name];
    const size = requestBytes(IPIR_SP_1, content.rows);
    const answers: Uint8Array[] = [];
    for (let at = 0; at < body.length; at += size) {
      const row = rowAsked(body.subarray(at, at + size), content.rows);
      if (row === undefined) return Promise.reject(new BadRequest());
      const cells = rowOf(content, table, row, (key, record) => this.tamper({ name, key }, record));
      answers.push(answerOf(content.rows, cells, content.digests[table]));
    }
    return Promise.resolve(Uint8Array.from(Buffer.concat(answers)));
  }

  /** The refusal of a server that serves another chain, for a test to answer with. */
  chainChanged(): StandInAnswer {
    this.publish();
    return refusalAnswer(chainChanged(this.#state()));
  }
}

/** A refusal in the form the area's routes give it. */
export const refusalAnswer = ({ status, code, message, headers, body }: RouteRefusal): StandInAnswer => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body ?? { error: { code, message } }),
});
