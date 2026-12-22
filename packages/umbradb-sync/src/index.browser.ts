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
/** The build for browsers of `index.ts`. */
import { browserPlatform } from './platform/browser.js';
import { connectOn } from './wiring/connect.js';
import type { ConnectOptions, UmbraConnection } from './wiring/types.js';

export interface BrowserConnectOptions extends ConnectOptions {
  /** The scan of the first shielded pass on the device's GPU, where the browser has WebGPU. Default true. */
  readonly webGpuScan?: boolean;
}

/**
 * Opens a connection for one wallet, once UmbraDB and the node were checked: that both answer, name one chain and the
 * network asked for, that it is on ledger 9, and that UmbraDB serves all a wallet reads. Both must answer requests of
 * the page's origin (UmbraDB's setting is `apiCorsOrigins`).
 *
 * @throws ConnectError With the code of the first check that failed. Nothing stays open.
 * @throws RangeError For an option that has not its form.
 */
export const connect = ({ webGpuScan = true, ...options }: BrowserConnectOptions): Promise<UmbraConnection> =>
  connectOn(browserPlatform({ webGpuScan, log: (line) => options.onLog?.(line) }))(options);

export { openWalletStore, type WalletStore } from './platform/browser-store.js';
export * from './public.js';
