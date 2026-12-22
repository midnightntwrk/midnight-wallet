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
import { nodePlatform } from '../../src/platform/node.js';
import { createUmbraClient } from '../../src/umbradb/client.js';
import { closable } from '../../src/umbradb/http.js';
import { createMeter } from '../../src/umbradb/meter.js';
import { defaultTiming, type Timing } from '../../src/umbradb/timing.js';
import type { UmbraClient } from '../../src/umbradb/types.js';

/** Waits short enough for a test, long enough for a loaded machine. */
export const quick: Timing = {
  ...defaultTiming,
  requestMs: 2_000,
  requestRetryMs: 10,
  requestRetryMaxMs: 2_000,
  reconnectMs: 20,
  reconnectMaxMs: 100,
  silenceMs: 1_500,
  nodeHeadMs: 50,
};

export const openClient = (
  baseUrl: string,
  timing: Partial<Timing> = {},
): { readonly client: UmbraClient; readonly close: () => void } => {
  const { closed, close } = closable();
  const client = createUmbraClient({
    baseUrl,
    fetch: nodePlatform.fetch,
    monotonic: nodePlatform.monotonic,
    closed,
    meter: createMeter(),
    timing: { ...quick, ...timing },
  });
  return { client, close };
};

/** The error a promise rejects with; the test fails when it resolves. */
export const failureOf = async (promise: Promise<unknown>): Promise<Error> => {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (outcome instanceof Error) return outcome;
  throw new Error('the promise did not reject with an error');
};

export const until = async (isDone: () => boolean, withinMs = 5_000): Promise<void> => {
  const end = performance.now() + withinMs;
  while (!isDone()) {
    if (performance.now() > end) throw new Error('what the test waits for did not come');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
