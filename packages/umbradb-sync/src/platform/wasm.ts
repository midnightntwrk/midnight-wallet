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
 * The two WebAssembly files as both platforms load them: the bytes are the platform's to get, their digest is checked
 * here before anything of them is compiled.
 */
import { wasmDigests } from './wasm-digests.js';

export type WasmFile = keyof typeof wasmDigests;

/** Where a file of `vendor/universal-client` lies, from this file's place in `src/platform` or `dist/platform`. */
export const wasmUrl = (file: WasmFile): URL => new URL(`../../vendor/universal-client/${file}`, import.meta.url);

/** `bytes`, refused unless they are the ones this package was built with. */
export const checked = async (
  file: string,
  bytes: Uint8Array<ArrayBuffer>,
  sha256: string,
): Promise<Uint8Array<ArrayBuffer>> => {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (digest !== sha256) {
    throw new Error(`${file} has the SHA-256 ${digest}, not the ${sha256} this package was built with`);
  }
  return bytes;
};

/** Compiles `bytes`, refused unless they are the ones this package was built with. */
export const compileChecked = async (file: WasmFile, bytes: Uint8Array<ArrayBuffer>): Promise<WebAssembly.Module> =>
  WebAssembly.compile(await checked(file, bytes, wasmDigests[file]));

/** Runs `make` once and gives every caller its result. A failure is not kept: the next call runs it again. */
export const once = <T>(make: () => Promise<T>): (() => Promise<T>) => {
  let made: Promise<T> | undefined;
  return () => {
    made ??= make().catch((error: unknown) => {
      made = undefined;
      throw error;
    });
    return made;
  };
};
