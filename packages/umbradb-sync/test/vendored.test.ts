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
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { wasmDigests } from '../src/platform/wasm-digests.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const digest = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const filesUnder = (folder: string): readonly string[] =>
  readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();

/** `<sha256> <path>` a line, written when the files were copied from the commits `vendor/<source>/COMMIT` names. */
const recorded = readFileSync(join(root, 'vendor/SHA256SUMS'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => line.split('  ') as [string, string]);

describe('vendored files', () => {
  it('are the files of the commits they were copied from, byte for byte', () => {
    expect(recorded.map(([, path]) => [digest(join(root, path)), path])).toEqual(recorded);
  });

  it('are all recorded', () => {
    const present = [...filesUnder(join(root, 'src/vendor')), ...filesUnder(join(root, 'vendor'))].filter(
      (path) => path !== 'vendor/SHA256SUMS',
    );
    expect(recorded.map(([, path]) => path).toSorted()).toEqual(present.toSorted());
  });

  // UmbraDB's own `wasm-digest.ts` names its build of the private-read client; this package carries the universal
  // client's build, as the web wallet does, and gives the loader that build's digest.
  it.each(Object.entries(wasmDigests))('hold %s with the digest compiled into the package', (file, sha256) => {
    const path = join(root, 'vendor/universal-client', file);
    expect(digest(path)).toBe(sha256);
    expect(readFileSync(`${path}.sha256`, 'utf8').split(' ')[0]).toBe(sha256);
  });
});
