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
 * The two private-sync areas of the stand-in UmbraDB, over one constructed chain, with real ledger-9 coins,
 * commitments, nullifiers and trees. One call adds a coin, a spend, a Dust registration or a Dust spend to the chain's
 * next block.
 *
 * ```ts
 * const chain = new StandInChain();
 * const shielded = new StandInShielded(chain);
 * const dust = new StandInDust(chain);
 * const standIn = await startStandIn({ chain, areas: [shielded, dust] });
 * const { platform, asked } = standInPlatform();
 *
 * const coin = shielded.receive(ZswapSecretKeys.fromSeed(seed), { value: 5n });
 * const first = dust.register(DustSecretKey.fromSeed(seed), { value: 1_000_000n });
 * standIn.append();
 * ```
 *
 * - `platform` makes private reads without their cryptography, at their real sizes; `asked` lists every row asked. With
 *   `nodePlatform` the areas cannot be read privately.
 * - `area.tamper` changes a record on its way into an answer; `area.intercept` sees every answer and may give another,
 *   later or never.
 * - `dust.changeParameters` needs `standIn.umbradb.fault('/chain/parameters', { kind: 'edit', edit: dust.editParameters
 *   })`.
 */
export { refusalAnswer, type AreaRequest, type StandInAreaOptions } from './area.js';
export { type DustValues, StandInDust, type StandInDustCoin } from './dust.js';
export { type RowsAsked, standInPlatform } from './private-reads.js';
export { type StandInCoin, StandInShielded } from './shielded.js';
