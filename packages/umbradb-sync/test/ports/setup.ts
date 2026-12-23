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
import type { SavedArea } from '../../src/private/types.js';
import { openDustPort, openShieldedPort } from '../../src/ports/index.js';
import type { DustPort, PortContext, ShieldedPort } from '../../src/ports/types.js';
import { createTopics } from '../../src/umbradb/topics.js';
import { dustKey, later, openWorld, type World, zswapKeys } from '../private/setup.js';

export interface PortWorld extends World {
  readonly ports: PortContext;
  openShieldedPort(saved?: SavedArea): Promise<ShieldedPort>;
  openDustPort(saved?: SavedArea): Promise<DustPort>;
}

/** Long enough for everything a frame sets off on the device, and for a private call that should not be made. */
export const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A world with topics, whose ports read after a match at once and retry after 50 ms unless told otherwise. */
export const openPorts = async (
  over: Partial<
    Pick<PortContext, 'privacyBlocks' | 'retrySeconds' | 'dustAutoRead' | 'onChainChanged' | 'onLog' | 'onPass'>
  > = {},
  options: Parameters<typeof openWorld>[0] = {},
): Promise<PortWorld> => {
  const world = await openWorld(options);
  const { platform, timing } = world.context;
  const topics = createTopics({ baseUrl: world.standIn.umbradb.url, platform, timing, log: () => undefined });
  later(() => Promise.resolve(topics.close()));
  const ports: PortContext = {
    ...world.context,
    topics,
    privacyBlocks: { blocks: 0, spread: 0 },
    retrySeconds: 0.05,
    dustAutoRead: false,
    ...over,
  };
  const closing = <Port extends { close(): Promise<void> }>(port: Port): Port => {
    later(() => port.close());
    return port;
  };
  return {
    ...world,
    ports,
    openShieldedPort: async (saved) => closing(await openShieldedPort(ports, zswapKeys(), saved)),
    openDustPort: async (saved) => closing(await openDustPort(ports, dustKey(), saved)),
  };
};
