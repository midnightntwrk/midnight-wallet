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
/** A thread of the scan pool over a browser's Web Workers. */
import type { BrowserScanAnswer, BrowserScanRequest } from './browser-scan-worker.js';
import type { ScanThread } from './scan-pool.js';

/** Starts the worker's file. The form bundlers look for: a literal path beside this file. */
const startWorker = (): Worker =>
  new Worker(new URL('./browser-scan-worker.js', import.meta.url), { type: 'module', name: 'umbradb-sync scan' });

/**
 * A worker with its own instance of the kernel. A page whose policy refuses workers, or whose build has not their file,
 * gives a thread that rejects its first piece, which the pool then scans itself.
 */
export const startBrowserScanThread = (kernel: WebAssembly.Module, start = startWorker): ScanThread => {
  const worker = start();
  const state: {
    ended?: Error;
    waiting?: { readonly resolve: (hits: readonly number[]) => void; readonly reject: (error: Error) => void };
  } = {};
  const end = (error: Error): void => {
    state.ended ??= error;
    state.waiting?.reject(state.ended);
    delete state.waiting;
    worker.terminate();
  };
  worker.onerror = (event) => {
    event.preventDefault();
    end(new Error('a scan worker failed'));
  };
  worker.onmessageerror = () => end(new Error('a scan worker could not read its message'));
  worker.onmessage = ({ data }: MessageEvent<BrowserScanAnswer>) => {
    const { waiting } = state;
    delete state.waiting;
    if ('hits' in data) waiting?.resolve(data.hits);
    else waiting?.reject(new Error(data.error));
  };
  const post = (request: BrowserScanRequest, moved: Transferable[] = []): void => worker.postMessage(request, moved);
  post({ kernel });
  return {
    scan: (entries, viewingScalar) =>
      new Promise((resolve, reject) => {
        if (state.ended !== undefined) return reject(state.ended);
        state.waiting = { resolve, reject };
        const piece = { entries: entries.slice(), viewingScalar: viewingScalar.slice() };
        // Moved, not copied: the worker's copy of the scalar, which it zeroes, is then the only one made here.
        post(piece, [piece.entries.buffer, piece.viewingScalar.buffer]);
      }),
    stop: () => {
      end(new Error('the scan worker was stopped'));
      return Promise.resolve();
    },
  };
};
