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
 * The Midnight Wallet SDK synchronized from an UmbraDB server: `connect`, then `umbraWallet` or `restoreUmbraWallet`
 * for `WalletFacade.init`. This is the build for Node; `index.browser.ts` is the browser's.
 */
import { nodePlatform } from './platform/node.js';
import { connectOn } from './wiring/connect.js';

/**
 * Opens a connection for one wallet, once UmbraDB and the node were checked: that both answer, name one chain and the
 * network asked for, that it is on ledger 9, and that UmbraDB serves all a wallet reads.
 *
 * @throws ConnectError With the code of the first check that failed. Nothing stays open.
 * @throws RangeError For an option that has not its form.
 */
export const connect = connectOn(nodePlatform);

export * from './public.js';
