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
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import type { Platform } from '../platform/platform.js';
import type { PortContext } from '../ports/types.js';
import { createBlockFollower } from '../umbradb/block-follower.js';
import type { ChainHead, ChainParameters } from '../umbradb/chain.js';
import { messageOf } from '../umbradb/redact.js';
import type { Timing } from '../umbradb/timing.js';
import { createTopics } from '../umbradb/topics.js';
import type { BlockFollower, TopicEvent, Topics, UmbraClient } from '../umbradb/types.js';
import { ConnectError, type NodeReader, type ResolvedOptions, type UmbraConnection } from './types.js';

/** What `connect` found, all of it checked. */
export interface Opened {
  readonly options: ResolvedOptions;
  readonly platform: Platform;
  readonly timing: Timing;
  readonly client: UmbraClient;
  readonly node: NodeReader;
  readonly genesis: string;
  readonly head: ChainHead;
  readonly eraFirstHeight: number;
  readonly parameters: ChainParameters;
  readonly onPrivateCall: PortContext['onPrivateCall'];
  readonly onPass: PortContext['onPass'];
  readonly log: (line: string) => void;
  /** Fails every request from now on, with the reason. */
  readonly stopRequests: (reason?: Error) => void;
}

/** The state of an open connection: whether it ended or closed, and what is released then. */
export class OpenConnection implements UmbraConnection {
  readonly options: ResolvedOptions;
  readonly platform: Platform;
  readonly timing: Timing;
  readonly client: UmbraClient;
  readonly topics: Topics;
  readonly blocks: BlockFollower;
  readonly node: NodeReader;
  readonly genesis: string;
  readonly head: ChainHead;
  readonly protocolVersion: ProtocolVersion.ProtocolVersion;
  readonly eraFirstHeight: number;
  readonly globalTtlSeconds: number;
  readonly shieldedRootTtlSeconds: number;
  readonly port: PortContext;
  readonly log: (line: string) => void;

  readonly #stopRequests: (reason?: Error) => void;
  readonly #endListeners = new Set<(error: ConnectError) => void>();
  readonly #releases: (() => Promise<void> | void)[] = [];
  #wasConnected = false;
  #ended: ConnectError | undefined;
  #closing: Promise<void> | undefined;

  constructor(opened: Opened) {
    const { options, platform, timing, client, genesis, head, log } = opened;
    this.options = options;
    this.platform = platform;
    this.timing = timing;
    this.client = client;
    this.node = opened.node;
    this.genesis = genesis;
    this.head = head;
    this.protocolVersion = ProtocolVersion.ProtocolVersion(BigInt(head.protocolVersion));
    this.eraFirstHeight = opened.eraFirstHeight;
    this.globalTtlSeconds = opened.parameters.globalTtlSeconds;
    this.shieldedRootTtlSeconds = opened.parameters.shieldedRootTtlSeconds;
    this.log = log;
    this.#stopRequests = opened.stopRequests;
    this.topics = createTopics({ baseUrl: client.baseUrl, platform, timing, log });
    this.blocks = createBlockFollower({ client, from: head.height, log });
    this.port = {
      platform,
      client,
      timing,
      genesis,
      threads: options.threads,
      onPrivateCall: opened.onPrivateCall,
      onPass: opened.onPass,
      onLog: log,
      topics: this.topics,
      privacyBlocks: options.privacyBlocks,
      retrySeconds: options.retrySeconds,
      dustAutoRead: options.dustAutoRead,
      onChainChanged: () => {
        this.end(new ConnectError('wrong-chain', 'UmbraDB serves another chain now: connect again'));
      },
    };
    this.blocks.onBlock((block) => this.#expectProtocolVersion(block.protocolVersion));
  }

  /** Reads the head's block and, from then on, every block a frame names. */
  async follow(): Promise<void> {
    await this.blocks.readTo(this.head.height);
    this.topics.heights((event) => this.#onHeight(event));
  }

  get ended(): ConnectError | undefined {
    return this.#ended;
  }

  end(error: ConnectError): void {
    if (this.#ended !== undefined || this.#closing !== undefined) return;
    this.#ended = error;
    this.log(`the connection ended: ${messageOf(error)}`);
    this.#stop(error);
    for (const listener of [...this.#endListeners]) this.#guarded(() => listener(error));
    this.#endListeners.clear();
  }

  onEnd(listener: (error: ConnectError) => void): () => void {
    this.#endListeners.add(listener);
    return () => void this.#endListeners.delete(listener);
  }

  onClose(release: () => Promise<void> | void): void {
    this.#releases.push(release);
  }

  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    const released = await Promise.allSettled(this.#releases.map(async (release) => release()));
    for (const outcome of released) {
      if (outcome.status === 'rejected') this.log(`a part did not close: ${messageOf(outcome.reason)}`);
    }
    this.#stop();
    this.#endListeners.clear();
  }

  #stop(reason?: Error): void {
    this.topics.close();
    this.blocks.close();
    this.#stopRequests(reason);
  }

  #guarded(call: () => void): void {
    try {
      call();
    } catch (error) {
      this.log(`a listener of the connection failed: ${messageOf(error)}`);
    }
  }

  #onHeight(event: TopicEvent<never>): void {
    if (event.kind !== 'connected' && event.kind !== 'frame') return;
    if (event.kind === 'connected' && this.#wasConnected) void this.#expectGenesis();
    this.#wasConnected = true;
    // A failed read is asked again with the next frame.
    this.blocks.readTo(event.height).catch((error: unknown) => {
      if (this.#ended === undefined && this.#closing === undefined) {
        this.log(`the blocks up to ${event.height} were not read: ${messageOf(error)}`);
      }
    });
  }

  #expectProtocolVersion(version: number): void {
    if (version === this.head.protocolVersion) return;
    this.end(new ConnectError('wrong-chain', `the protocol version is ${version} now: connect again`));
  }

  /** A server that was away may come back with another chain, as a local one that was started again does. */
  async #expectGenesis(): Promise<void> {
    const block = await this.client.block(0, 'nothing').catch(() => undefined);
    if (block !== undefined) this.expectChain(block.hash, this.eraFirstHeight);
  }

  /** Ends the connection when `genesis` or the Dust era is not the one it was opened on. */
  expectChain(genesis: string, eraFirstHeight: number | undefined): void {
    if (genesis !== this.genesis) {
      this.end(new ConnectError('wrong-chain', 'UmbraDB serves another chain now: connect again'));
    } else if (eraFirstHeight !== undefined && eraFirstHeight !== this.eraFirstHeight) {
      this.end(new ConnectError('wrong-chain', `the Dust era begins at ${eraFirstHeight} now: connect again`));
    }
  }
}
