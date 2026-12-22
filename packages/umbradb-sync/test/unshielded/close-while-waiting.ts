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
 * Run in a process of its own by `retries.test.ts`: starts the updates of a wallet whose first read fails, closes the
 * connection during the wait of a minute before the next one, and must then end, though nobody stopped the updates.
 */
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { CoreWallet } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { Effect, Stream } from 'effect';
import { nodePlatform } from '../../src/platform/node.js';
import { connectOn } from '../../src/wiring/connect.js';
import { makeUnshieldedSync } from '../../src/wiring/unshielded/sync.js';
import { quick } from '../umbradb/setup.js';
import { publicKey } from './setup.js';

const [umbradbUrl = '', nodeRpcUrl = ''] = process.argv.slice(2);

const waits = Promise.withResolvers<void>();
const timing = { ...quick, requestRetryMs: 60_000, requestRetryMaxMs: 10, reconnectMaxMs: 60_000 };
const connection = await connectOn(
  nodePlatform,
  timing,
)({
  umbradbUrl,
  nodeRpcUrl,
  networkId: 'undeployed',
  ledger9From: ProtocolVersion.V9NativeForkVersion,
  onLog: (line) => {
    if (line.startsWith('the unshielded changes were not read, again in 60000 ms')) waits.resolve();
  },
});
const wallet = CoreWallet.init(publicKey, 'undeployed');
const sync = makeUnshieldedSync(connection, false);
Effect.runFork(Effect.scoped(Stream.runDrain(sync.updates(wallet))));
Effect.runFork(Effect.scoped(Stream.runDrain(sync.livenessUpdates(wallet))));
await waits.promise;
await connection.close();
process.stdout.write('closed\n');
