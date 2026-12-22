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
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { nodePlatform } from '../../src/platform/node.js';
import { startNodeScanThread } from '../../src/platform/node-scan-thread.js';
import { PIECE_ENTRIES, scanPool, type ScanThread } from '../../src/platform/scan-pool.js';
import { Kernel } from '../../src/vendor/universal-client/scan/web/kernel.js';

const vectors = new URL('../standin/private/vectors/commitments-file/', import.meta.url);
const read = <T>(file: string): T => JSON.parse(readFileSync(new URL(file, vectors), 'utf8')) as T;
const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));

const { wallets } = read<{ wallets: { name: string; secret: string; matches: number[] }[] }>('scan.json');
const chain = read<{ heights: { file: string }[] }>('fixture-chain.json');
const file = bytes(chain.heights.at(-1)!.file);

const kernel = await nodePlatform.scanKernel();
const inline = (): ((entries: Uint8Array, scalar: Uint8Array) => readonly number[]) => {
  const own = new Kernel(kernel);
  return (entries, scalar) => own.scan(entries, scalar);
};

/** Five pieces of entries: the vectors' file at the start, in the middle of a piece and at the end, zeros between. */
const count = PIECE_ENTRIES * 4 + 20;
const fileEntries = file.length / 36;
const places = [0, PIECE_ENTRIES + 50, count - fileEntries];
const long = new Uint8Array(count * 36);
for (const place of places) long.set(file, place * 36);

describe('the scan pool of Node', () => {
  it.each(wallets)('finds the outputs of wallet $name on the calling thread', async ({ secret, matches }) => {
    const pool = nodePlatform.scanPool({ kernel, inline: inline(), threads: 1 });
    expect(await pool.scan(file, bytes(secret))).toEqual(matches);
    expect(pool.description()).toBe('one thread');
    await pool.close();
  });

  it.each(wallets)('finds the same outputs of wallet $name on four threads', async ({ secret, matches }) => {
    const never = (): readonly number[] => {
      throw new Error('scanned on the calling thread');
    };
    const pool = nodePlatform.scanPool({ kernel, inline: never, threads: 4 });
    const expected = places.flatMap((place) => matches.map((match) => place + match));
    expect(await pool.scan(long, bytes(secret))).toEqual(expected);
    expect(pool.description()).toBe('4 threads');
    await pool.close();
  });

  it('leaves the caller its scalar and its entries', async () => {
    const scalar = bytes(wallets[0].secret);
    const entries = long.slice();
    const pool = nodePlatform.scanPool({ kernel, inline: inline(), threads: 2 });
    await pool.scan(entries, scalar);
    await pool.close();
    expect(scalar).toEqual(bytes(wallets[0].secret));
    expect(entries.length).toBe(long.length);
  });

  it('scans on the calling thread when no worker starts', async () => {
    const { secret, matches } = wallets[0];
    const missing = new URL('./no-such-worker.js', import.meta.url);
    const pool = scanPool({ kernel, inline: inline(), threads: 4 }, () => startNodeScanThread(kernel, missing));
    expect(await pool.scan(long, bytes(secret))).toEqual(
      places.flatMap((place) => matches.map((match) => place + match)),
    );
    expect(pool.description()).toBe('one thread');
    await pool.close();
  });

  it.each([
    [0, 'one thread'],
    [2, '2 threads'],
  ])('scans with the %i workers a page lets it make, and says so', async (allowed, said) => {
    const { secret, matches } = wallets[0];
    const running = new Set<ScanThread>();
    const pool = scanPool({ kernel, inline: inline(), threads: 4 }, () => {
      if (running.size === allowed) throw new Error('the page refuses workers');
      const thread = startNodeScanThread(kernel);
      running.add(thread);
      return thread;
    });
    expect(await pool.scan(long, bytes(secret))).toEqual(
      places.flatMap((place) => matches.map((match) => place + match)),
    );
    expect(pool.description()).toBe(said);
    await pool.close();
  });

  it('gives the piece of a thread that ends to another', async () => {
    const { secret, matches } = wallets[0];
    let started = 0;
    const pool = scanPool({ kernel, inline: inline(), threads: 2 }, () => {
      const thread = startNodeScanThread(kernel);
      if (started++ > 0) return thread;
      return { ...thread, scan: () => thread.stop().then(() => Promise.reject(new Error('ended'))) };
    });
    expect(await pool.scan(long, bytes(secret))).toEqual(
      places.flatMap((place) => matches.map((match) => place + match)),
    );
    await pool.close();
  });

  it('stops its threads and rejects a scan in flight when it closes', async () => {
    let stopped = 0;
    const hung = (): ScanThread => {
      let end: (error: Error) => void;
      return {
        scan: () => new Promise((_, reject) => (end = reject)),
        stop: () => {
          stopped++;
          end(new Error('ended'));
          return Promise.resolve();
        },
      };
    };
    const pool = scanPool({ kernel, inline: inline(), threads: 3 }, hung);
    const scan = pool.scan(long, bytes(wallets[0].secret));
    const outcome = expect(scan).rejects.toThrow('the scan pool is closed');
    await pool.close();
    await outcome;
    expect(stopped).toBeGreaterThanOrEqual(3);
    await expect(pool.scan(file, bytes(wallets[0].secret))).rejects.toThrow('the scan pool is closed');
  });

  it('rejects a cancelled scan with the reason of its signal', async () => {
    const pool = nodePlatform.scanPool({ kernel, inline: inline(), threads: 2 });
    const cancel = new AbortController();
    const scan = pool.scan(long, bytes(wallets[0].secret), cancel.signal);
    cancel.abort(new Error('cancelled by the test'));
    await expect(scan).rejects.toThrow('cancelled by the test');
    await pool.close();
  });

  it('leaves no thread behind after a scan, though nobody closes the pool', async () => {
    let running = 0;
    const pool = scanPool({ kernel, inline: inline(), threads: 4 }, () => {
      const thread = startNodeScanThread(kernel);
      running++;
      let stopped = false;
      return {
        scan: thread.scan,
        stop: async () => {
          await thread.stop();
          if (!stopped) running--;
          stopped = true;
        },
      };
    });
    await pool.scan(long, bytes(wallets[0].secret));
    expect(running).toBe(0);
  });
});
