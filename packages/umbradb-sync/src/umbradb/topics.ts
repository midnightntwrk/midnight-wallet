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
import type { Platform, Socket } from '../platform/platform.js';
import type { UnshieldedFrame } from './chain.js';
import { parseSocketMessage, type TopicMessage } from './parse.js';
import { messageOf } from './redact.js';
import type { Timing } from './timing.js';
import type { GenerationMessage, SyncArea, TopicEvent, TopicListener, Topics } from './types.js';

export interface TopicsOptions {
  /** UmbraDB's HTTP address; its socket is at the same place. */
  readonly baseUrl: string;
  readonly platform: Pick<Platform, 'openSocket' | 'monotonic'>;
  readonly timing: Timing;
  readonly log: (line: string) => void;
}

/** A listener with what it asks the server for, and the last height it was told on this socket. */
interface Subscription {
  readonly topic?: string;
  readonly address?: string;
  readonly tell: (event: TopicEvent<TopicMessage>) => void;
  /** Undefined until the server acknowledged the subscription on the socket that is open. */
  last: number | undefined;
}

/**
 * One socket for every topic of a connection. It is opened with the first subscription, and again, with every topic,
 * whenever it closes, brings nothing for `silenceMs`, or brings something it should not. A topic nobody listens to any
 * more stays subscribed until the socket closes: its messages are read by no one.
 */
export const createTopics = (options: TopicsOptions): Topics => new SocketTopics(options);

class SocketTopics implements Topics {
  readonly #options: TopicsOptions;
  readonly #url: string;
  readonly #subscriptions = new Set<Subscription>();
  /** The subscriptions each unanswered `subscribe` was sent for, in the order sent. */
  #unanswered: (readonly Subscription[])[] = [];
  #socket: Socket | undefined;
  #isOpen = false;
  #silence: ReturnType<typeof setTimeout> | undefined;
  #reconnect: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  #lastHeardMs: number | undefined;
  #isClosed = false;

  constructor(options: TopicsOptions) {
    this.#options = options;
    this.#url = options.baseUrl.replace(/^http/, 'ws');
  }

  get connected(): boolean {
    return this.#isOpen && [...this.#subscriptions].some(({ last }) => last !== undefined);
  }

  get lastHeardMs(): number | undefined {
    return this.#lastHeardMs;
  }

  generations(area: SyncArea, listener: TopicListener<GenerationMessage>): () => void {
    const topic = `${area}.generations` as const;
    return this.#subscribe({ topic }, listener, (message) => (message.topic === topic ? message.value : undefined));
  }

  unshieldedChanges(address: string, listener: TopicListener<UnshieldedFrame>): () => void {
    return this.#subscribe({ topic: 'unshielded.changes', address }, listener, (message) =>
      message.topic === 'unshielded.changes' && message.value.address === address ? message.value : undefined,
    );
  }

  heights(listener: TopicListener<never>): () => void {
    return this.#subscribe({}, listener, () => undefined);
  }

  close(): void {
    this.#isClosed = true;
    this.#subscriptions.clear();
    clearTimeout(this.#reconnect);
    this.#drop();
  }

  #subscribe<Message>(
    wanted: { readonly topic?: string; readonly address?: string },
    listener: TopicListener<Message>,
    pick: (message: TopicMessage) => Message | undefined,
  ): () => void {
    const subscription: Subscription = {
      ...wanted,
      last: undefined,
      tell: (event) =>
        listener(
          event.kind === 'frame'
            ? { ...event, messages: event.messages.map(pick).filter((message) => message !== undefined) }
            : event,
        ),
    };
    this.#subscriptions.add(subscription);
    if (this.#isOpen) this.#ask([subscription]);
    else if (this.#socket === undefined && this.#reconnect === undefined) this.#open();
    return () => void this.#subscriptions.delete(subscription);
  }

  /** Sends one `subscribe` for the topics of `subscriptions`: with none it follows heights. */
  #ask(subscriptions: readonly Subscription[]): void {
    // A subscription to the topic replaces the addresses held before, so it always names every one listened to.
    const addresses = [...new Set([...this.#subscriptions].flatMap(({ address }) => address ?? []))];
    const topics = Object.fromEntries(
      subscriptions.flatMap(({ topic, address }) =>
        topic === undefined ? [] : [[topic, address === undefined ? {} : { address: addresses }]],
      ),
    );
    this.#unanswered.push(subscriptions);
    this.#socket?.send(JSON.stringify({ type: 'subscribe', topics }));
  }

  #open(): void {
    if (this.#isClosed) return;
    this.#reconnect = undefined;
    let socket: Socket;
    try {
      socket = this.#options.platform.openSocket(this.#url);
    } catch (error) {
      this.#fail(messageOf(error));
      return;
    }
    this.#socket = socket;
    this.#expectMore();
    socket.onopen = () => {
      this.#isOpen = true;
      this.#ask([...this.#subscriptions]);
    };
    socket.onmessage = ({ data }) => this.#hear(data);
    socket.onclose = () => this.#fail('it closed');
    socket.onerror = () => this.#fail('it failed');
  }

  /** Starts the time within which the next message has to come. */
  #expectMore(): void {
    clearTimeout(this.#silence);
    const { silenceMs } = this.#options.timing;
    this.#silence = setTimeout(() => this.#fail(`nothing came for ${silenceMs} ms`), silenceMs);
  }

  /** Lets the socket go without hearing it again. */
  #drop(): void {
    clearTimeout(this.#silence);
    const socket = this.#socket;
    this.#socket = undefined;
    this.#isOpen = false;
    this.#unanswered = [];
    if (socket === undefined) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    // A socket closed before it opened reports an error, which a missing handler would leave uncaught in some runtimes.
    socket.onerror = () => undefined;
    socket.close();
  }

  #fail(why: string): void {
    this.#drop();
    const { reconnectMs, reconnectMaxMs } = this.#options.timing;
    const waitMs = Math.min(reconnectMs * 2 ** this.#failures, reconnectMaxMs);
    this.#failures = Math.min(this.#failures + 1, 30);
    this.#options.log(`the UmbraDB socket is down, ${why}: opened again in ${waitMs} ms`);
    this.#reconnect = setTimeout(() => this.#open(), waitMs);
    for (const subscription of [...this.#subscriptions]) {
      if (subscription.last === undefined) continue;
      subscription.last = undefined;
      this.#tell(subscription, { kind: 'disconnected' });
    }
  }

  #hear(data: unknown): void {
    let message: ReturnType<typeof parseSocketMessage>;
    try {
      message = parseSocketMessage(typeof data === 'string' ? data : '');
    } catch (error) {
      this.#fail(messageOf(error));
      return;
    }
    if (message.type === 'error') {
      this.#fail(`a subscription was refused (${message.error.code})`);
      return;
    }
    this.#lastHeardMs = this.#options.platform.monotonic();
    this.#expectMore();
    const { height } = message;
    if (message.type === 'subscribed') {
      for (const subscription of this.#unanswered.shift() ?? []) {
        subscription.last = height;
        this.#tell(subscription, { kind: 'connected', height });
      }
      return;
    }
    this.#failures = 0;
    const { messages } = message;
    for (const subscription of [...this.#subscriptions]) {
      const { last } = subscription;
      if (last === undefined || height <= last) continue;
      subscription.last = height;
      if (height > last + 1) this.#tell(subscription, { kind: 'gap', after: last, height });
      this.#tell(subscription, { kind: 'frame', height, messages });
    }
  }

  /** A listener that throws stops neither the socket nor the other listeners. */
  #tell(subscription: Subscription, event: TopicEvent<TopicMessage>): void {
    if (!this.#subscriptions.has(subscription)) return;
    try {
      subscription.tell(event);
    } catch (error) {
      this.#options.log(`a listener of the UmbraDB socket failed: ${messageOf(error)}`);
    }
  }
}
