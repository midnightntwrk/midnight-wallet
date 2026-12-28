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
/** A circuit handed to the other ZKIR version's runtime is refused, so the two scripts must not be confused. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startProofWorker } from '../../browser.js';

class RememberingWorker {
  readonly script: string;
  readonly type: string | undefined;

  constructor(url: URL, options?: { type?: string }) {
    this.script = url.pathname.split('/').at(-1) ?? '';
    this.type = options?.type;
  }
}

describe('the proof workers an app passes to the in-process prover in a browser', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', RememberingWorker);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { zkir: 'v2', script: 'proof-worker.js' },
    { zkir: 'v3', script: 'proof-worker-zkir-v3.js' },
  ] as const)('should start $script as a module for a ZKIR $zkir circuit', ({ zkir, script }) => {
    expect(startProofWorker(zkir)).toMatchObject({ script, type: 'module' });
  });
});
