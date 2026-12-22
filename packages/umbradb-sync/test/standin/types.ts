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
 * The stand-in servers of the tests, all in the test's own process: UmbraDB (HTTP and WebSocket) and the node's
 * JSON-RPC, each on its own loopback port. They serve a constructed chain, and faults a test asks for. The chain is the
 * base; a private-sync area plugs in as `StandInArea`.
 */
import type { SyncArea } from '../../src/umbradb/types.js';

export interface StandInTransaction {
  /** 32 bytes, bare hex. */
  readonly hash: string;
  readonly kind?: 'regular' | 'system';
  readonly outcome?: 'success' | 'partial' | 'failure';
  readonly segments?: readonly { readonly segment: number; readonly success: boolean }[];
  /** Bare hex. */
  readonly identifiers?: readonly string[];
  readonly zswapInputs?: readonly { readonly nullifier: string }[];
  readonly zswapOutputs?: readonly {
    readonly commitment: string;
    readonly position: number;
    readonly contract?: string | null;
  }[];
  readonly created?: readonly StandInUnshielded[];
  readonly spent?: readonly StandInUnshielded[];
}

export interface StandInUnshielded {
  readonly intentHash: string;
  readonly outputNo: number;
  readonly owner: string;
  readonly tokenType: string;
  readonly value: bigint;
  readonly registeredForDustGeneration?: boolean | null;
}

export interface StandInBlock {
  readonly height: number;
  /** Bare hex. */
  readonly hash: string;
  readonly parentHash: string;
  readonly timeMs: number;
  readonly protocolVersion: number;
  readonly transactions: readonly StandInTransaction[];
}

export interface StandInAnswer {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: Uint8Array | string;
}

/** One private-sync area. The server core routes to it and adds nothing of its own to its answers but the view headers. */
export interface StandInArea {
  readonly area: SyncArea;
  /**
   * Everything under `/<area>/`: `path` is what follows, without its leading slash; undefined when it has no such
   * route.
   */
  answer(request: {
    readonly method: string;
    readonly path: string;
    readonly query: URLSearchParams;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly body: Uint8Array;
  }): StandInAnswer | undefined | Promise<StandInAnswer | undefined>;
  /** The value of the `generations` message of a height: `{ height, entries: { name: hex } }`. */
  generations(height: number): unknown;
}
