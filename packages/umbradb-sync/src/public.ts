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
/** What both builds give besides `connect`. */
export type { PassReason, PassReport } from './ports/types.js';
export type { PrivateCallReport } from './private/types.js';
export type { Disclosure, MeterTotals, RequestRecord } from './umbradb/types.js';
export { type BlockData, BlockNotHeldError } from './wiring/block-data.js';
export { DustTooOldError, TtlNotCoveredError } from './wiring/dust/dating.js';
export { indexerPlaceholder } from './wiring/placeholder.js';
export { EnvelopeError, type EnvelopeRefusal } from './wiring/save/envelope.js';
export { PlainSnapshotError } from './wiring/save/plain-snapshots.js';
export { PassFailedError } from './wiring/shielded/pass-waiters.js';
export { ShieldedRootTooOldError } from './wiring/shielded/spend-root.js';
export { NothingToSaveError } from './wiring/shielded/wallet.js';
export {
  ConnectError,
  type ConnectErrorCode,
  type ConnectOptions,
  type NodeHead,
  type ResolvedOptions,
  type UmbraConnection,
} from './wiring/types.js';
export { type RestoredUmbraWallet, restoreUmbraWallet, type UmbraWallet, umbraWallet } from './wiring/wallet.js';
