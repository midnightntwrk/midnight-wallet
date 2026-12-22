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
import {
  ConnectionClosedError,
  UmbraAnswerError,
  UmbraRefusalError,
  UmbraUnreachableError,
} from '../../src/umbradb/errors.js';
import type { UmbraClient } from '../../src/umbradb/types.js';
import { hash32, NIGHT, onlyLoopback, refusal, type StandIn, startStandIn, manifestOf } from '../standin/index.js';
import { failureOf, openClient } from './setup.js';

const ALICE = 'mn_addr_undeployed1alice';

onlyLoopback();

describe('the UmbraDB client', () => {
  let standIn: StandIn;
  let client: UmbraClient;
  let close: () => void;

  beforeEach(async () => {
    standIn = await startStandIn();
    ({ client, close } = openClient(standIn.umbradb.url));
  });

  afterEach(async () => {
    close();
    await standIn.close();
  });

  /** What makes a row spent by the transaction of an index. */
  const spentAt = (txIndex: number) =>
    [/"spentHeight":null,"spentTxIndex":null/, `"spentHeight":"1","spentTxIndex":${txIndex}`] as const;
  const output = (label: string, value = 5n) => ({
    intentHash: hash32(label),
    outputNo: 0,
    owner: ALICE,
    tokenType: NIGHT,
    value,
  });

  it('gives the head, a block and the parameters in its own types', async () => {
    const block = standIn.append({
      transactions: [{ hash: hash32('t'), identifiers: ['00aa'], segments: [{ segment: 0, success: true }] }],
    });

    expect(await client.head()).toEqual({
      height: 1,
      hash: block.hash,
      timeMs: block.timeMs,
      protocolVersion: 2_001_100,
    });
    expect(await client.block(1, 'nothing')).toEqual({
      height: 1,
      hash: block.hash,
      parentHash: standIn.umbradb.chain.at(0).hash,
      timeMs: block.timeMs,
      protocolVersion: 2_001_100,
      transactions: [
        {
          hash: hash32('t'),
          index: 0,
          kind: 'regular',
          outcome: 'success',
          segments: [{ segment: 0, success: true }],
          identifiers: ['00aa'],
        },
      ],
    });
    const parameters = await client.parameters(1, 'nothing');
    expect(parameters).toMatchObject({ height: 1, globalTtlSeconds: 1_209_600, shieldedRootTtlSeconds: 1_209_600 });
    expect(parameters.dust.dustGracePeriodSeconds).toBe(10_800n);
    expect(new TextDecoder().decode(parameters.serialized.subarray(0, 9))).toBe('midnight:');
  });

  it('gives a range of blocks with its shielded and unshielded rows', async () => {
    standIn.append({
      transactions: [
        { hash: hash32('empty') },
        {
          hash: hash32('t'),
          zswapInputs: [{ nullifier: hash32('n') }],
          zswapOutputs: [{ commitment: hash32('c'), position: 7 }],
          created: [output('i')],
        },
      ],
    });
    standIn.append({ transactions: [{ hash: hash32('s'), spent: [output('i')] }] });

    const { from, to, next, blocks } = await client.blocks({ from: 0, to: 2 });

    expect({ from, to, next }).toEqual({ from: 0, to: 2, next: null });
    expect(blocks.map(({ height }) => height)).toEqual([0, 1, 2]);
    expect(blocks[1]).toMatchObject({
      zswapInputs: [{ transactionIndex: 1, nullifier: hash32('n') }],
      zswapOutputs: [{ transactionIndex: 1, commitment: hash32('c'), position: 7, contract: null }],
      unshieldedCreated: [{ transactionIndex: 1, ...output('i') }],
      unshieldedSpent: [],
    });
    expect(blocks[2]?.unshieldedSpent).toEqual([{ transactionIndex: 0, ...output('i') }]);
  });

  it('goes on where a range the server cut ends, and leaves out empty blocks only when asked to', async () => {
    standIn.umbradb.limits.rangeHeights = 2;
    for (let height = 1; height < 5; height += 1) standIn.append();

    expect(await client.blocks({ from: 0, to: 4 })).toMatchObject({ to: 1, next: 2 });
    const skipped = await client.blocks({ from: 1, to: 2, skipEmpty: true });
    expect(skipped.blocks.map(({ height }) => height)).toEqual([2]);
  });

  it('finds every transaction that carries an identifier', async () => {
    standIn.append({ transactions: [{ hash: hash32('a'), identifiers: ['00aa', '00bb'] }] });
    standIn.append({ transactions: [{ hash: hash32('b'), identifiers: ['00bb'] }] });

    const found = await client.transactionsByIdentifier('00bb');

    expect(found.map(({ hash, block }) => [hash, block.height])).toEqual([
      [hash32('a'), 1],
      [hash32('b'), 2],
    ]);
    expect(await client.transactionsByIdentifier('00cc')).toEqual([]);
  });

  it('reads every page of an address at one height, while blocks go on', async () => {
    standIn.umbradb.limits.pageRows = 2;
    standIn.append({
      transactions: [{ hash: hash32('t'), created: ['a', 'b', 'c', 'd', 'e'].map((label) => output(label)) }],
    });
    // Between two pages a block spends an output of the next page.
    const url = standIn.umbradb.url;
    let pages = 0;
    const paging = openClient(url).client;
    standIn.umbradb.fault('/unshielded/outputs', {
      kind: 'edit',
      edit: (text) => {
        pages += 1;
        if (pages === 1) standIn.append({ transactions: [{ hash: hash32('s'), spent: [output('d')] }] });
        return text;
      },
    });

    const read = await paging.unshieldedOutputs(ALICE);

    expect(pages).toBe(3);
    expect(read.height).toBe(1);
    expect(read.rows.map(({ intentHash }) => intentHash)).toEqual(['a', 'b', 'c', 'd', 'e'].map(hash32));
    expect(read.rows.every(({ spent }) => spent === null)).toBe(true);
  });

  it.each([1_000, 1])('gives a row that changes twice above the height once, on pages of %i', async (pageRows) => {
    standIn.umbradb.limits.pageRows = pageRows;
    standIn.append({ transactions: [{ hash: hash32('t'), created: [output('a')] }] });
    standIn.append({ transactions: [{ hash: hash32('s'), spent: [output('a')] }] });

    const { rows, height } = await client.unshieldedChanges(ALICE, 0);

    expect(height).toBe(2);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      created: { height: 1, transactionIndex: 0 },
      spent: { height: 2, transactionIndex: 0 },
      registeredForDustGeneration: false,
    });
  });

  it('refuses pages of two heights', async () => {
    standIn.umbradb.limits.pageRows = 1;
    standIn.append({ transactions: [{ hash: hash32('t'), created: [output('a'), output('b')] }] });
    let page = 0;
    standIn.umbradb.fault('/unshielded/outputs', {
      kind: 'edit',
      edit: (text) => {
        page += 1;
        return page === 1 ? text : text.replace(/"height":"1","hash"/, '"height":"2","hash"');
      },
    });

    expect(await failureOf(client.unshieldedOutputs(ALICE))).toBeInstanceOf(UmbraAnswerError);
  });

  it.each([
    ['a hash of 31 bytes', '/chain/head', /"hash":"0x../, '"hash":"0x'],
    ['a height that is a number', '/chain/head', /"height":"0"/, '"height":0'],
    ['a height above the safe integers', '/chain/head', /"height":"0"/, '"height":"9007199254740993"'],
    ['a block of another height', '/chain/block', /"height":"0"/, '"height":"1"'],
    ['a row with half a spend', '/unshielded/outputs', /"spentHeight":null/, '"spentHeight":"1"'],
    ['a negative value', '/unshielded/outputs', /"value":"5"/, '"value":"-5"'],
    ['a value of 129 bits', '/unshielded/outputs', /"value":"5"/, `"value":"${2n ** 128n}"`],
    ['a value of 129 bits in a block', '/chain/blocks', /"value":"5"/, `"value":"${2n ** 128n}"`],
    ['a transaction that would be of the next block', '/unshielded/outputs', /"txIndex":0/, `"txIndex":${2 ** 20}`],
    ['a spend that would be of the next block', '/unshielded/outputs', ...spentAt(2 ** 20)],
    ['a range with a height missing', '/chain/blocks', /"to":"1"/, '"to":"2"'],
    ['a range that names no next height', '/chain/blocks', /"next":null/, '"next":"9"'],
    ['text that is not JSON', '/chain/head', /^\{/, ''],
  ])('refuses an answer with %s', async (_what, path, found, instead) => {
    if (path !== '/chain/head') {
      standIn.append({ transactions: [{ hash: hash32('t'), created: [output('a')] }] });
    }
    standIn.umbradb.fault(path, { kind: 'edit', edit: (text) => text.replace(found, instead) });
    const reads: Record<string, () => Promise<unknown>> = {
      '/chain/head': () => client.head(),
      '/chain/block': () => client.block(0, 'nothing'),
      '/chain/blocks': () => client.blocks({ from: 0, to: 1 }),
      '/unshielded/outputs': () => client.unshieldedOutputs(ALICE),
    };

    expect(await failureOf(reads[path]?.() ?? Promise.resolve())).toBeInstanceOf(UmbraAnswerError);
    expect(standIn.umbradb.requests).toHaveLength(1);
  });

  it('takes the highest value and the last transaction a block may have', async () => {
    standIn.append({ transactions: [{ hash: hash32('t'), created: [output('a', 2n ** 128n - 1n)] }] });
    const edit = (text: string): string =>
      text.replace(/"txIndex":0/, `"txIndex":${2 ** 20 - 1}`).replace(...spentAt(2 ** 20 - 1));
    standIn.umbradb.fault('/unshielded/outputs', { kind: 'edit', edit });

    expect((await client.unshieldedOutputs(ALICE)).rows).toMatchObject([
      { value: 2n ** 128n - 1n, created: { transactionIndex: 2 ** 20 - 1 }, spent: { transactionIndex: 2 ** 20 - 1 } },
    ]);
  });

  it('does not follow a redirect', async () => {
    standIn.umbradb.fault('/chain/head', { kind: 'redirect', to: `${standIn.umbradb.url}/chain/block?height=0` });

    const error = await failureOf(client.head());

    expect(error).toBeInstanceOf(UmbraAnswerError);
    expect(standIn.umbradb.requests.map(({ path }) => path)).toEqual(['/chain/head']);
  });

  it('asks again after a 429, no sooner than the server says', async () => {
    const limited = { status: 429, headers: { 'retry-after': '1' }, body: '' };
    standIn.umbradb.fault('/chain/head', { kind: 'answer', answer: limited }, 1);
    const started = performance.now();

    expect((await client.head()).height).toBe(0);
    expect(performance.now() - started).toBeGreaterThanOrEqual(990);
  });

  it('reads a 429 that stays as a server out of reach, never as a height lost', async () => {
    standIn.umbradb.fault('/chain/head', { kind: 'answer', answer: { status: 429, body: '' } });

    const error = await failureOf(client.head());

    expect(error).toBeInstanceOf(UmbraUnreachableError);
    expect(error).toMatchObject({ status: 429 });
    expect(standIn.umbradb.requests).toHaveLength(4);
  });

  it('gives up at once when the server asks for a wait longer than a read may take', async () => {
    const limited = { status: 429, headers: { 'retry-after': '3600' }, body: '' };
    standIn.umbradb.fault('/chain/head', { kind: 'answer', answer: limited });

    expect(await failureOf(client.head())).toMatchObject({ status: 429 });
    expect(standIn.umbradb.requests).toHaveLength(1);
  });

  it('asks again for a height the server has not published yet', async () => {
    const early = {
      status: 409,
      headers: { 'retry-after': '0' },
      body: JSON.stringify({ code: 'height-ahead', message: '', latest: 0, manifest: '' }),
    };
    standIn.umbradb.fault('/chain/block', { kind: 'answer', answer: early }, 2);

    expect((await client.block(0, 'nothing')).height).toBe(0);

    standIn.umbradb.fault('/chain/block', { kind: 'answer', answer: early });
    const error = await failureOf(client.block(0, 'nothing'));
    expect(error).toBeInstanceOf(UmbraRefusalError);
    expect(error).toMatchObject({ status: 409, code: 'height-ahead', latestHeight: 0 });
  });

  it('gives a refusal with its code and the latest height, and does not ask again', async () => {
    const gone = { status: 410, body: JSON.stringify({ code: 'height-gone', message: '', latest: 41, manifest: '' }) };
    standIn.umbradb.fault('/chain/block', { kind: 'answer', answer: gone });

    const error = await failureOf(client.block(0, 'nothing'));

    expect(error).toBeInstanceOf(UmbraRefusalError);
    expect(error).toMatchObject({ status: 410, code: 'height-gone', latestHeight: 41 });
    expect(standIn.umbradb.requests).toHaveLength(1);
  });

  it('refuses a 404 of a server that is not UmbraDB', async () => {
    standIn.umbradb.fault('/chain/head', { kind: 'answer', answer: { status: 404, body: '<html>' } });

    expect(await failureOf(client.head())).toBeInstanceOf(UmbraAnswerError);
  });

  it('asks again after a cut body and after a server error', async () => {
    standIn.umbradb.fault('/chain/head', { kind: 'cut' }, 1);
    expect((await client.head()).height).toBe(0);

    standIn.umbradb.fault('/chain/head', { kind: 'answer', answer: refusal(500, 'internal-error') }, 3);
    expect((await client.head()).height).toBe(0);
    expect(standIn.umbradb.requests).toHaveLength(6);
  });

  it('stops reading an answer longer than it can be', async () => {
    const body = new Uint8Array(1_000_000);
    standIn.umbradb.fault(/masks/, { kind: 'answer', answer: { status: 200, body } });

    const error = await failureOf(client.area('shielded').masks('commitments', 0, 0, 0));
    expect(error).toBeInstanceOf(UmbraAnswerError);
    expect(error.message).toContain('is longer than');
  });

  it('refuses a manifest of another height than the one asked', async () => {
    standIn.append();
    const body = JSON.stringify(manifestOf('shielded', standIn.umbradb.chain));
    standIn.umbradb.fault('/shielded/0/manifest', { kind: 'answer', answer: { status: 200, body } });

    expect((await failureOf(client.area('shielded').manifestAt(0))).message).toContain('another height');
  });

  it('gives up on a server that is gone, and says what the system said', async () => {
    await standIn.umbradb.down();

    const error = await failureOf(client.head());

    expect(error).toBeInstanceOf(UmbraUnreachableError);
    expect(error.message).toContain('/chain/head');
  });

  it('ends a request whose answer does not come in time', async () => {
    standIn.umbradb.fault('/chain/head', { kind: 'slow', until: 1_000 });
    const hasty = openClient(standIn.umbradb.url, { requestMs: 30, requestRetryMs: 1 });

    const error = await failureOf(hasty.client.head());

    expect(error).toBeInstanceOf(UmbraUnreachableError);
    expect(error.message).toContain('30 ms');
  });

  it('stops for its caller at once, between two attempts too', async () => {
    standIn.umbradb.fault('/chain/head', { kind: 'answer', answer: { status: 500, body: '' } });
    const patient = openClient(standIn.umbradb.url, { requestRetryMs: 60_000, requestRetryMaxMs: 60_000 });
    const controller = new AbortController();
    const reason = new Error('no longer needed');
    const reading = failureOf(patient.client.head({ signal: controller.signal }));
    setTimeout(() => controller.abort(reason), 50);

    expect(await reading).toBe(reason);
    expect(standIn.umbradb.requests).toHaveLength(1);
  });

  it('refuses every read once the connection is closed, and sends nothing', async () => {
    standIn.umbradb.fault('/chain/head', { kind: 'slow', until: 1_000 });
    const reading = failureOf(client.head());
    setTimeout(close, 50);

    expect(await reading).toBeInstanceOf(ConnectionClosedError);
    expect(await failureOf(client.block(0, 'nothing'))).toBeInstanceOf(ConnectionClosedError);
    expect(standIn.umbradb.requests).toHaveLength(1);
  });

  it('records every attempt with its label and no value of the query', async () => {
    standIn.umbradb.fault('/unshielded/outputs', { kind: 'down' }, 1);
    const seen: string[] = [];
    client.meter.onRecord(({ route, tells, status }) => seen.push(`${route} ${tells} ${status ?? '-'}`));

    await client.unshieldedOutputs(ALICE);

    expect(seen).toEqual([
      '/unshielded/outputs?address&limit the unshielded address -',
      '/unshielded/outputs?address&limit the unshielded address 200',
    ]);
    const totals = client.meter.totals();
    expect(totals.requests).toBe(2);
    expect(totals.byRoute.get('/unshielded/outputs?address&limit')?.bytesDown).toBe(totals.bytesDown);
  });
});
