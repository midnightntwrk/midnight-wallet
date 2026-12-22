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
 * What differs between Node and a browser, and nothing else. Two builds implement it (`node.ts`, `browser.ts`); the
 * package's export conditions choose one, and `connect` hands it down. No other file names a Node module, a page or a
 * worker, and nothing here knows a wallet or UmbraDB.
 */
import type { IpirClient } from '../vendor/umbradb/private-sync/ipir-sp/client/index.js';

/** A WebSocket as this package uses one: the browser's, and Node's global one. */
export interface Socket {
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

/**
 * One scan of commitment-file entries (36 bytes each) with the wallet's viewing scalar.
 *
 * @returns The indexes, relative to `entries`, whose tag the scalar opens, ascending.
 */
export type Scan = (entries: Uint8Array, viewingScalar: Uint8Array, signal?: AbortSignal) => Promise<readonly number[]>;

/** The threads a first shielded pass scans on. Its copies of the viewing scalar are zeroed after each piece. */
export interface ScanPool {
  /** How it runs, for a report: `4 threads`, `WebGPU (…)`, `one thread`. */
  readonly description: () => string;
  readonly scan: Scan;
  /** Stops every thread; a scan in flight rejects. */
  close(): Promise<void>;
}

export interface ScanPoolOptions {
  /** The compiled scan kernel, shared with every thread. */
  readonly kernel: WebAssembly.Module;
  /** Scans on the calling thread: for a scan too small to share, and where no thread answers. */
  readonly inline: (entries: Uint8Array, viewingScalar: Uint8Array) => readonly number[];
  readonly threads: number;
}

export interface Platform {
  readonly name: 'node' | 'browser';
  /** The environment's `PRIVACY_BLOCKS`, read once at `connect`; undefined in a browser. */
  readonly privacyBlocks: () => string | undefined;
  /** The global `fetch`, bound. A connection may be given another one. */
  readonly fetch: typeof fetch;
  readonly openSocket: (url: string) => Socket;
  /** Wall clock, milliseconds since 1970. */
  readonly now: () => number;
  /** Milliseconds that never go back, for durations. */
  readonly monotonic: () => number;
  /** The scan kernel (`pss-kernel.wasm`), compiled once a process, its bytes checked against the build's digest. */
  readonly scanKernel: () => Promise<WebAssembly.Module>;
  /** The IPIR+SP client (`ipir-sp-client.wasm`): builds private requests and decodes their answers. */
  readonly privateReads: () => Promise<IpirClient>;
  readonly scanPool: (options: ScanPoolOptions) => ScanPool;
}
