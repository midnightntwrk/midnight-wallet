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
import { UmbraAnswerError, UmbraRefusalError, UmbraUnreachableError } from '../umbradb/errors.js';
import type { Timing } from '../umbradb/timing.js';
import type { AreaClient, SyncArea } from '../umbradb/types.js';
import { wait } from '../umbradb/wait.js';
import { cryptoRandom, describeName, fileLength, type Manifest } from '../vendor/umbradb/private-sync/tables/index.js';
import { fromHex, joined, sha256, toHex } from './bytes.js';
import { ChainChangedError } from './errors.js';
import type { PrivateClientContext } from './types.js';

/** The files a wallet holds of each area, and so what every manifest has to name. */
const FILES = {
  shielded: ['commitments', 'nullifiers', 'paths', 'date-map'],
  dust: ['spends', 'paths', 'first-coins', 'first-coins-changes', 'generation-paths'],
} as const satisfies Record<SyncArea, readonly string[]>;

/** Requests of one pass open at a time. */
const SIDE_BY_SIDE = 8;

/**
 * Times a private call refused `server-busy` is sent again: 20 to 40 seconds of waits at the server's own 2. The three
 * calls of a pass can each wait so long within `passWatchdogMs`.
 */
const BUSY_RETRIES = 10;

/** The wait before such a call is sent again. Its random part spreads out the wallets refused at the same moment. */
export const busyWaitMs = (
  { busyRetryMs, busyRetryMaxMs }: Pick<Timing, 'busyRetryMs' | 'busyRetryMaxMs'>,
  retryAfterSeconds: number | undefined,
): number => {
  const asked = retryAfterSeconds === undefined ? busyRetryMs : retryAfterSeconds * 1_000;
  const least = Math.min(asked, busyRetryMaxMs);
  return least + cryptoRandom(least + 1);
};

/** Runs `work` over every item, a few at a time, and gives the results in the items' order. */
export const sideBySide = async <A, B>(items: readonly A[], work: (item: A) => Promise<B>): Promise<B[]> => {
  const results: B[] = [];
  const left = items.map((item, i) => ({ item, i })).reverse();
  const worker = async (): Promise<void> => {
    for (let next = left.pop(); next !== undefined; next = left.pop()) results[next.i] = await work(next.item);
  };
  await Promise.all(Array.from({ length: Math.min(SIDE_BY_SIDE, items.length) }, worker));
  return results;
};

/** `work`, with whatever goes wrong told as an answer that has not its documented form. */
export const documented = <A>(what: string, work: () => A): A => {
  try {
    return work();
  } catch (error) {
    throw new UmbraAnswerError(`${what} has not its documented form`, { cause: error });
  }
};

/** The strong tag UmbraDB gives a file: of its bytes, its name, and the chain and era they belong to. */
export const fileTag = async (
  { module, genesis, eraFirstHeight = 0 }: Pick<Manifest, 'module' | 'genesis' | 'eraFirstHeight'>,
  name: string,
  bytes: Uint8Array,
): Promise<string> => {
  const text = new TextEncoder();
  const era = new Uint8Array(8);
  new DataView(era.buffer).setBigUint64(0, BigInt(eraFirstHeight), true);
  const parts = [text.encode('umbradb-file-etag-1\0'), fromHex(genesis), era];
  // A length is one byte: every module and file name is far shorter than 128.
  for (const word of [module, name]) parts.push(Uint8Array.of(word.length), text.encode(word));
  return toHex(await sha256(joined([...parts, await sha256(bytes)])));
};

/** The reads of one pass or probe of an area. A server that limits requests is asked again until the signal aborts. */
export class PassReads {
  readonly context: PrivateClientContext;
  readonly area: AreaClient;
  readonly signal: AbortSignal;

  constructor(context: PrivateClientContext, area: AreaClient, signal: AbortSignal) {
    this.context = context;
    this.area = area;
    this.signal = signal;
  }

  /** One read. `429` says that too many requests came, not that the height is gone: the same read is made again. */
  async patiently<A>(read: () => Promise<A>): Promise<A> {
    for (;;) {
      try {
        const answer = await read();
        this.signal.throwIfAborted();
        return answer;
      } catch (error) {
        if (!(error instanceof UmbraUnreachableError && error.status === 429)) throw error;
        await wait(this.context.timing.requestRetryMaxMs, this.signal);
      }
    }
  }

  /**
   * One private call. `server-busy` says that the server made no answer and has no room at any height: the same bytes
   * are sent again at the same height, `BUSY_RETRIES` times at most.
   */
  async call(name: string, height: number, body: Uint8Array, counts?: string): Promise<Uint8Array> {
    const { area, context, signal } = this;
    for (let refusals = 1; ; refusals += 1) {
      try {
        return await this.patiently(() => area.query(name, height, body, counts, { signal }));
      } catch (error) {
        if (!(error instanceof UmbraRefusalError && error.code === 'server-busy')) throw error;
        if (refusals > BUSY_RETRIES) {
          const said = `UmbraDB is busy: it refused a private call of ${name} ${refusals} times (server-busy)`;
          throw new UmbraUnreachableError(said, error.status);
        }
        const ms = busyWaitMs(context.timing, error.retryAfterSeconds);
        context.onLog?.(`${area.area} call of ${name}: UmbraDB is busy (server-busy), sent again in ${ms} ms`);
        await wait(ms, signal);
      }
    }
  }

  /**
   * The newest manifest, once its height is above `height` and it holds what the caller knows to be on chain.
   *
   * @param held The manifest of the state the caller holds: a block has one hash.
   */
  async manifestAbove(
    height: number,
    held: Manifest | undefined,
    covers: (manifest: Manifest) => boolean,
  ): Promise<Manifest> {
    for (;;) {
      const manifest = await this.patiently(() => this.area.latestManifest({ signal: this.signal }));
      const isOtherBlock = held?.height === manifest.height && held.blockHash !== manifest.blockHash;
      if (manifest.genesis !== this.context.genesis || isOtherBlock) {
        throw new ChainChangedError(`the ${this.area.area} manifest is of another chain`);
      }
      const missing = FILES[this.area.area].find((name) => manifest.names[name] === undefined);
      if (missing !== undefined) throw new UmbraAnswerError(`the ${this.area.area} manifest names no ${missing}`);
      if (manifest.height > height && covers(manifest)) return manifest;
      await wait(this.context.timing.heightPollMs, this.signal);
    }
  }

  /**
   * A file whole as of the manifest's height: `held`, and what is read after it. Its tag has to be the manifest's; when
   * it is not, the copy held is damaged, and the file is read once more from its first byte.
   */
  async file(manifest: Manifest, name: string, held: Uint8Array): Promise<Uint8Array> {
    const bytes = (await this.#fileAfter(manifest, name, held)) ?? (await this.#fileAfter(manifest, name, EMPTY));
    if (bytes === undefined) {
      throw new UmbraAnswerError(`the ${this.area.area} file ${name} is not the one its manifest names`);
    }
    const hasFixedEntries = describeName(manifest.module, name).fileBytes !== undefined;
    if (hasFixedEntries && bytes.length !== fileLength(manifest, name)) {
      throw new UmbraAnswerError(`the ${this.area.area} file ${name} has another length than its manifest gives`);
    }
    return bytes;
  }

  async #fileAfter(manifest: Manifest, name: string, held: Uint8Array): Promise<Uint8Array | undefined> {
    const read = (): ReturnType<AreaClient['fileTail']> =>
      this.area.fileTail(name, manifest.height, held.length, { signal: this.signal });
    try {
      const { bytes: tail } = await this.patiently(read);
      const bytes = tail.length === 0 ? held : held.length === 0 ? tail : joined([held, tail]);
      return (await fileTag(manifest, name, bytes)) === manifest.names[name].etag ? bytes : undefined;
    } catch (error) {
      // A copy longer than the file is a damaged one too.
      if (error instanceof UmbraAnswerError && held.length > 0) return undefined;
      throw error;
    }
  }
}

const EMPTY = new Uint8Array();

/** Whether a read failed because the server moved on while the files were read: a newer height is taken. */
export const isHeightLost = (error: unknown): boolean =>
  error instanceof UmbraRefusalError && (error.code === 'height-gone' || error.code === 'file-changed');

/** Whether a private call was refused because the server has no room to prepare its height again: the newest needs none. */
export const isHeightBusy = (error: unknown): boolean =>
  error instanceof UmbraRefusalError && error.code === 'height-busy';
