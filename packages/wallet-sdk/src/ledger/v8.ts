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
 * Ledger-v8, for an application that builds its own transactions.
 *
 * @remarks
 *   The version a chain is on below `forks.v9` — mainnet included, until the v9 fork happens. An application authoring
 *   transactions for a chain that has not yet crossed it imports this one, and seals what it built with
 *   `WalletTransaction.adopt('Unproven', tx, version)` at a version below `forks.v9`.
 *
 *   Named for the ledger version rather than for a variant ordinal, so the import line says which rules the bytes follow.
 *   See {@link ../ledger/v9} for ledger-v9 and for what authoring costs an application in general, and
 *   {@link ../ledger/v10} for ledger-v10; the choice between them is a property of the chain, and an application that
 *   spans a protocol boundary reads the protocol version from the wallet's state and authors accordingly.
 *
 *   Deliberately not part of the root barrel: this is WebAssembly, and an application that only carries transactions
 *   should not pay for a ledger it never names.
 * @example
 *   ```typescript
 *   import * as ledger from '@midnightntwrk/wallet-sdk/ledger/v8';
 *   import { WalletTransaction } from '@midnightntwrk/wallet-sdk';
 *
 *   const authored = ledger.Transaction.fromParts(networkId, undefined, undefined, intent);
 *   const handle = WalletTransaction.adopt('Unproven', authored, state.activeProtocolVersion);
 *   ```;
 */
export * from '@midnightntwrk/ledger-v8';
