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
/** The platform of Node 22 and later. */
import { readFile } from 'node:fs/promises';
import { instantiateIpirClient } from '../vendor/umbradb/private-sync/ipir-sp/client/index.js';
import { startNodeScanThread } from './node-scan-thread.js';
import type { Platform, Socket } from './platform.js';
import { scanPool } from './scan-pool.js';
import { compileChecked, once, type WasmFile, wasmUrl } from './wasm.js';

const load = (file: WasmFile): (() => Promise<WebAssembly.Module>) =>
  once(async () => compileChecked(file, Uint8Array.from(await readFile(wasmUrl(file)))));

const scanKernel = load('pss-kernel.wasm');
const privateReadsModule = load('ipir-sp-client.wasm');

export const nodePlatform: Platform = {
  name: 'node',
  privacyBlocks: () => process.env['PRIVACY_BLOCKS'],
  fetch: (input, init) => globalThis.fetch(input, init),
  // The handlers are only set, never called, through this type: a WebSocket calls them with an event they may ignore.
  openSocket: (url) => new WebSocket(url) as Socket,
  now: () => Date.now(),
  monotonic: () => performance.now(),
  scanKernel,
  // An instance a caller: one that failed is not given to another. Its bytes were checked when it was compiled.
  privateReads: async () => instantiateIpirClient(await privateReadsModule(), { sha256: false }),
  scanPool: (options) => scanPool(options, () => startNodeScanThread(options.kernel)),
};
