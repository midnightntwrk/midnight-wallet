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
import { type BlockFollowerOptions, createBlockFollower } from '../../src/umbradb/block-follower.js';
import { ConnectionClosedError, UmbraRefusalError } from '../../src/umbradb/errors.js';
import type { BlockFollower } from '../../src/umbradb/types.js';
import { onlyLoopback, type StandIn, startStandIn } from '../standin/index.js';
import { failureOf, openClient } from './setup.js';

onlyLoopback();

const BLOCKS = '/chain/blocks';

describe('the block follower', () => {
  let standIn: StandIn;
  let blocks: BlockFollower;
  let close: () => void;
  let heard: number[];

  const follow = (options: Partial<BlockFollowerOptions> = {}): BlockFollower => {
    const opened = openClient(standIn.umbradb.url);
    const follower = createBlockFollower({ client: opened.client, from: 1, log: () => undefined, ...options });
    heard = [];
    follower.onBlock(({ height }) => heard.push(height));
    close = opened.close;
    return follower;
  };
  const appendTo = (height: number): void => {
    while (standIn.umbradb.chain.last.height < height) standIn.append();
  };
  const heightsAsked = (): string[] =>
    standIn.umbradb.requestsOf(BLOCKS).map(({ query }) => `${query.get('from')}-${query.get('to')}`);

  beforeEach(async () => {
    standIn = await startStandIn();
    blocks = follow();
  });

  afterEach(async () => {
    close();
    blocks.close();
    await standIn.close();
  });

  it('reads each run of heights with one request, and each block once', async () => {
    appendTo(3);
    await blocks.readTo(3);
    await blocks.readTo(2);
    appendTo(4);
    await blocks.readTo(4);

    expect(heightsAsked()).toEqual(['1-3', '4-4']);
    expect(heard).toEqual([1, 2, 3, 4]);
    expect(blocks.height).toBe(4);
    expect(blocks.range()).toEqual({ from: 1, to: 4 });
    expect(blocks.at(3)?.hash).toBe(standIn.umbradb.chain.at(3).hash);
    expect(blocks.at(0)).toBeUndefined();
    expect(blocks.at(5)).toBeUndefined();
    const [request] = standIn.umbradb.requestsOf(BLOCKS);
    expect([...(request?.query.keys() ?? [])]).toEqual(['from', 'to', 'include']);
    expect(request?.query.get('include')).toBe('zswap,unshielded');
  });

  it('joins the read in flight, and reads on for a caller that wants more', async () => {
    appendTo(2);
    let answer = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    standIn.umbradb.fault(BLOCKS, { kind: 'slow', until: held }, 1);
    const reads = [blocks.readTo(1), blocks.readTo(1), blocks.readTo(2)];
    setTimeout(answer, 30);
    await Promise.all(reads);

    expect(heightsAsked()).toEqual(['1-1', '2-2']);
    expect(heard).toEqual([1, 2]);
  });

  it('follows a range the server cut', async () => {
    standIn.umbradb.limits.rangeHeights = 2;
    appendTo(5);
    await blocks.readTo(5);

    expect(heightsAsked()).toEqual(['1-5', '3-5', '5-5']);
    expect(heard).toEqual([1, 2, 3, 4, 5]);
  });

  it('counts no height as read when a read fails, and reads it with the next call', async () => {
    standIn.umbradb.limits.rangeHeights = 2;
    appendTo(4);
    standIn.umbradb.fault(BLOCKS, { kind: 'edit', edit: (text) => text.replace('"height":"4"', '"height":"9"') });

    await failureOf(blocks.readTo(4));
    expect(blocks.height).toBe(2);
    expect(blocks.at(3)).toBeUndefined();
    standIn.umbradb.fault(BLOCKS, { kind: 'edit', edit: (text) => text });
    await blocks.readTo(4);

    expect(heard).toEqual([1, 2, 3, 4]);
  });

  it('fails only the callers whose height was not reached', async () => {
    appendTo(2);
    const near = blocks.readTo(2);
    const far = failureOf(blocks.readTo(9));

    await near;
    expect(await far).toBeInstanceOf(UmbraRefusalError);
    appendTo(3);
    await blocks.readTo(3);
    expect(heard).toEqual([1, 2, 3]);
  });

  it('leaves the older blocks out of a jump that is too long', async () => {
    blocks = follow({ maxGap: 3 });
    appendTo(4);
    await blocks.readTo(1);
    appendTo(9);
    await blocks.readTo(9);

    expect(heard).toEqual([1, 7, 8, 9]);
    expect(blocks.range()).toEqual({ from: 7, to: 9 });
    expect(blocks.at(1)).toBeUndefined();
  });

  it('keeps the newest blocks', async () => {
    blocks = follow({ keep: 2 });
    appendTo(4);
    await blocks.readTo(4);

    expect(blocks.range()).toEqual({ from: 3, to: 4 });
    expect(blocks.at(2)).toBeUndefined();
    expect(blocks.at(3)?.height).toBe(3);
  });

  it('lets one caller go without stopping the read for the others', async () => {
    appendTo(1);
    standIn.umbradb.fault(BLOCKS, { kind: 'slow', until: 40 });
    const controller = new AbortController();
    const reason = new Error('no longer needed');
    const left = failureOf(blocks.readTo(1, { signal: controller.signal }));
    const stayed = blocks.readTo(1);
    controller.abort(reason);

    expect(await left).toBe(reason);
    await stayed;
    expect(heard).toEqual([1]);
  });

  it('stops a read when it is closed', async () => {
    appendTo(1);
    standIn.umbradb.fault(BLOCKS, { kind: 'slow', until: 1_000 });
    const reading = failureOf(blocks.readTo(1));
    blocks.close();

    expect(await reading).toBeInstanceOf(ConnectionClosedError);
    expect(await failureOf(blocks.readTo(1))).toBeInstanceOf(ConnectionClosedError);
    expect(heard).toEqual([]);
  });
});
