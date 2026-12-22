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
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nodePlatform } from '../../src/platform/node.js';
import { compileChecked, once, wasmUrl } from '../../src/platform/wasm.js';

describe('the platform of Node', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('compiles the scan kernel once a process', async () => {
    const [first, second] = await Promise.all([nodePlatform.scanKernel(), nodePlatform.scanKernel()]);
    expect(first).toBeInstanceOf(WebAssembly.Module);
    expect(second).toBe(first);
  });

  it('gives every caller an instance of the private-read client of its own', async () => {
    const [first, second] = await Promise.all([nodePlatform.privateReads(), nodePlatform.privateReads()]);
    expect(first).not.toBe(second);
    expect(first.sizes(2048, 4096)).toEqual({ requestBytes: 40_228, responseBytes: 11_332, masksBytes: 29_732 });
  });

  it.each(['pss-kernel.wasm', 'ipir-sp-client.wasm'] as const)('refuses a changed %s', async (file) => {
    const bytes = Uint8Array.from(readFileSync(wasmUrl(file)));
    await expect(compileChecked(file, bytes)).resolves.toBeInstanceOf(WebAssembly.Module);
    bytes[bytes.length - 1] ^= 1;
    await expect(compileChecked(file, bytes)).rejects.toThrow('has the SHA-256');
  });

  it('runs a load again after it failed', async () => {
    const load = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('no file')).mockResolvedValue('bytes');
    const loaded = once(load);
    await expect(loaded()).rejects.toThrow('no file');
    await expect(loaded()).resolves.toBe('bytes');
    await expect(loaded()).resolves.toBe('bytes');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reads PRIVACY_BLOCKS of the environment when asked', () => {
    vi.stubEnv('PRIVACY_BLOCKS', '6 2');
    expect(nodePlatform.privacyBlocks()).toBe('6 2');
    vi.stubEnv('PRIVACY_BLOCKS', undefined);
    expect(nodePlatform.privacyBlocks()).toBeUndefined();
  });
});
