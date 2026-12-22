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
 * The platform of a browser: a page, or better a dedicated worker of it, which keeps the wallet's keys and its work off
 * the page's own thread.
 */
import { instantiateIpirClient } from '../vendor/umbradb/private-sync/ipir-sp/client/index.js';
import { gpuFirst, openGpuScan } from './browser-gpu.js';
import { startBrowserScanThread } from './browser-scan-thread.js';
import type { Platform, Socket } from './platform.js';
import { scanPool } from './scan-pool.js';
import { checked, compileChecked, once } from './wasm.js';
import { poseidonConstantsDigest } from './wasm-digests.js';

/** The package's files as a bundler finds them: each a literal path from this file. */
const files = {
  'pss-kernel.wasm': new URL('../../vendor/universal-client/pss-kernel.wasm', import.meta.url),
  'ipir-sp-client.wasm': new URL('../../vendor/universal-client/ipir-sp-client.wasm', import.meta.url),
  'poseidon-constants.json': new URL('../../vendor/universal-client/poseidon-constants.json', import.meta.url),
} as const;

/** An asset of the application's own build, from its own origin. What it gives is checked against this build's digest. */
const fetched = async (file: keyof typeof files): Promise<Uint8Array<ArrayBuffer>> => {
  const response = await globalThis.fetch(files[file]);
  if (!response.ok) throw new Error(`${file} was not found where the build put it: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

const scanKernel = once(async () => compileChecked('pss-kernel.wasm', await fetched('pss-kernel.wasm')));
const privateReadsModule = once(async () =>
  compileChecked('ipir-sp-client.wasm', await fetched('ipir-sp-client.wasm')),
);
const poseidonConstants = once(async (): Promise<unknown> => {
  const bytes = await checked(
    'poseidon-constants.json',
    await fetched('poseidon-constants.json'),
    poseidonConstantsDigest,
  );
  return JSON.parse(new TextDecoder().decode(bytes));
});

export interface BrowserPlatformOptions {
  /** Whether the first shielded scan may run on the GPU. */
  readonly webGpuScan: boolean;
  readonly log: (line: string) => void;
}

export const browserPlatform = ({ webGpuScan, log }: BrowserPlatformOptions): Platform => ({
  name: 'browser',
  privacyBlocks: () => undefined,
  fetch: (input, init) => globalThis.fetch(input, init),
  // The handlers are only set, never called, through this type: a WebSocket calls them with an event they may ignore.
  openSocket: (url) => new WebSocket(url) as Socket,
  now: () => Date.now(),
  monotonic: () => performance.now(),
  scanKernel,
  // An instance a caller: one that failed is not given to another. Its bytes were checked when it was compiled.
  privateReads: async () => instantiateIpirClient(await privateReadsModule(), { sha256: false }),
  scanPool: (options) => {
    const threads = scanPool(options, () => startBrowserScanThread(options.kernel));
    return webGpuScan ? gpuFirst(threads, () => openGpuScan(poseidonConstants), log) : threads;
  },
});
