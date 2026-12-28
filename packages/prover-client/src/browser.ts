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
 * The proof workers, for an app that proves in a browser. This is an entry of its own because a bundler builds a worker
 * wherever it sees one started: an app that proves elsewhere, or in Node, never imports this and needs no worker
 * settings.
 */
import type { ProverClient } from './effect/ProverClient.js';

/** A worker for each ZKIR version. Each is written out in full: bundlers recognise a worker in no other form. */
const workers: Readonly<Record<Parameters<ProverClient.StartWorker>[0], () => Worker>> = {
  v2: () => new Worker(new URL('./proof-worker.js', import.meta.url), { type: 'module' }),
  v3: () => new Worker(new URL('./proof-worker-zkir-v3.js', import.meta.url), { type: 'module' }),
};

/**
 * Starts the proof worker for circuits of the given ZKIR version, from a script that the app's bundler ships.
 *
 * @example
 *   ```typescript
 *   import { startProofWorker } from '@midnightntwrk/wallet-sdk-prover-client/browser';
 *
 *   const provers = { v9: { kind: 'wasm', startWorker: startProofWorker } };
 *   ```;
 *
 * @param zkir The ZKIR version the circuits were compiled to.
 * @returns The worker, which says when it is ready for a request.
 */
export const startProofWorker: ProverClient.StartWorker = (zkir) => workers[zkir]();
