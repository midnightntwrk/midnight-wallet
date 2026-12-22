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
/** A thread of the scan pool in a browser: the compiled kernel first, then pieces in and indexes out. */
import { Kernel } from '../vendor/universal-client/scan/web/kernel.js';

export type BrowserScanRequest =
  { readonly kernel: WebAssembly.Module } | { readonly entries: Uint8Array; readonly viewingScalar: Uint8Array };
export type BrowserScanAnswer = { readonly hits: readonly number[] } | { readonly error: string };

/** What this file uses of a dedicated worker's global scope; the package's types are a page's. */
interface WorkerScope {
  onmessage: ((event: { readonly data: BrowserScanRequest }) => void) | null;
  postMessage(answer: BrowserScanAnswer): void;
}
// Type cast required because: the global scope is a worker's here, and the DOM's types describe a page's.
const scope = globalThis as unknown as WorkerScope;

const held: { kernel?: Kernel } = {};

const answerTo = (request: BrowserScanRequest): BrowserScanAnswer | undefined => {
  try {
    if ('kernel' in request) {
      held.kernel = new Kernel(request.kernel);
      return undefined;
    }
    if (held.kernel === undefined) return { error: 'the scan worker has no kernel' };
    return { hits: held.kernel.scan(request.entries, request.viewingScalar) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'the scan failed' };
  } finally {
    if ('viewingScalar' in request) request.viewingScalar.fill(0);
  }
};

scope.onmessage = ({ data }) => {
  const answer = answerTo(data);
  if (answer !== undefined) scope.postMessage(answer);
};
