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
 * A stand-in UmbraDB (HTTP and WebSocket on one port) and a stand-in node (JSON-RPC on another), in the test's own
 * process, over one constructed chain.
 *
 * ```ts
 * onlyLoopback(); // once at the top of a test file: anything but the stand-in fails the test
 *
 * const standIn = await startStandIn({ areas: [shieldedArea, dustArea] });
 * standIn.append({ transactions: [{ hash: hash32('a'), created: [{ intentHash: hash32('i'), outputNo: 0, … }] }] });
 * standIn.umbradb.url; standIn.node.url;
 * await standIn.close();
 * ```
 *
 * - The chain starts at an empty block 0, on ledger 9, one hour ago. `append` takes any part of a block and fills in the
 *   rest (height, hash, parent, six seconds later), commits it, and sends its frame. Pass a `StandInChain` of your own
 *   to build blocks before the servers start, or to give it to a private-sync area.
 * - A private-sync area (`StandInArea`) answers everything below `/shielded/` or `/dust/`; an area not given is not
 *   served (404). The frame of block N carries the area's `generations(N - 1)`, because UmbraDB sends them later than
 *   the block: set `umbradb.sockets.generationsBehind` to 0 for the same frame. `manifestArea(area, chain)` serves an
 *   area's manifests alone, which is what `connect` reads.
 * - `umbradb.fault(path, fault, times?)` and `node.fault(rpcMethod, fault, times?)` make answers go wrong (`Fault`); both
 *   give a function that ends it. `umbradb.down()` and `node.down()` take a server away until `up()`.
 * - `umbradb.sockets`: `cut()`, `silent`, `skipFrames`, `sendText(text)`; `opened` and `held` tell what clients did.
 * - `umbradb.requests` holds every request with the ones still open when it came; `node.calls` every RPC method.
 * - `umbradb.limits` cuts answers into smaller parts. `node.finalizedHeight` (past the chain's end too) and
 *   `node.chainName` may be set.
 */
import { type NewBlock, StandInChain } from './chain.js';
import { StandInNode } from './node.js';
import type { StandInArea, StandInBlock } from './types.js';
import { StandInUmbraDb } from './umbradb.js';

export { hash32, NIGHT, type NewBlock, StandInChain } from './chain.js';
export { refusal } from './answers.js';
export type { Fault } from './faults.js';
export { onlyLoopback } from './guard.js';
export { DUST_ERA, manifestArea, manifestOf } from './manifests.js';
export type { StandInNode } from './node.js';
export type * from './types.js';
export type { StandInRequest, StandInUmbraDb } from './umbradb.js';

export interface StandIn {
  readonly umbradb: StandInUmbraDb;
  readonly node: StandInNode;
  /** Commits a block at both, and sends its frame. */
  append(block?: NewBlock): StandInBlock;
  close(): Promise<void>;
}

export const startStandIn = async (
  options: { readonly chain?: StandInChain; readonly areas?: readonly StandInArea[] } = {},
): Promise<StandIn> => {
  const chain = options.chain ?? new StandInChain();
  const umbradb = new StandInUmbraDb(chain, options.areas ?? []);
  const node = new StandInNode(chain);
  await Promise.all([umbradb.up(), node.up()]);
  return {
    umbradb,
    node,
    append: (block) => umbradb.append(block),
    close: async () => void (await Promise.all([umbradb.close(), node.close()])),
  };
};
