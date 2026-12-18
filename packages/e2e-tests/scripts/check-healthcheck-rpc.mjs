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
import { NETWORK_PRESETS } from '@midnightntwrk/wallet-sdk-testkit/core';

const { nodeUrl } = NETWORK_PRESETS[process.env.NETWORK];
const socket = new WebSocket(nodeUrl);
const pending = new Set(['finalized head', 'runtime version notification']);

console.log(`Checking ${new URL(nodeUrl).hostname} from the healthcheck runner at ${new Date().toISOString()}`);
const deadline = setTimeout(() => {
  console.error(`Timed out waiting for ${[...pending].join(', ')}`);
  process.exit(1);
}, 15_000);

socket.onopen = () => {
  console.log('WebSocket connected');
  for (const [id, method] of [
    [1, 'chain_getFinalizedHead'],
    [2, 'state_subscribeRuntimeVersion'],
  ]) {
    socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: [] }));
  }
};

socket.onmessage = ({ data }) => {
  const reply = JSON.parse(data);
  if (reply.error) {
    console.error(`RPC request ${reply.id} returned error ${reply.error.code}`);
    socket.close();
    return;
  }
  if (reply.id === 1 && /^0x[0-9a-f]{64}$/i.test(reply.result)) {
    console.log(`Finalized head ${reply.result}`);
    pending.delete('finalized head');
  }
  if (reply.method === 'state_runtimeVersion' && Number.isInteger(reply.params?.result?.specVersion)) {
    console.log(`Runtime version notification received, specVersion ${reply.params.result.specVersion}`);
    pending.delete('runtime version notification');
  }
  if (!pending.size) socket.close();
};

socket.onerror = () => console.error('WebSocket transport error');
socket.onclose = ({ code }) => {
  clearTimeout(deadline);
  if (pending.size) {
    console.error(`WebSocket closed (${code}) before receiving ${[...pending].join(', ')}`);
    process.exitCode = 1;
  }
};
