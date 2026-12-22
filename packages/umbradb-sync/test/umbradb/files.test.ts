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
import { UmbraAnswerError, UmbraRefusalError } from '../../src/umbradb/errors.js';
import { hash32, onlyLoopback, type StandIn, startStandIn } from '../standin/index.js';
import { fileArea } from './file-area.js';
import { failureOf, openClient } from './setup.js';

onlyLoopback();

const PATH = '/shielded/0/file/commitments';

describe('a public file', () => {
  const file: { bytes: Uint8Array; etag?: string; partBytes?: number } = { bytes: new Uint8Array() };
  let standIn: StandIn;
  let close: () => void;
  let area: ReturnType<ReturnType<typeof openClient>['client']['area']>;

  beforeEach(async () => {
    Object.assign(file, { bytes: Uint8Array.from({ length: 100 }, (_, at) => at), partBytes: 40 });
    delete file.etag;
    standIn = await startStandIn({ areas: [fileArea(file)] });
    const opened = openClient(standIn.umbradb.url);
    area = opened.client.area('shielded');
    close = opened.close;
  });

  afterEach(async () => {
    close();
    await standIn.close();
  });

  it('is read from a byte to its end, in parts under the first answer’s tag', async () => {
    const tail = await area.fileTail('commitments', 0, 10);

    expect(tail).toMatchObject({ size: 100, height: 0, bytes: file.bytes.slice(10) });
    const asked = standIn.umbradb.requestsOf(PATH).map(({ headers }) => [headers['range'], headers['if-match']]);
    expect(asked).toEqual([
      ['bytes=10-', undefined],
      ['bytes=50-', `"${tail.etag}"`],
      ['bytes=90-', `"${tail.etag}"`],
    ]);
  });

  it('gives nothing when the copy is whole', async () => {
    expect(await area.fileTail('commitments', 0, 100)).toMatchObject({ size: 100, bytes: new Uint8Array() });
  });

  it('refuses a copy longer than the file', async () => {
    expect(await failureOf(area.fileTail('commitments', 0, 101))).toBeInstanceOf(UmbraAnswerError);
  });

  it('gives a refusal when the file changes between two parts', async () => {
    standIn.umbradb.fault(
      PATH,
      {
        kind: 'edit',
        edit: (text) => {
          file.etag = hash32('another version');
          return text;
        },
      },
      1,
    );

    const error = await failureOf(area.fileTail('commitments', 0, 0));

    expect(error).toBeInstanceOf(UmbraRefusalError);
    expect(error).toMatchObject({ status: 412, code: 'precondition-failed' });
  });

  it('takes the bytes asked from a whole file, when a server ignores the range', async () => {
    const whole = { status: 200, headers: { etag: `"${hash32('tag')}"` }, body: file.bytes };
    standIn.umbradb.fault(PATH, { kind: 'answer', answer: whole });

    expect((await area.fileTail('commitments', 0, 90)).bytes).toEqual(file.bytes.slice(90));
    expect(await area.fileRange('commitments', 0, 5, 9, hash32('tag'))).toEqual(file.bytes.slice(5, 9));
    expect(await failureOf(area.fileTail('commitments', 0, 101))).toBeInstanceOf(UmbraAnswerError);
  });

  it('is read between two bytes under the tag given', async () => {
    const { etag } = await area.fileTail('commitments', 0, 99);

    expect(await area.fileRange('commitments', 0, 20, 70, etag)).toEqual(file.bytes.slice(20, 70));
    expect(await area.fileRange('commitments', 0, 20, 20, etag)).toEqual(new Uint8Array());
    expect(await failureOf(area.fileRange('commitments', 0, 20, 70, hash32('old')))).toMatchObject({ status: 412 });
    expect(await failureOf(area.fileRange('commitments', 0, 90, 101, etag))).toBeInstanceOf(UmbraAnswerError);
  });

  it.each([
    ['another range', { 'content-range': 'bytes 0-3/100' }],
    ['a range longer than its body', { 'content-range': 'bytes 10-19/100' }],
    ['no range', {}],
  ])('refuses an answer that names %s', async (_what, headers) => {
    const answer = { status: 206, headers: { etag: `"${hash32('tag')}"`, ...headers }, body: 'four' };
    standIn.umbradb.fault(PATH, { kind: 'answer', answer });

    expect(await failureOf(area.fileTail('commitments', 0, 10))).toBeInstanceOf(UmbraAnswerError);
  });

  it('refuses a part of another version', async () => {
    const headers = { etag: `"${hash32('another')}"`, 'content-range': 'bytes 96-99/100' };
    standIn.umbradb.fault(PATH, { kind: 'answer', answer: { status: 206, headers, body: 'four' } });

    const error = await failureOf(area.fileRange('commitments', 0, 96, 100, hash32('tag')));
    expect(error.message).toContain('another version');
  });

  it('refuses an answer without a tag', async () => {
    const answer = { status: 206, headers: { 'content-range': 'bytes 96-99/100' }, body: 'four' };
    standIn.umbradb.fault(PATH, { kind: 'answer', answer });

    expect(await failureOf(area.fileTail('commitments', 0, 96))).toBeInstanceOf(UmbraAnswerError);
  });
});
