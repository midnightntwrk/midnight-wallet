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
import { expect, it } from 'vitest';
import { manifestArea, onlyLoopback, StandInChain, startStandIn } from '../standin/index.js';
import { endOf } from './process.js';

onlyLoopback();

it('a process that ran a wallet, stopped it and closed the connection ends by itself', async () => {
  const chain = new StandInChain();
  const standIn = await startStandIn({ chain, areas: [manifestArea('shielded', chain), manifestArea('dust', chain)] });
  const { code, said, lingeredMs } = await endOf(new URL('./start-and-close.ts', import.meta.url), standIn);
  await standIn.close();

  expect(code, said).toBe(0);
  // Nothing of the connection keeps the process: not the retry, silence and request timers, nor a pooled connection.
  expect(lingeredMs).toBeLessThan(2_000);
});
