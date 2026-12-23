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
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { hash32, type StandInChain } from './chain.js';
import { type Fault, Faults, send } from './faults.js';
import { allowedPorts } from './guard.js';
import type { StandInBlock } from './types.js';

interface Call {
  readonly id: number;
  readonly method: string;
  readonly params?: readonly unknown[];
}

/** The stand-in node: the four JSON-RPC methods the package reads, over the same chain. */
export class StandInNode {
  /** The answer of `system_chain`. */
  chainName = 'Midnight Undeployed';
  /** The finalized height; the chain's last block while undefined. */
  finalizedHeight: number | undefined;
  /** Every call, by method, in the order it came. */
  readonly calls: string[] = [];

  readonly #chain: StandInChain;
  /** Every block given as the finalized one: its header can be asked for after `finalizedHeight` moved on. */
  readonly #named = new Map<string, StandInBlock>();
  readonly #faults = new Faults();
  readonly #server: Server;
  readonly #connections = new Set<Socket>();
  #port = 0;

  constructor(chain: StandInChain) {
    this.#chain = chain;
    this.#server = createServer((request, response) => void this.#serve(request, response));
    this.#server.on('connection', (socket: Socket) => {
      this.#connections.add(socket);
      socket.on('close', () => this.#connections.delete(socket));
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  /** Plans a fault for the next `times` answers of an RPC method. @returns A function that ends it. */
  fault(method: string | RegExp, fault: Fault, times = Infinity): () => void {
    return this.#faults.plan(method, fault, times);
  }

  async up(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(this.#port, '127.0.0.1', resolve));
    // Type cast required because: a server listening on a TCP port has an AddressInfo.
    this.#port = (this.#server.address() as AddressInfo).port;
    allowedPorts.add(this.#port);
  }

  async down(): Promise<void> {
    const closed = new Promise((resolve) => this.#server.close(resolve));
    for (const connection of this.#connections) connection.destroy();
    await closed;
  }

  async close(): Promise<void> {
    if (this.#server.listening) await this.down();
  }

  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    // Type cast required because: an IncomingMessage without an encoding yields Buffers.
    for await (const chunk of request) chunks.push(chunk as Buffer);
    // Type cast required because: the call of the client under test, which a wrong one would fail its test.
    const call = JSON.parse(Buffer.concat(chunks).toString()) as Call;
    this.calls.push(call.method);
    const body = JSON.stringify({ jsonrpc: '2.0', id: call.id, ...this.#result(call) });
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    await send(response, { status: 200, headers, body }, this.#faults.take(call.method));
  }

  #result({ method, params = [] }: Call): object {
    const { last, blocks } = this.#chain;
    const height = this.finalizedHeight ?? last.height;
    // A node ahead of UmbraDB: its blocks follow the chain's last.
    const finalized = blocks[height] ?? { ...last, height, hash: hash32(`block ${height}`) };
    switch (method) {
      case 'system_chain':
        return { result: this.chainName };
      case 'chain_getFinalizedHead':
        this.#named.set(finalized.hash, finalized);
        return { result: `0x${finalized.hash}` };
      case 'chain_getBlockHash': {
        const block = blocks[Number(params[0] ?? height)];
        return { result: block === undefined ? null : `0x${block.hash}` };
      }
      case 'chain_getHeader': {
        const named = params[0] ?? `0x${finalized.hash}`;
        const block = [...blocks, ...this.#named.values(), finalized].find(({ hash }) => `0x${hash}` === named);
        const zeros = `0x${'00'.repeat(32)}`;
        return {
          result:
            block === undefined
              ? null
              : {
                  parentHash: `0x${block.parentHash}`,
                  number: `0x${block.height.toString(16)}`,
                  stateRoot: zeros,
                  extrinsicsRoot: zeros,
                  digest: { logs: [] },
                },
        };
      }
      default:
        return { error: { code: -32_601, message: 'Method not found' } };
    }
  }
}
