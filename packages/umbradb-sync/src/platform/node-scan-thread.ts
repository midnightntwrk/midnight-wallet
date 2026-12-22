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
/** A thread of the scan pool over Node's `worker_threads`. */
import { Worker } from 'node:worker_threads';
import type { ScanPiece, ScanPieceAnswer, ScanWorkerData } from './node-scan-worker.js';
import type { ScanThread } from './scan-pool.js';

/** This file's own extension: Node runs the worker and the kernel from the build or from their TypeScript sources. */
const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';

/** The worker's file, beside this one. */
export const scanWorkerUrl = new URL(`./node-scan-worker.${extension}`, import.meta.url);

const kernelUrl = new URL(`../vendor/universal-client/scan/web/kernel.${extension}`, import.meta.url).href;

export const startNodeScanThread = (kernel: WebAssembly.Module, workerUrl = scanWorkerUrl): ScanThread => {
  const workerData: ScanWorkerData = { kernelUrl, kernel };
  const worker = new Worker(workerUrl, { workerData, name: 'umbradb-sync scan' });
  let ended: Error | undefined;
  let waiting: { resolve(hits: readonly number[]): void; reject(error: Error): void } | undefined;
  const end = (error: Error): void => {
    ended ??= error;
    waiting?.reject(ended);
    waiting = undefined;
  };
  worker.on('error', (error: unknown) => end(new Error('a scan thread failed', { cause: error })));
  worker.on('exit', () => end(new Error('a scan thread ended')));
  worker.on('message', (answer: ScanPieceAnswer) => {
    if ('hits' in answer) waiting?.resolve(answer.hits);
    else waiting?.reject(new Error(answer.error));
    waiting = undefined;
  });
  return {
    scan: (entries, viewingScalar) =>
      new Promise((resolve, reject) => {
        if (ended !== undefined) {
          reject(ended);
          return;
        }
        waiting = { resolve, reject };
        const piece: ScanPiece = { entries: entries.slice(), viewingScalar: viewingScalar.slice() };
        // Moved, not copied: the thread's copy of the scalar, which it zeroes, is then the only one made here.
        worker.postMessage(piece, [piece.entries.buffer as ArrayBuffer, piece.viewingScalar.buffer as ArrayBuffer]);
      }),
    stop: async () => {
      await worker.terminate();
    },
  };
};
