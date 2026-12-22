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
import { z } from 'zod';
import { UmbraAnswerError } from '../umbradb/errors.js';
import type { HttpClient } from '../umbradb/http.js';
import type { Timing } from '../umbradb/timing.js';
import type { NodeHead, NodeReader } from './types.js';

/** The networks a Midnight node names after the SDK's network id. Any other id is a chain of someone's own. */
const DEPLOYED = ['mainnet', 'testnet', 'preprod', 'preview', 'stagenet', 'qanet', 'devnet'];

/**
 * Whether a node whose `system_chain` is `chainName` runs the network `networkId`. The one rule for it: a deployed
 * network's node says `Midnight <id>`, in any case, and nothing else; any other id, such as `undeployed`, is taken by
 * any node that does not say it runs a deployed network.
 */
export const isNetworkOf = (chainName: string, networkId: string): boolean => {
  const [, named] = /^midnight ([a-z0-9-]+)$/i.exec(chainName) ?? [];
  const chain = named?.toLowerCase();
  const wanted = networkId.toLowerCase();
  return DEPLOYED.includes(wanted) ? chain === wanted : chain === undefined || !DEPLOYED.includes(chain);
};

const hash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/)
  .transform((text) => text.slice(2));
const envelope = z.object({ result: z.unknown() });
const header = z.object({
  number: z
    .string()
    .regex(/^0x[0-9a-f]{1,13}$/)
    .transform(Number),
});

export interface NodeClient extends NodeReader {
  chainName(): Promise<string>;
  /** Block 0's hash, bare hex. */
  genesis(): Promise<string>;
}

export interface NodeOptions {
  readonly http: HttpClient;
  readonly timing: Timing;
  readonly monotonic: () => number;
}

/** The node's JSON-RPC over HTTP: public facts of the chain only. */
export const createNode = ({ http, timing, monotonic }: NodeOptions): NodeClient => {
  const call = async <Schema extends z.ZodType>(
    method: string,
    params: readonly unknown[],
    schema: Schema,
  ): Promise<z.output<Schema>> => {
    const { body } = await http.send({
      path: '',
      route: method,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })),
      tells: 'nothing',
      maxBytes: 1_048_576,
    });
    const result = schema.safeParse(envelope.safeParse(jsonIn(body)).data?.result);
    if (!result.success) throw new UmbraAnswerError(`the node's answer of ${method} has not its documented form`);
    return result.data;
  };

  const readFinalized = async (): Promise<NodeHead> => {
    const finalized = await call('chain_getFinalizedHead', [], hash);
    const { number } = await call('chain_getHeader', [`0x${finalized}`], header);
    return { height: number, hash: finalized };
  };

  // The last read of the head: joined while it runs, and its outcome given until `nodeHeadMs` after it began.
  const last: { read?: Promise<NodeHead>; startedMs: number; isRunning: boolean } = { startedMs: 0, isRunning: false };

  return {
    chainName: () => call('system_chain', [], z.string().max(200)),
    genesis: () => call('chain_getBlockHash', [0], hash),
    finalized: () => {
      if (last.read !== undefined && (last.isRunning || monotonic() - last.startedMs < timing.nodeHeadMs)) {
        return last.read;
      }
      last.startedMs = monotonic();
      last.isRunning = true;
      last.read = readFinalized().finally(() => {
        last.isRunning = false;
      });
      return last.read;
    },
  };
};

const jsonIn = (body: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
};
