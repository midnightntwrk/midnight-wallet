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
import { LedgerParameters } from '@midnightntwrk/ledger-v9';
import type { PlacedOutput, StandInChain } from './chain.js';
import type { StandInAnswer, StandInBlock, StandInTransaction, StandInUnshielded } from './types.js';

/** How the server cuts its answers; a test lowers them to see an answer in parts. */
export interface Limits {
  /** Heights in one `/chain/blocks` answer. */
  rangeHeights: number;
  /** Rows in one page of an `/unshielded/` answer. */
  pageRows: number;
}

const json = (body: unknown, status = 200): StandInAnswer => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify(body),
});

/** A refusal in the core's envelope. */
export const refusal = (status: number, code: string, message = code): StandInAnswer =>
  json({ error: { code, message } }, status);

const ox = (hex: string): string => `0x${hex}`;

const timeOf = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

const transactionOf = (transaction: StandInTransaction, txIndex: number): object => {
  const system = transaction.kind === 'system';
  return {
    hash: ox(transaction.hash),
    txIndex,
    kind: transaction.kind ?? 'regular',
    size: 2_201,
    outcome: transaction.outcome ?? 'success',
    segments: system ? [] : (transaction.segments ?? [{ segment: 0, success: transaction.outcome !== 'failure' }]),
    identifiers: (transaction.identifiers ?? []).map(ox),
  };
};

const blockOf = (block: StandInBlock): object => ({
  height: String(block.height),
  hash: ox(block.hash),
  parentHash: ox(block.parentHash),
  blockTime: timeOf(block.timeMs),
  protocolVersion: block.protocolVersion,
  transactions: block.transactions.map(transactionOf),
});

const zswapOf = (block: StandInBlock): object => ({
  inputs: block.transactions.flatMap((transaction, txIndex) =>
    (transaction.zswapInputs ?? []).map(({ nullifier }, eventIndex) => ({
      txIndex,
      eventIndex,
      logicalSegment: 0,
      physicalSegment: 0,
      nullifier: ox(nullifier),
      contract: null,
    })),
  ),
  outputs: block.transactions.flatMap((transaction, txIndex) =>
    (transaction.zswapOutputs ?? []).map(({ commitment, position, contract }, eventIndex) => ({
      txIndex,
      eventIndex: (transaction.zswapInputs ?? []).length + eventIndex,
      logicalSegment: 0,
      physicalSegment: 0,
      commitment: ox(commitment),
      treeIndex: String(position),
      contract: contract == null ? null : ox(contract),
    })),
  ),
});

const outputOf = (output: StandInUnshielded): object => ({
  intentHash: ox(output.intentHash),
  outputNo: output.outputNo,
  tokenType: ox(output.tokenType),
  value: String(output.value),
});

const unshieldedOf = (chain: StandInChain, block: StandInBlock): object => ({
  created: block.transactions.flatMap((transaction, txIndex) =>
    (transaction.created ?? []).map((output) => ({ txIndex, ...outputOf(output), owner: output.owner })),
  ),
  spent: block.transactions.flatMap((transaction, txIndex) =>
    (transaction.spent ?? []).map((output) => {
      const created = chain.output(output);
      return {
        txIndex,
        ...outputOf(output),
        owner: output.owner,
        createdHeight: String(created.height),
        createdTxIndex: created.txIndex,
      };
    }),
  ),
});

const heightIn = (query: URLSearchParams, name: string): number | undefined => {
  const text = query.get(name);
  return text !== null && /^\d{1,15}$/.test(text) ? Number(text) : undefined;
};

const blocks = (chain: StandInChain, query: URLSearchParams, limits: Limits): StandInAnswer => {
  const from = heightIn(query, 'from');
  const asked = heightIn(query, 'to');
  const parts = (query.get('include') ?? '').split(',').filter((part) => part !== '');
  if (from === undefined || asked === undefined || asked < from) return refusal(400, 'invalid-request');
  if (parts.some((part) => part !== 'zswap' && part !== 'unshielded')) return refusal(400, 'part-unavailable');
  if (from > chain.last.height) return refusal(400, 'height-ahead');
  const to = Math.min(asked, chain.last.height, from + limits.rangeHeights - 1);
  const isEmpty = ({ transactions }: StandInBlock): boolean => transactions.length === 0;
  return json({
    from: String(from),
    to: String(to),
    next: to === asked ? null : String(to + 1),
    blocks: chain.blocks
      .slice(from, to + 1)
      .filter((block) => query.get('skip') !== 'empty' || block.height === to || !isEmpty(block))
      .map((block) => ({
        ...blockOf(block),
        ...(parts.includes('zswap') ? { zswap: zswapOf(block) } : {}),
        ...(parts.includes('unshielded') ? { unshielded: unshieldedOf(chain, block) } : {}),
      })),
  });
};

const block = (chain: StandInChain, query: URLSearchParams): StandInAnswer => {
  const height = heightIn(query, 'height');
  if (height === undefined) return refusal(400, 'invalid-request');
  return height > chain.last.height ? refusal(400, 'height-ahead') : json({ block: blockOf(chain.at(height)) });
};

const transaction = (chain: StandInChain, query: URLSearchParams): StandInAnswer => {
  const identifier = query.get('identifier');
  if (identifier === null || !/^0x([0-9a-f]{2})+$/.test(identifier)) return refusal(400, 'invalid-request');
  return json({
    transactions: chain.blocks.flatMap((held) =>
      held.transactions.flatMap((found, txIndex) =>
        (found.identifiers ?? []).includes(identifier.slice(2))
          ? [
              {
                ...transactionOf(found, txIndex),
                height: String(held.height),
                blockHash: ox(held.hash),
                blockTime: timeOf(held.timeMs),
                protocolVersion: held.protocolVersion,
              },
            ]
          : [],
      ),
    ),
  });
};

const parameters = (chain: StandInChain, query: URLSearchParams): StandInAnswer => {
  const height = heightIn(query, 'height');
  if (height === undefined) return refusal(400, 'invalid-request');
  if (height > chain.last.height) return refusal(400, 'height-ahead');
  const ledger = LedgerParameters.initialParameters();
  return json({
    height: String(height),
    globalTtl: '1209600',
    shieldedRootTtl: '1209600',
    dust: {
      nightDustRatio: String(ledger.dust.nightDustRatio),
      generationDecayRate: String(ledger.dust.generationDecayRate),
      dustGracePeriodSeconds: String(ledger.dust.dustGracePeriodSeconds),
    },
    feePrices: { overallPrice: 10, readFactor: 1, computeFactor: 1, blockUsageFactor: 1, writeFactor: 1 },
    parameters: ox(Buffer.from(ledger.serialize()).toString('hex')),
  });
};

interface Cursor {
  readonly pass: string;
  readonly height: number;
  readonly offset: number;
}

const rowOf = (output: PlacedOutput, height: number): object => {
  const spent = output.spent !== null && output.spent.height <= height ? output.spent : null;
  return {
    ...outputOf(output),
    height: String(output.height),
    txIndex: output.txIndex,
    blockTime: timeOf(output.timeMs),
    spentHeight: spent === null ? null : String(spent.height),
    spentTxIndex: spent === null ? null : spent.txIndex,
    registeredForDustGeneration:
      output.registeredForDustGeneration === undefined ? false : output.registeredForDustGeneration,
  };
};

const unshieldedPage = (
  chain: StandInChain,
  query: URLSearchParams,
  limits: Limits,
  since: number | undefined,
): StandInAnswer => {
  const address = query.get('address');
  if (address === null || !address.startsWith('mn_addr')) return refusal(400, 'invalid-request');
  const pass = `${address} ${since ?? 'all'}`;
  const text = query.get('cursor');
  // Type cast required because: the cursor is this server's own text, given out a few lines below.
  const cursor = text === null ? undefined : (JSON.parse(Buffer.from(text, 'base64url').toString()) as Cursor);
  if (cursor !== undefined && cursor.pass !== pass) return refusal(400, 'invalid-request');
  const height = cursor?.height ?? chain.last.height;
  const held = chain.outputsOf(address).filter((output) => output.height <= height);
  const rows =
    since === undefined
      ? held
      : [
          ...held.filter((output) => output.height > since),
          ...held
            .flatMap((output) =>
              output.spent !== null && output.spent.height > since && output.spent.height <= height
                ? [{ output, spent: output.spent }]
                : [],
            )
            .sort((a, b) => a.spent.height - b.spent.height || a.spent.txIndex - b.spent.txIndex)
            .map(({ output }) => output),
        ];
  const offset = cursor?.offset ?? 0;
  const end = offset + Math.min(Number(query.get('limit') ?? '100'), limits.pageRows);
  return json({
    height: String(height),
    hash: ox(chain.at(height).hash),
    outputs: rows.slice(offset, end).map((output) => rowOf(output, height)),
    nextCursor:
      end < rows.length ? Buffer.from(JSON.stringify({ pass, height, offset: end })).toString('base64url') : null,
  });
};

const changes = (chain: StandInChain, query: URLSearchParams, limits: Limits): StandInAnswer => {
  const since = heightIn(query, 'since');
  if (since === undefined) return refusal(400, 'invalid-request');
  return since > chain.last.height ? refusal(400, 'since-above-height') : unshieldedPage(chain, query, limits, since);
};

const head = ({ last }: StandInChain): StandInAnswer =>
  json({
    height: String(last.height),
    hash: ox(last.hash),
    blockTime: timeOf(last.timeMs),
    protocolVersion: last.protocolVersion,
  });

/** The answer of one of UmbraDB's public routes, from the chain; undefined when the path is none of them. */
export const publicAnswer = (
  chain: StandInChain,
  path: string,
  query: URLSearchParams,
  limits: Limits,
): StandInAnswer | undefined => {
  switch (path) {
    case '/chain/head':
      return head(chain);
    case '/chain/block':
      return block(chain, query);
    case '/chain/blocks':
      return blocks(chain, query, limits);
    case '/chain/transaction':
      return transaction(chain, query);
    case '/chain/parameters':
      return parameters(chain, query);
    case '/unshielded/outputs':
      return unshieldedPage(chain, query, limits, undefined);
    case '/unshielded/changes':
      return changes(chain, query, limits);
    default:
      return undefined;
  }
};

/** The `unshielded.changes` message of an address at a height; undefined when the block did not touch it. */
export const changesMessage = (held: StandInBlock, address: string): object | undefined => {
  const rows = (kind: 'created' | 'spent'): readonly object[] =>
    held.transactions.flatMap((transaction_, txIndex) =>
      (transaction_[kind] ?? [])
        .filter((output) => output.owner === address)
        .map((output) => ({
          ...outputOf(output),
          txIndex,
          registeredForDustGeneration:
            output.registeredForDustGeneration === undefined ? false : output.registeredForDustGeneration,
        })),
    );
  const created = rows('created');
  const spent = rows('spent');
  if (created.length + spent.length === 0) return undefined;
  return created.length + spent.length > 256
    ? { address, incompleteResponse: true, spent: [], created: [] }
    : { address, spent, created };
};
