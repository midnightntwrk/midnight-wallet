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
import { Schema } from 'effect';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const PackageManifest = Schema.Struct({
  name: Schema.String,
  private: Schema.optional(Schema.Boolean),
  main: Schema.optional(Schema.String),
  exports: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
});

const packagesDir = new URL('../../../', import.meta.url);

const publishedPackages = readdirSync(packagesDir)
  .map((dir) => new URL(`${dir}/package.json`, packagesDir))
  .filter((file) => existsSync(file))
  .map((file) =>
    Schema.decodeUnknownSync(PackageManifest)(
      // `JSON.parse` is typed `any`; widening to `unknown` is what leaves the schema as the only thing that types this.
      JSON.parse(readFileSync(file, 'utf-8')) as unknown,
    ),
  )
  .filter((manifest) => manifest.private !== true);

describe('the entry point of every published package', () => {
  // `exports` offers only an `import` condition. A bundler that no longer sees an import, as Metro does once Babel has
  // rewritten `export * as`, finds no match there and falls back to `main`.
  it.each(publishedPackages)('$name names the same file in main as in exports', ({ main, exports }) => {
    expect(main).toBeDefined();
    expect(exports?.['.']).toMatchObject({ import: main });
  });
});
