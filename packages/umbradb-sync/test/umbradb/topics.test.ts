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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodePlatform } from '../../src/platform/node.js';
import type { Timing } from '../../src/umbradb/timing.js';
import { createTopics } from '../../src/umbradb/topics.js';
import type { TopicEvent, Topics } from '../../src/umbradb/types.js';
import { hash32, NIGHT, onlyLoopback, type StandIn, type StandInArea, startStandIn } from '../standin/index.js';
import { quick, until } from './setup.js';

onlyLoopback();

const ALICE = 'mn_addr_undeployed1alice';
const BOB = 'mn_addr_undeployed1bob';

const generations = (area: 'shielded' | 'dust'): StandInArea => ({
  area,
  answer: () => undefined,
  generations: (height) => ({ height, entries: { commitments: height.toString(16).padStart(8, '0') } }),
});

/** Events as short text: `connected 0`, `frame 1 [2]` with the number of messages, `gap 1-3`, `disconnected`. */
const recorder = (): { readonly heard: string[]; readonly hear: (event: TopicEvent<unknown>) => void } => {
  const heard: string[] = [];
  const hear = (event: TopicEvent<unknown>): void => {
    heard.push(
      event.kind === 'connected'
        ? `connected ${event.height}`
        : event.kind === 'frame'
          ? `frame ${event.height} [${event.messages.length}]`
          : event.kind === 'gap'
            ? `gap ${event.after}-${event.height}`
            : 'disconnected',
    );
  };
  return { heard, hear };
};

/** The text of block 1's frame, with one output created for the address. */
const frameWith = (changed: { readonly value?: string; readonly txIndex?: number } = {}): string => {
  const hash = `0x${hash32('a')}`;
  const row = { txIndex: 0, intentHash: hash, outputNo: 0, tokenType: NIGHT, value: '1', ...changed };
  const value = { address: ALICE, created: [{ ...row, registeredForDustGeneration: false }], spent: [] };
  return JSON.stringify({ type: 'height', height: '1', hash, messages: [{ topic: 'unshielded.changes', value }] });
};

describe('the topics of a connection', () => {
  let standIn: StandIn;
  let topics: Topics;
  let lines: string[];
  let opened: Topics[];

  const open = (timing: Partial<Timing> = {}): Topics => {
    const created = createTopics({
      baseUrl: standIn.umbradb.url,
      platform: nodePlatform,
      timing: { ...quick, ...timing },
      log: (line) => lines.push(line),
    });
    opened.push(created);
    return created;
  };

  beforeEach(async () => {
    lines = [];
    opened = [];
    standIn = await startStandIn({ areas: [generations('shielded'), generations('dust')] });
    topics = open();
  });

  afterEach(async () => {
    for (const created of opened) created.close();
    await standIn.close();
  });

  const pay = (label: string, owner = ALICE) => ({
    transactions: [
      {
        hash: hash32(label),
        created: [{ intentHash: hash32(label), outputNo: 0, owner, tokenType: NIGHT, value: 1n }],
      },
    ],
  });

  it('opens one socket for all of them and gives each its own messages', async () => {
    const [heights, shielded, dust, alice] = [recorder(), recorder(), recorder(), recorder()];
    topics.heights(heights.hear);
    topics.generations('shielded', shielded.hear);
    topics.generations('dust', dust.hear);
    topics.unshieldedChanges(ALICE, alice.hear);
    await until(() => alice.heard.length === 1);

    standIn.append(pay('a'));
    standIn.append();
    await until(() => heights.heard.length === 3);

    expect(standIn.umbradb.sockets.opened).toBe(1);
    expect(heights.heard).toEqual(['connected 0', 'frame 1 [0]', 'frame 2 [0]']);
    expect(shielded.heard).toEqual(['connected 0', 'frame 1 [1]', 'frame 2 [1]']);
    expect(dust.heard).toEqual(shielded.heard);
    expect(alice.heard).toEqual(['connected 0', 'frame 1 [1]', 'frame 2 [0]']);
    expect(topics.connected).toBe(true);
    expect(topics.lastHeardMs).toBeGreaterThan(0);
  });

  it('gives the messages as typed values', async () => {
    const events: TopicEvent<unknown>[] = [];
    topics.unshieldedChanges(ALICE, (event) => events.push(event));
    topics.generations('shielded', (event) => events.push(event));
    await until(() => events.length === 2);

    standIn.append(pay('a'));
    await until(() => events.length === 4);

    expect(events[2]).toEqual({
      kind: 'frame',
      height: 1,
      messages: [
        {
          address: ALICE,
          incomplete: false,
          spent: [],
          created: [
            {
              transactionIndex: 0,
              intentHash: hash32('a'),
              outputNo: 0,
              tokenType: NIGHT,
              value: 1n,
              registeredForDustGeneration: false,
            },
          ],
        },
      ],
    });
    expect(events[3]).toEqual({
      kind: 'frame',
      height: 1,
      messages: [{ height: 0, entries: { commitments: new Uint8Array(4) } }],
    });
  });

  it('gives a listener that comes later its own start, and leaves the others alone', async () => {
    const [first, second] = [recorder(), recorder()];
    topics.unshieldedChanges(ALICE, first.hear);
    await until(() => first.heard.length === 1);
    standIn.append();
    topics.unshieldedChanges(BOB, second.hear);
    await until(() => second.heard.length === 1);

    standIn.append({ transactions: [...pay('a').transactions, ...pay('b', BOB).transactions] });
    await until(() => second.heard.length === 2);

    expect(first.heard).toEqual(['connected 0', 'frame 1 [0]', 'frame 2 [1]']);
    expect(second.heard).toEqual(['connected 1', 'frame 2 [1]']);
    expect(standIn.umbradb.sockets.opened).toBe(1);
  });

  it('tells more than one message carries, and nothing to a listener that left', async () => {
    const events: TopicEvent<unknown>[] = [];
    const left = recorder();
    const leave = topics.unshieldedChanges(ALICE, left.hear);
    topics.unshieldedChanges(ALICE, (event) => events.push(event));
    await until(() => events.length === 1);
    leave();

    const created = Array.from({ length: 257 }, (_, outputNo) => ({
      intentHash: hash32('many'),
      outputNo,
      owner: ALICE,
      tokenType: NIGHT,
      value: 1n,
    }));
    standIn.append({ transactions: [{ hash: hash32('many'), created }] });
    await until(() => events.length === 2);

    expect(events[1]).toEqual({ kind: 'frame', height: 1, messages: [{ address: ALICE, incomplete: true }] });
    expect(left.heard).toEqual(['connected 0']);
  });

  it('tells a gap before the frame that shows it', async () => {
    const { heard, hear } = recorder();
    topics.heights(hear);
    await until(() => heard.length === 1);

    standIn.append();
    standIn.umbradb.sockets.skipFrames = 2;
    standIn.append();
    standIn.append();
    standIn.append();
    await until(() => heard.length === 4);

    expect(heard).toEqual(['connected 0', 'frame 1 [0]', 'gap 1-4', 'frame 4 [0]']);
  });

  it('tells a repeated frame once', async () => {
    const { heard, hear } = recorder();
    topics.heights(hear);
    await until(() => heard.length === 1);

    const { hash } = standIn.append();
    standIn.umbradb.sockets.sendText(JSON.stringify({ type: 'height', height: '1', hash: `0x${hash}`, messages: [] }));
    standIn.append();
    await until(() => heard.length === 3);

    expect(heard).toEqual(['connected 0', 'frame 1 [0]', 'frame 2 [0]']);
  });

  it('opens a cut socket again with every topic', async () => {
    const [heights, alice] = [recorder(), recorder()];
    topics.heights(heights.hear);
    topics.unshieldedChanges(ALICE, alice.hear);
    await until(() => alice.heard.length === 1);

    standIn.umbradb.sockets.cut();
    await until(() => heights.heard.length === 2);
    expect(topics.connected).toBe(false);
    standIn.append(pay('missed'));
    await until(() => alice.heard.length === 3);
    standIn.append(pay('seen'));
    await until(() => alice.heard.length === 4);

    expect(alice.heard).toEqual(['connected 0', 'disconnected', 'connected 1', 'frame 2 [1]']);
    expect(heights.heard).toEqual(['connected 0', 'disconnected', 'connected 1', 'frame 2 [0]']);
    expect(standIn.umbradb.sockets.held).toEqual([['unshielded.changes']]);
  });

  it('counts a silent socket as cut', async () => {
    const { heard, hear } = recorder();
    const impatient = open({ silenceMs: 80 });
    impatient.heights(hear);
    await until(() => heard.length === 1);

    standIn.umbradb.sockets.silent = true;
    await until(() => heard.length === 2);
    standIn.umbradb.sockets.silent = false;
    await until(() => heard.length === 3);

    expect(heard).toEqual(['connected 0', 'disconnected', 'connected 0']);
    expect(lines.some((line) => line.includes('nothing came for 80 ms'))).toBe(true);
  });

  it('takes the highest value and the last transaction a block may have', async () => {
    const { heard, hear } = recorder();
    topics.unshieldedChanges(ALICE, hear);
    await until(() => heard.length === 1);

    standIn.umbradb.sockets.sendText(frameWith({ value: String(2n ** 128n - 1n), txIndex: 2 ** 20 - 1 }));
    await until(() => heard.length === 2);

    expect(heard).toEqual(['connected 0', 'frame 1 [1]']);
  });

  it.each([
    ['text that is no message', 'hello'],
    ['a frame with a height of another form', '{"type":"height","height":3,"hash":"0x00","messages":[]}'],
    ['a value of 129 bits', frameWith({ value: String(2n ** 128n) })],
    ['a transaction that would be of the next block', frameWith({ txIndex: 2 ** 20 })],
    ['a refusal of a subscription', '{"type":"error","error":{"code":"not-found","message":""}}'],
  ])('starts again after %s', async (_what, text) => {
    const { heard, hear } = recorder();
    topics.heights(hear);
    await until(() => heard.length === 1);

    standIn.umbradb.sockets.sendText(text);
    await until(() => heard.length === 3);

    expect(heard).toEqual(['connected 0', 'disconnected', 'connected 0']);
  });

  it('waits longer after each failure, and starts over once frames come', async () => {
    const { heard, hear } = recorder();
    topics.heights(hear);
    await until(() => heard.length === 1);
    standIn.append();
    await until(() => heard.length === 2);

    await standIn.umbradb.down();
    await until(() => lines.length >= 5);
    await standIn.umbradb.up();
    await until(() => heard.length === 4);
    standIn.append();
    await until(() => heard.length === 5);
    standIn.umbradb.sockets.cut();
    await until(() => lines.at(-1)?.endsWith(' 20 ms') === true);

    expect(lines.slice(0, 5).map((line) => /(\d+) ms$/.exec(line)?.[1])).toEqual(['20', '40', '80', '100', '100']);
  });

  it('keeps the other listeners when one throws', async () => {
    const { heard, hear } = recorder();
    topics.heights(() => {
      throw new Error(`no secret leaves: ${hash32('nullifier')}`);
    });
    topics.heights(hear);
    await until(() => heard.length === 1);

    expect(lines).toEqual(['a listener of the UmbraDB socket failed: no secret leaves: <hex>']);
  });

  it('is silent once closed', async () => {
    const { heard, hear } = recorder();
    topics.heights(hear);
    await until(() => heard.length === 1);

    topics.close();
    await until(() => standIn.umbradb.sockets.held.length === 0);
    topics.heights(hear);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(heard).toEqual(['connected 0']);
    expect(standIn.umbradb.sockets.opened).toBe(1);
  });
});
