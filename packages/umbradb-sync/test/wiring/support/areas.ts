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
import type { SyncArea } from '../../../src/umbradb/types.js';
import { manifestOf, refusal, type StandInAnswer, type StandInArea, type StandInChain } from '../../standin/index.js';

type Names = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/**
 * A private-sync area that answers its manifests, of every height from `oldest` on, and nothing private. `set` gives
 * the sizes and roots a height's manifest names from then on.
 */
export class WindowArea implements StandInArea {
  readonly area: SyncArea;
  /** Manifests below it are gone. */
  oldest = 0;
  /** The newest height it has; the chain's while undefined. */
  newest: number | undefined;
  readonly #chain: StandInChain;
  readonly #names: { readonly from: number; readonly names: Names }[] = [];

  constructor(area: SyncArea, chain: StandInChain) {
    this.area = area;
    this.#chain = chain;
  }

  set(from: number, names: Names): void {
    this.#names.push({ from, names });
  }

  generations(): undefined {
    return undefined;
  }

  answer({ path }: { readonly path: string }): StandInAnswer {
    const newest = Math.min(this.newest ?? Number.POSITIVE_INFINITY, this.#chain.last.height);
    const height = path === 'manifest' ? newest : Number(/^(\d+)\/manifest$/.exec(path)?.[1]);
    if (Number.isNaN(height) || height > newest) return refusal(404, 'not-found');
    if (height < this.oldest) return refusal(410, 'height-gone');
    return {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(this.#manifest(height)),
    };
  }

  #manifest(height: number): Record<string, unknown> {
    // Type cast required because: `manifestOf` reads the last block and block 0 of what it is given, no more.
    const until = { last: this.#chain.at(height), blocks: this.#chain.blocks } as StandInChain;
    const manifest = manifestOf(this.area, until);
    const names = this.#names.filter(({ from }) => from <= height).at(-1)?.names ?? {};
    return {
      ...manifest,
      ...Object.fromEntries(
        Object.entries(names).map(([name, fields]) => [name, { ...Object(manifest[name]), ...fields }]),
      ),
    };
  }
}
