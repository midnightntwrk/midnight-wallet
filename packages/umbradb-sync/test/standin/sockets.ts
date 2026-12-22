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
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { changesMessage } from './answers.js';
import type { StandInChain } from './chain.js';
import type { StandInArea } from './types.js';

type Filter = Readonly<Record<string, readonly string[]>>;

interface Held {
  readonly topics: Map<string, Filter>;
  /** Whether frames are sent: from a subscription, of heights alone too, until an unsubscription leaves no topic. */
  subscribed: boolean;
}

/** The WebSocket side: topics held by each socket, and one frame for each committed block. */
export class StandInSockets {
  /** Nothing is sent to any socket while true; they stay open. */
  silent = false;
  /** So many of the next frames are left out. */
  skipFrames = 0;
  /** How many blocks behind its own a frame's `generations` messages are, as on UmbraDB, where they come later. */
  generationsBehind = 1;

  readonly #chain: StandInChain;
  readonly #areas: readonly StandInArea[];
  readonly #server = new WebSocketServer({ noServer: true });
  readonly #held = new Map<WebSocket, Held>();
  #opened = 0;

  constructor(chain: StandInChain, areas: readonly StandInArea[]) {
    this.#chain = chain;
    this.#areas = areas;
  }

  /** Sockets opened since the start. */
  get opened(): number {
    return this.#opened;
  }

  /** The topics each open socket holds. */
  get held(): readonly (readonly string[])[] {
    return [...this.#held.values()].map(({ topics }) => [...topics.keys()].sort());
  }

  accept(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.#server.handleUpgrade(request, socket, head, (opened) => {
      this.#opened += 1;
      const held: Held = { topics: new Map(), subscribed: false };
      this.#held.set(opened, held);
      opened.on('close', () => this.#held.delete(opened));
      opened.on('error', () => this.#held.delete(opened));
      // Type cast required because: a text message is one Buffer with the default binaryType of ws.
      opened.on('message', (data) => this.#hear(opened, held, (data as Buffer).toString()));
    });
  }

  /** The frame of a committed block, to every socket that subscribed. */
  announce(height: number): void {
    if (this.skipFrames > 0) {
      this.skipFrames -= 1;
      return;
    }
    const block = this.#chain.at(height);
    for (const [socket, { topics, subscribed }] of this.#held) {
      if (!subscribed) continue;
      const messages = [...topics].flatMap(([topic, filter]) => this.#messages(topic, filter, height));
      this.#send(socket, { type: 'height', height: String(height), hash: `0x${block.hash}`, messages });
    }
  }

  /** Any text, to every socket. */
  sendText(text: string): void {
    for (const socket of this.#held.keys()) socket.send(text);
  }

  cut(): void {
    for (const socket of this.#held.keys()) socket.terminate();
  }

  close(): void {
    this.cut();
    this.#server.close();
  }

  #messages(topic: string, filter: Filter, height: number): readonly object[] {
    if (topic === 'unshielded.changes') {
      return (filter['address'] ?? []).flatMap((address) => {
        const value = changesMessage(this.#chain.at(height), address);
        return value === undefined ? [] : [{ topic, value }];
      });
    }
    const area = this.#areas.find((served) => `${served.area}.generations` === topic);
    const value = height < this.generationsBehind ? undefined : area?.generations(height - this.generationsBehind);
    return value === undefined ? [] : [{ topic, value }];
  }

  #send(socket: WebSocket, message: object): void {
    if (!this.silent) socket.send(JSON.stringify(message));
  }

  #refuse(socket: WebSocket, code: string): void {
    this.#send(socket, { type: 'error', error: { code, message: code } });
  }

  #hear(socket: WebSocket, held: Held, text: string): void {
    // Type cast required because: the messages of the client under test, which a wrong one would fail its test.
    const message = JSON.parse(text) as { type: string; topics: readonly string[] | Record<string, Filter> };
    const named = Array.isArray(message.topics)
      ? message.topics.map((topic: string): [string, Filter] => [topic, {}])
      : Object.entries(message.topics as Record<string, Filter>);
    if (message.type === 'unsubscribe') {
      for (const [topic] of named) held.topics.delete(topic);
      if (held.topics.size === 0) held.subscribed = false;
      this.#send(socket, { type: 'unsubscribed', topics: [...held.topics.keys()] });
      return;
    }
    const known = ['unshielded.changes', ...this.#areas.map(({ area }) => `${area}.generations`)];
    if (named.some(([topic]) => !known.includes(topic))) return this.#refuse(socket, 'not-found');
    if (named.some(([topic, filter]) => topic === 'unshielded.changes' && !filter['address']?.length)) {
      return this.#refuse(socket, 'invalid-request');
    }
    for (const [topic, filter] of named) held.topics.set(topic, filter);
    held.subscribed = true;
    this.#send(socket, {
      type: 'subscribed',
      topics: [...held.topics.keys()],
      height: String(this.#chain.last.height),
    });
  }
}
