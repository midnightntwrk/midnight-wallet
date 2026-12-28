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
 * A bundler has to find the proof workers in the built package, or they are missing from the app, and has to find them
 * only from the browser entry, or apps that never prove in process fail to build.
 */
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createViteServer } from 'vitest/node';

const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
const browserUrl = '/dist/browser.js';
const otherEntries = ['/dist/index.js', '/dist/effect/index.js'];
const workers = ['proof-worker.js', 'proof-worker-zkir-v3.js'];
const workerScripts = [...workers, 'proof-worker-loop.js'];

/** What Vite puts in place of the file of a worker it recognised. */
const recognisedWorker = (file: string): string => `/dist/${file}?worker_file&type=module`;

/** The modules that have a worker of this package started in them, as a bundler sees it. */
const startingAWorker = (modules: ReadonlyMap<string, string>): readonly string[] =>
  [...modules].filter(([, code]) => workers.some((file) => code.includes(recognisedWorker(file)))).map(([url]) => url);

describe('the built package, when an app bundles it', () => {
  let bundler: Awaited<ReturnType<typeof createViteServer>>;

  /** The code an app gets for the module at `url` and for every module of this package it imports, by URL. */
  const bundledFrom = async (
    url: string,
    known: ReadonlyMap<string, string> = new Map(),
  ): Promise<ReadonlyMap<string, string>> => {
    if (known.has(url)) return known;
    const code = (await bundler.transformRequest(url))?.code ?? '';
    const imported = (await bundler.moduleGraph.getModuleByUrl(url))?.importedModules ?? new Set();
    return [...imported]
      .map((module) => module.url)
      .filter((importedUrl) => importedUrl.startsWith('/dist/'))
      .reduce(
        async (modules, importedUrl) => bundledFrom(importedUrl, await modules),
        Promise.resolve<ReadonlyMap<string, string>>(new Map([...known, [url, code]])),
      );
  };

  beforeAll(async () => {
    bundler = await createViteServer({
      root: packageRoot,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
    });
  });

  afterAll(() => bundler.close());

  it.each(workers)('should have %s recognised as a worker, so the app ships it', async (file) => {
    const page = await bundledFrom(browserUrl);

    expect(page.get(browserUrl)).toContain(recognisedWorker(file));
  });

  it.each(otherEntries)(
    'should have no worker recognised from %s, so an app that proves elsewhere builds without worker settings',
    async (entry) => {
      const page = await bundledFrom(entry);

      expect(page.size).toBeGreaterThan(1);
      expect(startingAWorker(page)).toEqual([]);
    },
  );

  it('should not load a worker script into the page, because it would run there instead of in a worker', async () => {
    const page = await bundledFrom(browserUrl);

    expect([...page.keys()].filter((url) => workerScripts.some((file) => url.startsWith(`/dist/${file}`)))).toEqual([]);
  });

  it.each(workers)(
    'should have %s start no worker itself, because bundlers refuse a worker that leads back to itself',
    async (file) => {
      const worker = await bundledFrom(`/dist/${file}`);

      expect(startingAWorker(worker)).toEqual([]);
    },
  );
});
