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
import type { StandInBlock } from '../../standin/index.js';
import { until } from '../../umbradb/setup.js';
import { OTHER } from '../../unshielded/setup.js';
import { type RunningDust, startDust } from './wallets.js';
import { startWorld, type World } from './world.js';

export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;

/** NIGHT that generates far more Dust in an hour than a fee takes. */
export const PLENTY = 1_000_000_000_000n;

export interface Paying {
  readonly world: World;
  readonly part: RunningDust;
  /** The block of the pass the wallet holds. */
  readonly block: StandInBlock;
}

/** Appends an empty block so long after the last one. */
export const later = ({ standIn, chain }: World, ms: number): StandInBlock =>
  standIn.append({ timeMs: chain.last.timeMs + ms });

/**
 * A Dust wallet in step, with the Dust of `nights` NIGHT outputs that are an hour old at the block of its pass, or as
 * old as `ageMs` says.
 */
export const payingWallet = async (
  given: Parameters<typeof startWorld>[0] & {
    readonly nights?: number;
    readonly ageMs?: number;
    /** Of each NIGHT output. */
    readonly value?: bigint;
    readonly start?: (world: World) => Promise<RunningDust>;
  } = {},
): Promise<Paying> => {
  const world = await startWorld(given);
  const part = await (given.start ?? startDust)(world);
  const block = later(world, MINUTE_MS);
  Array.from({ length: given.nights ?? 1 }, (_, index) =>
    part.ledger.night(`night ${index}`, given.value ?? PLENTY, block.timeMs - (given.ageMs ?? HOUR_MS), OTHER),
  );
  world.areas.dust.set(block.height, part.ledger.names());
  part.port.give(part.ledger.pass(block));
  await until(part.isSynced);
  return { world, part, block };
};
