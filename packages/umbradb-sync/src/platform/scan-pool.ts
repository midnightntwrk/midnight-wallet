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
/**
 * The scan of a long run of commitment entries, cut into pieces that several threads test. The threads live as long as
 * one scan: none waits idle, and none is left when the pool closes. A platform gives the way to start one.
 */
import type { Scan, ScanPool, ScanPoolOptions } from './platform.js';

/** One thread with its own instance of the scan kernel, given one piece at a time. */
export interface ScanThread {
  /**
   * Scans a piece and zeroes the thread's copy of the scalar. Rejects when the thread could not start, ended, or
   * refused the piece.
   */
  readonly scan: (entries: Uint8Array, viewingScalar: Uint8Array) => Promise<readonly number[]>;
  /** Ends the thread; a piece it holds rejects. */
  readonly stop: () => Promise<void>;
}

const ENTRY_BYTES = 36;

/** Entries a piece holds: about a tenth of a second of one thread, the longest the calling thread is kept busy. */
export const PIECE_ENTRIES = 128;

/** Lets waiting messages, timers and answers through between two pieces of work on the calling thread. */
export const nextTask = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** The pool over a platform's threads. What no thread scans, the calling thread does: the result is the same. */
export const scanPool = (options: ScanPoolOptions, start: () => ScanThread): ScanPool => {
  const closed = new AbortController();
  const running = new Set<Promise<readonly number[]>>();
  let threadsUsed = options.threads;

  const scanPieces: Scan = async (entries, viewingScalar, signal) => {
    const stop = signal === undefined ? closed.signal : AbortSignal.any([closed.signal, signal]);
    stop.throwIfAborted();
    const pieces = Math.ceil(entries.length / ENTRY_BYTES / PIECE_ENTRIES);
    const pieceOf = (piece: number): Uint8Array =>
      entries.subarray(piece * PIECE_ENTRIES * ENTRY_BYTES, (piece + 1) * PIECE_ENTRIES * ENTRY_BYTES);
    const left = Array.from({ length: pieces }, (_, piece) => piece);
    const hits: (readonly number[])[] = left.map(() => []);
    const keep = (piece: number, found: readonly number[]): void => {
      hits[piece] = found.map((index) => piece * PIECE_ENTRIES + index);
    };

    if (options.threads > 1 && pieces > 1) {
      const threads: ScanThread[] = [];
      const end = (): Promise<unknown> => Promise.all(threads.map((thread) => thread.stop()));
      try {
        while (threads.length < Math.min(options.threads, pieces)) threads.push(start());
      } catch {
        // A page may refuse workers: those that started do the work, and this thread what is left.
        threadsUsed = Math.max(1, threads.length);
      }
      const abort = (): void => void end();
      stop.addEventListener('abort', abort, { once: true });
      const working = await Promise.all(
        threads.map(async (thread) => {
          for (let piece = left.shift(); piece !== undefined; piece = left.shift()) {
            try {
              keep(piece, await thread.scan(pieceOf(piece), viewingScalar));
            } catch {
              left.push(piece);
              return false;
            }
          }
          return true;
        }),
      );
      stop.removeEventListener('abort', abort);
      await end();
      if (!stop.aborted && working.includes(false)) threadsUsed = Math.max(1, working.filter(Boolean).length);
    }
    for (const piece of left) {
      stop.throwIfAborted();
      keep(piece, options.inline(pieceOf(piece), viewingScalar));
      await nextTask();
    }
    stop.throwIfAborted();
    return hits.flat();
  };

  return {
    description: () => (threadsUsed > 1 ? `${threadsUsed} threads` : 'one thread'),
    scan: (entries, viewingScalar, signal) => {
      const scan = scanPieces(entries, viewingScalar, signal).finally(() => running.delete(scan));
      running.add(scan);
      return scan;
    },
    close: async () => {
      closed.abort(new Error('the scan pool is closed'));
      await Promise.allSettled(running);
    },
  };
};
