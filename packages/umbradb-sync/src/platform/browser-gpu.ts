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
 * The scan on the device's GPU, where the browser has WebGPU. It is used only after it gave the known matches of a
 * known file, and what it finds is a match by tag alone, which the private client confirms as it does the threads'.
 */
import { openGpu } from '../vendor/universal-client/scan/webgpu/device.js';
import type { PoseidonConstants } from '../vendor/universal-client/scan/webgpu/field.js';
import { GpuScanner } from '../vendor/universal-client/scan/webgpu/scan.js';
import { SELF_TEST } from '../vendor/universal-client/scan/webgpu/self-test.js';
import type { Scan, ScanPool } from './platform.js';

/** Entries of one call to the GPU: a scan can stop between two of them. */
const CALL_ENTRIES = 131_072;
const ENTRY_BYTES = 36;

const bytesOf = (hex: string): Uint8Array =>
  Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(2 * index, 2 * index + 2), 16));

/** A scanner on this device's GPU, and what ends it. */
export interface GpuScan {
  readonly description: string;
  readonly scan: (entries: Uint8Array, viewingScalar: Uint8Array) => Promise<readonly number[]>;
  readonly close: () => Promise<void>;
}

/**
 * Opens the GPU and checks its scan.
 *
 * @param constants The Poseidon constants, as the package carries them.
 * @throws Error When there is no GPU for the page, or its scan of the known file is wrong.
 */
export const openGpuScan = async (constants: () => Promise<unknown>): Promise<GpuScan> => {
  const gpu = await openGpu();
  if (gpu === null) throw new Error('this browser gives no WebGPU adapter');
  // Type cast required because: WebGPU's own types are of the vendored files' project alone.
  const { device } = gpu as { readonly device: { destroy(): void } };
  const end = (): void => device.destroy();
  try {
    // Type cast required because: the constants were checked by their digest, not by their form.
    const scanner = await GpuScanner.create(gpu.device, (await constants()) as PoseidonConstants);
    const found = await scanner.scan(bytesOf(SELF_TEST.file), bytesOf(SELF_TEST.secret));
    if (found.join() !== SELF_TEST.matches.join()) {
      throw new Error('the GPU did not give the known matches of a known file');
    }
    return {
      description: gpu.description,
      scan: (entries, viewingScalar) => scanner.scan(entries, viewingScalar),
      close: async () => {
        await scanner.close();
        end();
      },
    };
  } catch (error) {
    end();
    throw error;
  }
};

/**
 * `threads`, with every scan made on the GPU first. The GPU is opened for the first scan and closed with the pool. A
 * scan it fails (no adapter, a wrong check, a lost device) is made again on the threads, and it is not asked again.
 */
export const gpuFirst = (threads: ScanPool, open: () => Promise<GpuScan>, log: (line: string) => void): ScanPool => {
  const state: { gpu?: Promise<GpuScan>; failed?: string; closed?: Error; description?: string } = {};
  const running = new Set<Promise<unknown>>();

  const onGpu: Scan = async (entries, viewingScalar, signal) => {
    state.gpu ??= open();
    const gpu = await state.gpu;
    state.description = `WebGPU (${gpu.description})`;
    const calls = Math.ceil(entries.length / ENTRY_BYTES / CALL_ENTRIES);
    const hits: number[] = [];
    for (let call = 0; call < calls; call++) {
      signal?.throwIfAborted();
      if (state.closed !== undefined) throw state.closed;
      const from = call * CALL_ENTRIES;
      const found = await gpu.scan(
        entries.subarray(from * ENTRY_BYTES, (from + CALL_ENTRIES) * ENTRY_BYTES),
        viewingScalar,
      );
      for (const index of found) hits.push(from + index);
    }
    return hits;
  };

  const scan: Scan = async (entries, viewingScalar, signal) => {
    if (state.failed === undefined) {
      try {
        return await onGpu(entries, viewingScalar, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (state.closed !== undefined) throw state.closed;
        state.failed = error instanceof Error ? error.message : 'the GPU scan failed';
        log(`the scan runs on threads: ${state.failed}`);
      }
    }
    return threads.scan(entries, viewingScalar, signal);
  };

  return {
    description: () =>
      state.failed === undefined ? (state.description ?? 'WebGPU, not opened yet') : threads.description(),
    scan: (entries, viewingScalar, signal) => {
      const made = scan(entries, viewingScalar, signal).finally(() => running.delete(made));
      running.add(made);
      return made;
    },
    close: async () => {
      state.closed ??= new Error('the scan pool is closed');
      await threads.close();
      await Promise.allSettled(running);
      await state.gpu?.then(
        (gpu) => gpu.close(),
        () => undefined,
      );
    },
  };
};
