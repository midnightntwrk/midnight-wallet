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
 * Run in a process of its own by `process-end.test.ts`: connects, runs the unshielded wallet and the lifecycle service
 * until the wallet is synced over the socket, stops them, closes, and must then end.
 */
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { nodePlatform } from '../../src/platform/node.js';
import { connectOn } from '../../src/wiring/connect.js';
import { lifecycleService } from '../../src/wiring/lifecycle/service.js';
import { unshieldedWalletClass } from '../../src/wiring/unshielded/wallet.js';
import { configurationOf, publicKey } from '../unshielded/setup.js';

const [umbradbUrl = '', nodeRpcUrl = ''] = process.argv.slice(2);

const connection = await connectOn(nodePlatform)({
  umbradbUrl,
  nodeRpcUrl,
  networkId: 'undeployed',
  ledger9From: ProtocolVersion.V9NativeForkVersion,
});
const wallet = await unshieldedWalletClass(connection, configurationOf()).walletClass.startWithPublicKey(publicKey);
const lifecycle = await lifecycleService(connection)({}, { clock: { now: () => new Date() } });
await Promise.all([wallet.start(), lifecycle.start()]);
await wallet.waitForSyncedState();
while (!connection.topics.connected) await new Promise((resolve) => setTimeout(resolve, 5));
await Promise.all([wallet.stop(), lifecycle.stop()]);
await connection.close();
await connection.close();
process.stdout.write('closed\n');
