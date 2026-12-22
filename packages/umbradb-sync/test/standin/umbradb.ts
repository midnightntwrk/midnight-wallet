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
import { publicAnswer, refusal, type Limits } from './answers.js';
import type { NewBlock, StandInChain } from './chain.js';
import { type Fault, Faults, send } from './faults.js';
import { allowedPorts } from './guard.js';
import { StandInSockets } from './sockets.js';
import type { StandInAnswer, StandInArea, StandInBlock } from './types.js';

/** A request as it reached the server. */
export interface StandInRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly bodyBytes: number;
  /** The requests still unanswered when this one came. */
  readonly alongside: readonly StandInRequest[];
}

const bodyOf = async (request: IncomingMessage): Promise<Uint8Array> => {
  const chunks: Buffer[] = [];
  // Type cast required because: an IncomingMessage without an encoding yields Buffers.
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
};

/** The stand-in UmbraDB: every route and topic the package uses, over one chain. */
export class StandInUmbraDb {
  readonly chain: StandInChain;
  readonly sockets: StandInSockets;
  readonly limits: Limits = { rangeHeights: 1_000, pageRows: 1_000 };
  /** Every request, in the order it came. */
  readonly requests: StandInRequest[] = [];

  readonly #areas: readonly StandInArea[];
  readonly #faults = new Faults();
  readonly #server: Server;
  readonly #connections = new Set<Socket>();
  readonly #open = new Set<StandInRequest>();
  #port = 0;

  constructor(chain: StandInChain, areas: readonly StandInArea[]) {
    this.chain = chain;
    this.#areas = areas;
    this.sockets = new StandInSockets(chain, areas);
    this.#server = createServer((request, response) => void this.#serve(request, response));
    this.#server.on('upgrade', (request, socket, head) => this.sockets.accept(request, socket, head));
    this.#server.on('connection', (socket: Socket) => {
      this.#connections.add(socket);
      socket.on('close', () => this.#connections.delete(socket));
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  /** Commits a block and sends its frame. */
  append(block?: NewBlock): StandInBlock {
    const committed = this.chain.append(block);
    this.sockets.announce(committed.height);
    return committed;
  }

  /** Plans a fault for the next `times` answers of a path. @returns A function that ends it. */
  fault(path: string | RegExp, fault: Fault, times = Infinity): () => void {
    return this.#faults.plan(path, fault, times);
  }

  /** The requests of one path. */
  requestsOf(path: string | RegExp): readonly StandInRequest[] {
    return this.requests.filter((request) =>
      typeof path === 'string' ? request.path === path : path.test(request.path),
    );
  }

  /** The server is gone: connections and sockets are cut, new ones refused, until `up`. */
  async down(): Promise<void> {
    const closed = new Promise((resolve) => this.#server.close(resolve));
    this.sockets.cut();
    for (const connection of this.#connections) connection.destroy();
    await closed;
  }

  async up(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(this.#port, '127.0.0.1', resolve));
    // Type cast required because: a server listening on a TCP port has an AddressInfo.
    this.#port = (this.#server.address() as AddressInfo).port;
    allowedPorts.add(this.#port);
  }

  async close(): Promise<void> {
    this.sockets.close();
    if (this.#server.listening) await this.down();
  }

  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.url);
    // Type cast required because: only `set-cookie` is a list, and nothing here sends it.
    const headers = request.headers as Record<string, string | undefined>;
    const method = request.method ?? 'GET';
    const alongside = [...this.#open];
    const body = await bodyOf(request).catch(() => new Uint8Array());
    const seen = { method, path: url.pathname, query: url.searchParams, headers, bodyBytes: body.length, alongside };
    this.requests.push(seen);
    this.#open.add(seen);
    response.on('close', () => this.#open.delete(seen));
    const answer = await this.#answer(method, url, headers, body);
    await send(response, this.#withView(answer), this.#faults.take(url.pathname));
  }

  #withView(answer: StandInAnswer): StandInAnswer {
    const { last } = this.chain;
    return {
      ...answer,
      headers: {
        'cache-control': 'no-store',
        'x-umbra-view': 'finalized',
        'x-umbra-height': String(last.height),
        'x-umbra-hash': `0x${last.hash}`,
        'x-umbra-version': '0.20.0',
        ...answer.headers,
      },
    };
  }

  async #answer(
    method: string,
    url: URL,
    headers: Readonly<Record<string, string | undefined>>,
    body: Uint8Array,
  ): Promise<StandInAnswer> {
    const area = this.#areas.find((served) => url.pathname.startsWith(`/${served.area}/`));
    const answer =
      area === undefined
        ? method === 'GET' && publicAnswer(this.chain, url.pathname, url.searchParams, this.limits)
        : await area.answer({
            method,
            path: url.pathname.slice(area.area.length + 2),
            query: url.searchParams,
            headers,
            body,
          });
    return answer || refusal(404, 'not-found');
  }
}
