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
/** What the wiring layer's parts share: the options, the open connection, and the errors of `connect`. */
import type { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import type { Platform } from '../platform/platform.js';
import type { PassReport, PortContext, PrivacyBlocks } from '../ports/types.js';
import type { PrivateCallReport } from '../private/types.js';
import type { ChainHead } from '../umbradb/chain.js';
import type { Timing } from '../umbradb/timing.js';
import type { BlockFollower, RequestRecord, Topics, UmbraClient } from '../umbradb/types.js';

export interface ConnectOptions {
  /** UmbraDB's module API, for example `http://127.0.0.1:10620`. */
  readonly umbradbUrl: string;
  /** The Midnight node's JSON-RPC address over HTTP. */
  readonly nodeRpcUrl: string;
  /** The SDK's network id: `preprod`, `preview`, `mainnet`, `undeployed`, … */
  readonly networkId: string;
  /** The protocol version ledger 9 starts at: the configuration's `forks.v9`. Default the facade's own. */
  readonly ledger9From?: ProtocolVersion.ProtocolVersion;
  /** Scan threads of a first shielded pass. Default 8. */
  readonly threads?: number;
  /** `"<blocks> <spread>"`. Default `"0 0"`: a read follows its match at once. */
  readonly privacyBlocks?: string;
  /** Before a failed pass is tried again, and after one that left something unsettled. Default 30. */
  readonly retrySeconds?: number;
  /** Reads Dust before the held state stops covering a new transaction. Default false. */
  readonly dustAutoRead?: boolean;
  /** How far behind the node's finalized head a part may be and read synced. Default 5. */
  readonly maxBehindBlocks?: number;
  /** Finds the transaction of each movement seen while the wallet runs. Default true. */
  readonly history?: boolean;
  /** Also writes entries for movements from before the first pass. Default false. */
  readonly historyBeforeSession?: boolean;
  /**
   * False for a wallet of NIGHT and Dust alone: it holds no shielded coin, asks UmbraDB nothing shielded, and is
   * neither saved nor restored. Default true.
   */
  readonly shielded?: boolean;
  /** Every HTTP request goes through it: for a call log. */
  readonly fetch?: typeof fetch;
  readonly onRequest?: (request: RequestRecord) => void;
  readonly onPrivateCall?: (call: PrivateCallReport) => void;
  readonly onPass?: (pass: PassReport) => void;
  readonly onLog?: (line: string) => void;
}

export interface ResolvedOptions {
  readonly umbradbUrl: string;
  readonly nodeRpcUrl: string;
  readonly networkId: string;
  readonly ledger9From: ProtocolVersion.ProtocolVersion;
  readonly threads: number;
  readonly privacyBlocks: PrivacyBlocks;
  readonly retrySeconds: number;
  readonly dustAutoRead: boolean;
  readonly maxBehindBlocks: number;
  readonly history: boolean;
  readonly historyBeforeSession: boolean;
  readonly shielded: boolean;
}

export type ConnectErrorCode =
  'umbradb-unreachable' | 'module-not-served' | 'wrong-chain' | 'before-ledger-9' | 'node-unreachable' | 'bad-response';

/** `connect` refused, or an open connection ended for a reason that needs a new one. */
export class ConnectError extends Error {
  override readonly name = 'ConnectError';
  readonly code: ConnectErrorCode;
  constructor(code: ConnectErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

export interface NodeHead {
  readonly height: number;
  readonly hash: string;
}

/** The node, for its finalized head only: transactions are submitted by the SDK. */
export interface NodeReader {
  /** The finalized head, read at most once every `nodeHeadMs`; a failure is given to every caller that waits. */
  finalized(): Promise<NodeHead>;
}

/** An open connection: every check of `connect` passed. One a wallet. */
export interface UmbraConnection {
  readonly options: ResolvedOptions;
  readonly platform: Platform;
  readonly timing: Timing;
  readonly client: UmbraClient;
  readonly topics: Topics;
  /** Driven by the connection: every height a frame names is read, from UmbraDB's head at `connect` on. */
  readonly blocks: BlockFollower;
  readonly node: NodeReader;
  /** Block 0's hash, bare hex, the same at UmbraDB and the node. */
  readonly genesis: string;
  /** UmbraDB's head when `connect` ran. */
  readonly head: ChainHead;
  readonly protocolVersion: ProtocolVersion.ProtocolVersion;
  /** The first height of the Dust era. */
  readonly eraFirstHeight: number;
  readonly globalTtlSeconds: number;
  readonly shieldedRootTtlSeconds: number;
  /** What a port takes of this connection. */
  readonly port: PortContext;
  readonly log: (line: string) => void;
  /** Set once the connection ended by itself: the chain, the protocol version or the Dust era changed. */
  readonly ended: ConnectError | undefined;
  /** Ends the connection for such a reason: every part reads disconnected, and the wallet is built again. */
  end(error: ConnectError): void;
  onEnd(listener: (error: ConnectError) => void): () => void;
  /** Runs `release` on `close`, before the connection's own parts stop. */
  onClose(release: () => Promise<void> | void): void;
  /** Stops every thread, socket and timer. Safe to call twice. */
  close(): Promise<void>;
}
