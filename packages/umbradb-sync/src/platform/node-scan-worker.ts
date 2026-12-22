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
/** A thread of the scan pool in Node: one kernel, pieces in, indexes out. */
import { type MessagePort, parentPort, workerData } from 'node:worker_threads';
import type { Kernel } from '../vendor/universal-client/scan/web/kernel.js';

/** What the pool starts the thread with. The kernel's code is named by URL: `.js` in a build, `.ts` in a test run. */
export interface ScanWorkerData {
  readonly kernelUrl: string;
  readonly kernel: WebAssembly.Module;
}

export interface ScanPiece {
  readonly entries: Uint8Array;
  readonly viewingScalar: Uint8Array;
}

export type ScanPieceAnswer = { readonly hits: readonly number[] } | { readonly error: string };

const serve = async (port: MessagePort, data: ScanWorkerData): Promise<void> => {
  // The module at this URL is the vendored kernel, whose type is imported above.
  const module = (await import(data.kernelUrl)) as { readonly Kernel: new (module: WebAssembly.Module) => Kernel };
  const kernel = new module.Kernel(data.kernel);
  port.on('message', ({ entries, viewingScalar }: ScanPiece) => {
    let answer: ScanPieceAnswer;
    try {
      answer = { hits: kernel.scan(entries, viewingScalar) };
    } catch (error) {
      answer = { error: error instanceof Error ? error.message : 'the scan failed' };
    } finally {
      viewingScalar.fill(0);
    }
    port.postMessage(answer);
  });
};

if (parentPort !== null) await serve(parentPort, workerData as ScanWorkerData);
