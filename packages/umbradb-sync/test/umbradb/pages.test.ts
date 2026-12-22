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
import { UmbraAnswerError, UmbraUnreachableError } from '../../src/umbradb/errors.js';
import type { UmbraClient } from '../../src/umbradb/types.js';
import { hash32, NIGHT, onlyLoopback, type StandIn, startStandIn } from '../standin/index.js';
import { failureOf, openClient } from './setup.js';

const ALICE = 'mn_addr_undeployed1alice';

onlyLoopback();

const output = (label: string) => ({
  intentHash: hash32(label),
  outputNo: 0,
  owner: ALICE,
  tokenType: NIGHT,
  value: 5n,
});

describe('a read over many pages', () => {
  let standIn: StandIn;
  let client: UmbraClient;
  let close: () => void;

  const labels = ['a', 'b', 'c', 'd', 'e', 'f'];
  const pageRequests = (path: string) => standIn.umbradb.requestsOf(path).length;

  beforeEach(async () => {
    standIn = await startStandIn();
    ({ client, close } = openClient(standIn.umbradb.url));
    standIn.umbradb.limits.pageRows = 1;
    standIn.append({ transactions: [{ hash: hash32('t'), created: labels.map(output) }] });
  });

  afterEach(async () => {
    close();
    await standIn.close();
  });

  it('refuses a cursor that was given before', async () => {
    const cursors: string[] = [];
    standIn.umbradb.fault('/unshielded/changes', {
      kind: 'edit',
      edit: (text) => {
        cursors.push(/"nextCursor":"([^"]+)"/.exec(text)?.[1] ?? '');
        return text.replace(/"nextCursor":"[^"]+"/, `"nextCursor":"${cursors[0]}"`);
      },
    });

    expect(await failureOf(client.unshieldedChanges(ALICE, 0))).toBeInstanceOf(UmbraAnswerError);
    expect(pageRequests('/unshielded/changes')).toBe(2);
  });

  it.each([
    ['/unshielded/outputs', 'an output that came before', 2],
    ['/unshielded/changes', 'an output that came twice before', 3],
  ])('refuses, on %s, a page with %s', async (path, _what, pages) => {
    const first: string[] = [];
    standIn.umbradb.fault(path, {
      kind: 'edit',
      edit: (text) => {
        first.push(/"outputs":\[.*\]/.exec(text)?.[0] ?? '');
        return text.replace(/"outputs":\[.*\]/, first[0] ?? '');
      },
    });
    const read = path.endsWith('outputs') ? client.unshieldedOutputs(ALICE) : client.unshieldedChanges(ALICE, 0);

    expect(await failureOf(read)).toBeInstanceOf(UmbraAnswerError);
    expect(pageRequests(path)).toBe(pages);
  });

  it('gives up when all the pages together take too long', async () => {
    const hurried = openClient(standIn.umbradb.url, { pagedReadMs: 200 });
    standIn.umbradb.fault('/unshielded/outputs', { kind: 'slow', until: 80 });

    const failure = await failureOf(hurried.client.unshieldedOutputs(ALICE));
    hurried.close();
    expect(failure).toBeInstanceOf(UmbraUnreachableError);
    expect(failure.message).toBe('UmbraDB did not give all of /unshielded/outputs within 200 ms');
    expect(pageRequests('/unshielded/outputs')).toBeLessThan(labels.length);
  });
});
