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
 * The form of UmbraDB's public answers, checked, and turned into the types of `chain.ts`. A value of another form is
 * refused whole: a hash is 32 bytes, a height a safe integer, a spend has its height and its index or neither.
 */
import { z } from 'zod';
import {
  type ChainBlock,
  type ChainHead,
  type ChainParameters,
  type FollowedBlock,
  type LocatedTransaction,
  TRANSACTIONS_A_BLOCK,
  type UnshieldedFrame,
  type UnshieldedRow,
} from './chain.js';
import { UmbraAnswerError } from './errors.js';
import type { BlockRange, BlockRangeQuery, GenerationMessage } from './types.js';

const bare = (hex: string): string => (hex.startsWith('0x') ? hex.slice(2) : hex);
const bytes32 = z
  .string()
  .regex(/^(0x)?[0-9a-f]{64}$/)
  .transform(bare);
const hexBytes = z
  .string()
  .regex(/^(0x)?([0-9a-f]{2})+$/)
  .transform(bare);
/** A height or a count, as digits in a string. */
const digits = z
  .string()
  .regex(/^(0|[1-9]\d{0,15})$/)
  .transform(Number)
  .refine(Number.isSafeInteger);
const index = z.int().nonnegative();
/** Its place in the wallet is one number with the height, so an index past the limit would be of the next block. */
const transactionIndex = index.max(TRANSACTIONS_A_BLOCK - 1);
const amount = z
  .string()
  .regex(/^(0|[1-9]\d{0,38})$/)
  .transform(BigInt);
/** What an unshielded output holds: the ledger has it in 128 bits. */
const value = amount.refine((held) => held < 2n ** 128n);
const time = z.iso.datetime().transform((text) => Date.parse(text));
const address = z.string().regex(/^mn_[a-z0-9_-]{1,150}$/);

/** Refuses a value whose fields are right one by one and wrong together. A transform sees whole values only. */
const sound = (isSound: boolean, context: z.RefinementCtx): void => {
  if (!isSound) context.addIssue({ code: 'custom' });
};

const transaction = z
  .object({
    hash: bytes32,
    txIndex: transactionIndex,
    kind: z.enum(['regular', 'system']),
    outcome: z.enum(['success', 'partial', 'failure']),
    segments: z.array(z.object({ segment: index, success: z.boolean() })).nullable(),
    identifiers: z.array(hexBytes).nullable(),
  })
  .transform(({ txIndex, ...rest }) => ({ index: txIndex, ...rest }));

const inOrder = (transactions: readonly { readonly index: number }[]): boolean =>
  transactions.every(({ index: at }, place) => at === place);

const blockFields = {
  height: digits,
  hash: bytes32,
  parentHash: bytes32,
  blockTime: time,
  protocolVersion: index,
};
const transactions = z.array(transaction).refine(inOrder);

const head = z
  .object({ height: digits, hash: bytes32, blockTime: time, protocolVersion: index })
  .transform(({ blockTime, ...rest }): ChainHead => ({ ...rest, timeMs: blockTime }));

const block = z
  .object({ block: z.object({ ...blockFields, transactions: transactions.nullable() }) })
  .transform(({ block: { blockTime, ...rest } }): ChainBlock => ({ ...rest, timeMs: blockTime }));

const blockRow = z
  .object({
    txIndex: transactionIndex,
    intentHash: bytes32,
    outputNo: index,
    owner: address,
    tokenType: bytes32,
    value,
  })
  .transform(({ txIndex, ...rest }) => ({ transactionIndex: txIndex, ...rest }));

const followedBlock = z
  .object({
    ...blockFields,
    transactions,
    zswap: z.object({
      inputs: z.array(
        z
          .object({ txIndex: transactionIndex, nullifier: bytes32 })
          .transform(({ txIndex, nullifier }) => ({ transactionIndex: txIndex, nullifier })),
      ),
      outputs: z.array(
        z
          .object({ txIndex: transactionIndex, commitment: bytes32, treeIndex: digits, contract: bytes32.nullable() })
          .transform(({ txIndex, commitment, treeIndex, contract }) => ({
            transactionIndex: txIndex,
            commitment,
            position: treeIndex,
            contract,
          })),
      ),
    }),
    unshielded: z.object({ created: z.array(blockRow), spent: z.array(blockRow) }),
  })
  .transform(({ blockTime, zswap, unshielded, ...rest }): FollowedBlock => ({
    ...rest,
    timeMs: blockTime,
    zswapInputs: zswap.inputs,
    zswapOutputs: zswap.outputs,
    unshieldedCreated: unshielded.created,
    unshieldedSpent: unshielded.spent,
  }))
  .refine((read) =>
    [read.zswapInputs, read.zswapOutputs, read.unshieldedCreated, read.unshieldedSpent].every((rows) =>
      rows.every(({ transactionIndex }) => transactionIndex < read.transactions.length),
    ),
  );

const range = z.object({ from: digits, to: digits, next: digits.nullable(), blocks: z.array(followedBlock) });

const located = z.object({
  transactions: z.array(
    z
      .intersection(
        transaction,
        z.object({ height: digits, blockHash: bytes32, blockTime: time, protocolVersion: index }),
      )
      .transform(({ height, blockHash, blockTime, protocolVersion, ...rest }): LocatedTransaction => ({
        ...rest,
        block: { height, hash: blockHash, timeMs: blockTime, protocolVersion },
      })),
  ),
});

const parameters = z
  .object({
    height: digits,
    globalTtl: digits,
    shieldedRootTtl: digits,
    dust: z.object({ nightDustRatio: amount, generationDecayRate: amount, dustGracePeriodSeconds: amount }),
    parameters: hexBytes,
  })
  .transform((read): ChainParameters => ({
    height: read.height,
    serialized: bytesOf(read.parameters),
    dust: read.dust,
    globalTtlSeconds: read.globalTtl,
    shieldedRootTtlSeconds: read.shieldedRootTtl,
  }));

const row = z
  .object({
    intentHash: bytes32,
    outputNo: index,
    tokenType: bytes32,
    value,
    height: digits,
    txIndex: transactionIndex,
    blockTime: time,
    spentHeight: digits.nullable(),
    spentTxIndex: transactionIndex.nullable(),
    registeredForDustGeneration: z.boolean().nullable(),
  })
  .refine((read) => (read.spentHeight === null) === (read.spentTxIndex === null))
  .refine((read) => read.spentHeight === null || read.spentHeight >= read.height)
  .transform(({ height, txIndex, blockTime, spentHeight, spentTxIndex, ...rest }): UnshieldedRow => ({
    ...rest,
    created: { height, transactionIndex: txIndex },
    createdAtMs: blockTime,
    spent:
      spentHeight === null || spentTxIndex === null ? null : { height: spentHeight, transactionIndex: spentTxIndex },
  }));

const page = z
  .object({
    height: digits,
    hash: bytes32,
    outputs: z.array(row),
    nextCursor: z.string().min(1).max(4_096).nullable(),
  })
  .transform((read, context) => {
    sound(
      read.outputs.every(({ created, spent }) => (spent ?? created).height <= read.height),
      context,
    );
    return read;
  });

const frameRow = z
  .object({
    txIndex: transactionIndex,
    intentHash: bytes32,
    outputNo: index,
    tokenType: bytes32,
    value,
    registeredForDustGeneration: z.boolean().nullable(),
  })
  .transform(({ txIndex, ...rest }) => ({ transactionIndex: txIndex, ...rest }));

const unshieldedMessage = z
  .object({
    address,
    incompleteResponse: z.boolean().optional(),
    created: z.array(frameRow),
    spent: z.array(frameRow),
  })
  .transform((read): UnshieldedFrame =>
    read.incompleteResponse === true
      ? { address: read.address, incomplete: true }
      : { address: read.address, incomplete: false, created: read.created, spent: read.spent },
  );

const generationMessage = z
  .object({ height: index, entries: z.record(z.string(), z.string().regex(/^([0-9a-f]{2})*$/)) })
  .transform(({ height, entries }): GenerationMessage => ({
    height,
    entries: Object.fromEntries(Object.entries(entries).map(([name, hex]) => [name, bytesOf(hex)])),
  }));

const socketMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('error'), error: z.object({ code: z.string().regex(/^[a-z0-9-]{1,64}$/) }) }),
  z.object({ type: z.literal('subscribed'), height: digits }),
  z.object({
    type: z.literal('height'),
    height: digits,
    messages: z.array(
      z.discriminatedUnion('topic', [
        z.object({ topic: z.literal('unshielded.changes'), value: unshieldedMessage }),
        z.object({ topic: z.literal('shielded.generations'), value: generationMessage }),
        z.object({ topic: z.literal('dust.generations'), value: generationMessage }),
      ]),
    ),
  }),
]);

/** A message of UmbraDB's socket: a subscription refused or acknowledged, or the frame of one height. */
export type SocketMessage = z.output<typeof socketMessage>;
export type TopicMessage = Extract<SocketMessage, { readonly type: 'height' }>['messages'][number];

const bytesOf = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let at = 0; at < bytes.length; at += 1) bytes[at] = Number.parseInt(hex.slice(2 * at, 2 * at + 2), 16);
  return bytes;
};

const parse = <Schema extends z.ZodType>(schema: Schema, json: string, what: string): z.output<Schema> => {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new UmbraAnswerError(`${what} is not JSON`);
  }
  const read = schema.safeParse(value);
  if (read.success) return read.data;
  // The path is made of field names and list indexes; the value itself is never repeated.
  const at = read.error.issues[0]?.path.join('.') ?? '';
  throw new UmbraAnswerError(`${what} has not its documented form${at === '' ? '' : ` at ${at}`}`);
};

export const parseHead = (json: string): ChainHead => parse(head, json, 'the answer of /chain/head');

export const parseBlock = (json: string, height: number): ChainBlock => {
  const read = parse(block, json, 'the answer of /chain/block');
  if (read.height !== height) throw new UmbraAnswerError('/chain/block answered another height than the one asked');
  return read;
};

/** An answer holds every height it covers, in order; one that leaves out empty blocks still ascends and ends at `to`. */
export const parseBlocks = (json: string, query: BlockRangeQuery): BlockRange => {
  const what = 'the answer of /chain/blocks';
  const read = parse(range, json, what);
  const { from, to, next, blocks } = read;
  const heights = blocks.map(({ height }) => height);
  const isWhole =
    query.skipEmpty === true
      ? heights.every((height, place) => height > (heights[place - 1] ?? from - 1)) && heights.at(-1) === to
      : heights.length === to - from + 1 && heights.every((height, place) => height === from + place);
  if (from !== query.from || to < from || to > query.to || !isWhole) {
    throw new UmbraAnswerError(`${what} does not hold the heights it covers`);
  }
  if (next !== (to === query.to ? null : to + 1)) {
    throw new UmbraAnswerError(`${what} does not go on where it ends`);
  }
  return read;
};

export const parseTransactions = (json: string): readonly LocatedTransaction[] =>
  parse(located, json, 'the answer of /chain/transaction').transactions;

export const parseParameters = (json: string, height: number): ChainParameters => {
  const read = parse(parameters, json, 'the answer of /chain/parameters');
  if (read.height !== height) {
    throw new UmbraAnswerError('/chain/parameters answered another height than the one asked');
  }
  return read;
};

export const parseUnshieldedPage = (json: string, route: string): z.output<typeof page> =>
  parse(page, json, `the answer of ${route}`);

export const parseSocketMessage = (json: string): SocketMessage =>
  parse(socketMessage, json, 'a message of the socket');
