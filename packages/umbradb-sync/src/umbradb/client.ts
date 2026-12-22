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
import {
  blockMasksBytes,
  callLimits,
  IPIR_SP_1,
  type Manifest,
  ManifestError,
  parseManifest,
} from '../vendor/umbradb/private-sync/tables/index.js';
import type {
  ChainBlock,
  ChainHead,
  ChainParameters,
  LocatedTransaction,
  UnshieldedRow,
  UnshieldedRows,
} from './chain.js';
import { UmbraAnswerError, UmbraUnreachableError } from './errors.js';
import { readFileRange, readFileTail } from './files.js';
import { HttpClient, type HttpOptions } from './http.js';
import {
  parseBlock,
  parseBlocks,
  parseHead,
  parseParameters,
  parseTransactions,
  parseUnshieldedPage,
} from './parse.js';
import type { Timing } from './timing.js';
import type {
  AreaClient,
  BlockRange,
  BlockRangeQuery,
  Disclosure,
  FileTail,
  Meter,
  ReadOptions,
  SyncArea,
  UmbraClient,
} from './types.js';
import { withSignals } from './wait.js';

const MIB = 1_048_576;
/** Above any answer UmbraDB gives: a head, a block's header and transactions, a page of rows, a manifest. */
const SMALL_ANSWER = 32 * MIB;
/** A range ends with the block that passes 16 MiB. */
const RANGE_ANSWER = 64 * MIB;
const PAGE_ROWS = '1000';

/** A route that gives rows a page at a time, and how many times one output can come over its pages. */
interface RowsRoute {
  readonly path: string;
  readonly times: number;
}

const OUTPUTS: RowsRoute = { path: '/unshielded/outputs', times: 1 };
/** An output created and spent above the height comes among the created ones and among the spent ones. */
const CHANGES: RowsRoute = { path: '/unshielded/changes', times: 2 };

export interface UmbraClientOptions extends Omit<HttpOptions, 'server'> {
  /** Hears every manifest read, before its reader does. */
  readonly onManifest?: (area: SyncArea, manifest: Manifest) => void;
}

/** UmbraDB's routes over one HTTP client: every answer checked, every request labelled with what it tells. */
export const createUmbraClient = (options: UmbraClientOptions): UmbraClient => new Client(options);

class Client implements UmbraClient {
  readonly meter: Meter;
  readonly #http: HttpClient;
  readonly #timing: Timing;
  readonly #onManifest: (area: SyncArea, manifest: Manifest) => void;
  #genesis: string | undefined;

  constructor({ onManifest = () => undefined, ...http }: UmbraClientOptions) {
    this.#http = new HttpClient({ ...http, server: 'umbradb' });
    this.#timing = http.timing;
    this.#onManifest = onManifest;
    this.meter = http.meter;
  }

  get baseUrl(): string {
    return this.#http.baseUrl;
  }

  async head(options?: ReadOptions): Promise<ChainHead> {
    return parseHead(await this.#text('/chain/head', {}, 'nothing', options));
  }

  async block(height: number, tells: Disclosure, options?: ReadOptions): Promise<ChainBlock> {
    const block = parseBlock(await this.#text('/chain/block', { height: String(height) }, tells, options), height);
    if (height === 0) this.#genesis = block.hash;
    return block;
  }

  async blocks(query: BlockRangeQuery, options?: ReadOptions): Promise<BlockRange> {
    const asked = {
      from: String(query.from),
      to: String(query.to),
      include: 'zswap,unshielded',
      ...(query.skipEmpty === true ? { skip: 'empty' } : {}),
    };
    const tells = query.tells ?? 'a client follows the chain';
    return parseBlocks(await this.#text('/chain/blocks', asked, tells, options, RANGE_ANSWER), query);
  }

  async transactionsByIdentifier(identifier: string, options?: ReadOptions): Promise<readonly LocatedTransaction[]> {
    const tells = options?.tells ?? 'a transaction the wallet prepared, by identifier';
    return parseTransactions(await this.#text('/chain/transaction', { identifier: `0x${identifier}` }, tells, options));
  }

  async parameters(height: number, tells: Disclosure, options?: ReadOptions): Promise<ChainParameters> {
    return parseParameters(await this.#text('/chain/parameters', { height: String(height) }, tells, options), height);
  }

  unshieldedOutputs(address: string, options?: ReadOptions): Promise<UnshieldedRows> {
    return this.#rows(OUTPUTS, { address }, options);
  }

  unshieldedChanges(address: string, since: number, options?: ReadOptions): Promise<UnshieldedRows> {
    return this.#rows(CHANGES, { address, since: String(since) }, options);
  }

  area(area: SyncArea): AreaClient {
    return new Area(
      area,
      this.#http,
      () => this.#readGenesis(),
      (manifest) => this.#onManifest(area, manifest),
    );
  }

  /** Block 0's hash, which the private routes name: read once, or known from an earlier read of block 0. */
  async #readGenesis(): Promise<string> {
    return this.#genesis ?? (await this.block(0, 'nothing')).hash;
  }

  async #text(
    path: string,
    query: Readonly<Record<string, string>>,
    tells: Disclosure,
    options: ReadOptions | undefined,
    maxBytes = SMALL_ANSWER,
  ): Promise<string> {
    const { body } = await this.#http.send({ path, query, tells, maxBytes, signal: options?.signal });
    return new TextDecoder().decode(body);
  }

  /** Every page of a read of rows, within `pagedReadMs`. */
  async #rows(
    route: RowsRoute,
    query: Readonly<Record<string, string>>,
    options?: ReadOptions,
  ): Promise<UnshieldedRows> {
    const { pagedReadMs } = this.#timing;
    const late = new AbortController();
    const timer = setTimeout(
      () => late.abort(new UmbraUnreachableError(`UmbraDB did not give all of ${route.path} within ${pagedReadMs} ms`)),
      pagedReadMs,
    );
    try {
      return await withSignals([options?.signal, late.signal], (signal) =>
        this.#pages(route, query, { ...options, signal }),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** The pages at the first one's height, each output once. Pages that would go round without an end are refused. */
  async #pages(
    { path, times }: RowsRoute,
    query: Readonly<Record<string, string>>,
    options: ReadOptions,
  ): Promise<UnshieldedRows> {
    const rows = new Map<string, UnshieldedRow>();
    const cursors = new Set<string>();
    let came = 0;
    let first: { readonly height: number; readonly hash: string } | undefined;
    let cursor: string | null = null;
    do {
      const asked = { ...query, limit: PAGE_ROWS, ...(cursor === null ? {} : { cursor }) };
      const tells = options.tells ?? 'the unshielded address';
      const page = parseUnshieldedPage(await this.#text(path, asked, tells, options), path);
      first ??= page;
      if (page.height !== first.height || page.hash !== first.hash) {
        throw new UmbraAnswerError(`the pages of ${path} are of two heights`);
      }
      for (const row of page.outputs) rows.set(`${row.intentHash}#${row.outputNo}`, row);
      came += page.outputs.length;
      cursor = page.nextCursor;
      if (came > times * rows.size || (cursor !== null && (page.outputs.length === 0 || cursors.has(cursor)))) {
        throw new UmbraAnswerError(`the pages of ${path} do not go on`);
      }
      if (cursor !== null) cursors.add(cursor);
    } while (cursor !== null);
    return { height: first.height, hash: first.hash, rows: [...rows.values()] };
  }
}

class Area implements AreaClient {
  readonly area: SyncArea;
  readonly #http: HttpClient;
  readonly #genesis: () => Promise<string>;
  readonly #onManifest: (manifest: Manifest) => void;

  constructor(
    area: SyncArea,
    http: HttpClient,
    genesis: () => Promise<string>,
    onManifest: (manifest: Manifest) => void,
  ) {
    this.area = area;
    this.#http = http;
    this.#genesis = genesis;
    this.#onManifest = onManifest;
  }

  latestManifest(options?: ReadOptions): Promise<Manifest> {
    return this.#manifest(`/${this.area}/manifest`, options);
  }

  async manifestAt(height: number, options?: ReadOptions): Promise<Manifest> {
    const manifest = await this.#manifest(`/${this.area}/${height}/manifest`, options);
    if (manifest.height !== height) {
      throw new UmbraAnswerError(`the ${this.area} manifest answered is of another height than the one asked`);
    }
    return manifest;
  }

  fileTail(name: string, height: number, from: number, options?: ReadOptions): Promise<FileTail> {
    return readFileTail(
      this.#http,
      { path: `/${this.area}/${height}/file/${name}`, signal: options?.signal },
      height,
      from,
    );
  }

  fileRange(
    name: string,
    height: number,
    start: number,
    end: number,
    etag: string,
    options?: ReadOptions,
  ): Promise<Uint8Array> {
    const file = { path: `/${this.area}/${height}/file/${name}`, signal: options?.signal };
    return readFileRange(this.#http, file, start, end, etag);
  }

  async masks(name: string, height: number, table: number, block: number, options?: ReadOptions): Promise<Uint8Array> {
    const path = `/${this.area}/${height}/masks/${name}/${table}/${block}`;
    const size = blockMasksBytes(IPIR_SP_1);
    const { body } = await this.#http.send({
      path,
      query: { genesis: await this.#genesis() },
      tells: 'a private pass was made, and its height',
      maxBytes: size,
      signal: options?.signal,
    });
    if (body.length !== size) throw new UmbraAnswerError(`a mask block of ${name} is not ${size} bytes`);
    return body;
  }

  async query(
    name: string,
    height: number,
    body: Uint8Array,
    counts?: string,
    options?: ReadOptions,
  ): Promise<Uint8Array> {
    const answer = await this.#http.send({
      path: `/${this.area}/${height}/query/${name}`,
      query: { genesis: await this.#genesis(), ...(counts === undefined ? {} : { counts }) },
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(body),
      tells: 'a private pass was made, and its height',
      maxBytes: callLimits(IPIR_SP_1).maxAnswerBytes,
      signal: options?.signal,
    });
    return answer.body;
  }

  async #manifest(path: string, options: ReadOptions | undefined): Promise<Manifest> {
    const { body } = await this.#http.send({
      path,
      tells: 'nothing',
      maxBytes: SMALL_ANSWER,
      signal: options?.signal,
    });
    const manifest = parsedManifest(this.area, new TextDecoder().decode(body));
    this.#onManifest(manifest);
    return manifest;
  }
}

const parsedManifest = (area: SyncArea, json: string): Manifest => {
  try {
    return parseManifest(`mod-${area}`, json);
  } catch (error) {
    if (error instanceof ManifestError) throw new UmbraAnswerError(`the ${area} manifest has not its documented form`);
    throw error;
  }
};
