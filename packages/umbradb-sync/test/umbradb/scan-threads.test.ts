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
import { expect, it } from 'vitest';
import { PIECE_ENTRIES, scanPool, type ScanThread } from '../../src/platform/scan-pool.js';

it('a scan ends the threads it started when the next one does not start', async () => {
  const kernel = await WebAssembly.compile(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0));
  const ended: number[] = [];
  let started = 0;
  const start = (): ScanThread => {
    if (started === 2) throw new Error('no third thread');
    const name = started++;
    return { scan: () => Promise.resolve([]), stop: () => Promise.resolve(void ended.push(name)) };
  };
  const pool = scanPool({ kernel, inline: () => [], threads: 4 }, start);

  await pool.scan(new Uint8Array(4 * PIECE_ENTRIES * 36), new Uint8Array(32));
  expect(ended).toEqual([0, 1]);
  await pool.close();
});
