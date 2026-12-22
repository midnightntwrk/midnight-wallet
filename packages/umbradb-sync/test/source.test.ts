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
import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'src');

interface Reference {
  readonly file: string;
  readonly specifier: string;
  readonly target: string | undefined;
}

/** Every module a file names: imports, re-exports, `import()` and `import('…')` types, resolved when relative. */
const referencesOf = (file: string): readonly Reference[] =>
  ts
    .preProcessFile(readFileSync(join(source, file), 'utf8'), true, true)
    .importedFiles.map(({ fileName }) => fileName)
    .map((specifier) => ({
      file,
      specifier,
      target: specifier.startsWith('.')
        ? relative(source, resolve(source, dirname(file), specifier.replace(/\.js$/, '.ts')))
        : undefined,
    }));

const own = readdirSync(source, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => relative(source, join(entry.parentPath, entry.name)))
  .filter((file) => !file.startsWith('vendor/'));
const references = own.flatMap(referencesOf);
const isNodeOnly = (file: string): boolean => file === 'index.ts' || /^platform\/node[.-]/.test(file);
const line = ({ file, specifier }: Reference): string => `${file} -> ${specifier}`;

/** From the lowest layer up: a file imports from its own layer and the ones before it. */
const layers = ['platform', 'umbradb', 'private', 'ports', 'wiring'];
const layerOf = (file: string): number => layers.indexOf(file.split('/')[0] ?? '');

describe('the package source', () => {
  it('imports down the layers only', () => {
    const upward = references.filter(
      ({ file, target }) => target !== undefined && layerOf(file) >= 0 && layerOf(target) > layerOf(file),
    );
    expect(upward.map(line)).toEqual([]);
  });

  it('knows the SDK in the wiring only', () => {
    const elsewhere = references.filter(
      ({ file, specifier }) => specifier.startsWith('@midnightntwrk/wallet-sdk') && !file.startsWith('wiring/'),
    );
    expect(elsewhere.map(line).filter((text) => !text.startsWith('index'))).toEqual([]);
  });

  it('has no midnight-indexer code: no import, no dependency, no address of one', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Readonly<
      Record<'dependencies' | 'devDependencies', Readonly<Record<string, string>>>
    >;
    const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(names.filter((name) => /indexer|graphql/i.test(name))).toEqual([]);
    expect(references.filter(({ specifier }) => /indexer-client|graphql/i.test(specifier)).map(line)).toEqual([]);
    const addressed = own.filter((file) =>
      (readFileSync(join(source, file), 'utf8').match(/(?:https?|wss?):\/\/[^\s'"`)]+/g) ?? []).some(
        (address) => /graphql/.test(address) && !/^(?:http|ws):\/\/127\.0\.0\.1:9\//.test(address),
      ),
    );
    expect(addressed).toEqual([]);
  });

  it('uses Node in its Node platform only, so the browser build has none', () => {
    const node = references.filter(
      ({ file, specifier }) =>
        !isNodeOnly(file) &&
        (specifier.startsWith('node:') || builtinModules.includes(specifier) || specifier === 'ws'),
    );
    const globals = own.filter(
      (file) =>
        !isNodeOnly(file) &&
        /\b(?:process|Buffer|__dirname|setImmediate)\b(?!['`:])/.test(
          readFileSync(join(source, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''),
        ),
    );
    const reached = references.filter(
      ({ file, target }) => !isNodeOnly(file) && target !== undefined && isNodeOnly(target),
    );
    expect([...node, ...reached].map(line)).toEqual([]);
    expect(globals).toEqual([]);
  });

  it('gives each build the declarations of its own entry', () => {
    const { exports } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      readonly exports: { readonly '.': { readonly browser: object; readonly types: string; readonly import: string } };
    };
    const { browser, types, import: node } = exports['.'];
    expect(browser).toEqual({ types: './dist/index.browser.d.ts', default: './dist/index.browser.js' });
    expect({ types, node }).toEqual({ types: './dist/index.d.ts', node: './dist/index.js' });
    expect(Object.keys(exports['.'])[0]).toBe('browser');
  });

  it('imports nothing its package.json does not name', () => {
    const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      readonly dependencies: Readonly<Record<string, string>>;
    };
    const unnamed = references
      .filter(({ specifier, target }) => target === undefined && !specifier.startsWith('node:'))
      .filter(({ specifier }) => {
        const parts = specifier.split('/');
        return !((specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? '')) in dependencies);
      });
    expect(unnamed.map(line)).toEqual([]);
  });
});
