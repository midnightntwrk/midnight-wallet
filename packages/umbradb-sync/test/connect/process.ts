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
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { StandIn } from '../standin/index.js';

/** Runs a script with the stand-in's two addresses until its process ends by itself, or is ended after 20 s. */
export const endOf = async (
  script: URL,
  { umbradb, node }: StandIn,
): Promise<{
  /** Null when the process had to be ended. */
  readonly code: number | null;
  /** All it printed. */
  readonly said: string;
  /** How long it went on after it printed `closed`. */
  readonly lingeredMs: number;
}> => {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(script), umbradb.url, node.url]);
  const said: string[] = [];
  let closedAt = Number.NaN;
  child.stdout.on('data', (text) => {
    said.push(String(text));
    if (String(text).includes('closed')) closedAt = performance.now();
  });
  child.stderr.on('data', (text) => said.push(String(text)));
  const watchdog = setTimeout(() => child.kill(), 20_000);
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  clearTimeout(watchdog);
  return { code, said: said.join(''), lingeredMs: performance.now() - closedAt };
};
