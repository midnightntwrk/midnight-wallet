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
 * A shielded spend is proved against the root of the wallet's state, and the chain takes a root for `shieldedRootTtl`.
 * A wallet whose last pass is older than that reads again before it spends.
 */
import { Data } from 'effect';
import type { HeldBlock } from '../block-data.js';
import type { UmbraConnection } from '../types.js';

/** The chain refuses the root of the wallet's shielded coins before the transaction's TTL ends. Nothing is reserved. */
export class ShieldedRootTooOldError extends Data.TaggedError('UmbraDb.ShieldedRootTooOld')<{
  readonly message: string;
}> {}

interface RootParts {
  readonly connection: Pick<UmbraConnection, 'platform' | 'shieldedRootTtlSeconds'>;
  readonly held: () => HeldBlock | undefined;
  /** Resolves once the wallet holds a pass above the height. */
  readonly passAbove: (height: number) => Promise<void>;
}

/** Runs before a spend that may be included until `ttl`. */
export const coverRoot =
  ({ connection, held, passAbove }: RootParts) =>
  async (ttl: Date | undefined): Promise<void> => {
    const until = ttl?.getTime() ?? connection.platform.now();
    const acceptedUntil = ({ timeMs }: HeldBlock): number => timeMs + connection.shieldedRootTtlSeconds * 1000;
    const block = held();
    if (block === undefined || acceptedUntil(block) >= until) return;
    await passAbove(block.height);
    const newest = held() ?? block;
    if (acceptedUntil(newest) >= until) return;
    throw new ShieldedRootTooOldError({
      message:
        `the wallet's shielded coins are of ${iso(newest.timeMs)}, whose root the chain accepts until ` +
        `${iso(acceptedUntil(newest))}, and the transaction is valid until ${iso(until)}: give it an earlier TTL`,
    });
  };

const iso = (timeMs: number): string => new Date(timeMs).toISOString();
