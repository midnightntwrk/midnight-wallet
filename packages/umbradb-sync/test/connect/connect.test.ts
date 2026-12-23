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
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodePlatform } from '../../src/platform/node.js';
import type { RequestRecord } from '../../src/umbradb/types.js';
import { connectOn } from '../../src/wiring/connect.js';
import { ConnectError, type ConnectOptions, type UmbraConnection } from '../../src/wiring/types.js';
import {
  type Fault,
  hash32,
  manifestArea,
  onlyLoopback,
  refusal,
  type StandIn,
  StandInChain,
  startStandIn,
} from '../standin/index.js';
import { failureOf, quick, until } from '../umbradb/setup.js';

onlyLoopback();

const connect = connectOn({ ...nodePlatform, privacyBlocks: () => undefined }, { ...quick, requestRetryMs: 1 });

describe('connect', () => {
  let standIn: StandIn;
  let open: UmbraConnection[];

  const start = async (chain = new StandInChain()): Promise<StandIn> =>
    startStandIn({ chain, areas: [manifestArea('shielded', chain), manifestArea('dust', chain)] });
  const options = (given: Partial<ConnectOptions> = {}): ConnectOptions => ({
    umbradbUrl: standIn.umbradb.url,
    nodeRpcUrl: standIn.node.url,
    networkId: 'undeployed',
    ledger9From: ProtocolVersion.V9NativeForkVersion,
    ...given,
  });
  const connected = async (given?: Partial<ConnectOptions>): Promise<UmbraConnection> => {
    const connection = await connect(options(given));
    open.push(connection);
    return connection;
  };
  const refused = async (given?: Partial<ConnectOptions>): Promise<string> => {
    const error = await failureOf(connect(options(given)));
    return error instanceof ConnectError ? error.code : error.message;
  };

  beforeEach(async () => {
    open = [];
    standIn = await start();
  });

  afterEach(async () => {
    await Promise.all(open.map((connection) => connection.close()));
    await standIn.close();
  });

  it('gives what its checks read, with the defaults of the options', async () => {
    standIn.append();
    const connection = await connected();

    expect(connection.options).toEqual({
      umbradbUrl: standIn.umbradb.url,
      nodeRpcUrl: standIn.node.url,
      networkId: 'undeployed',
      ledger9From: ProtocolVersion.V9NativeForkVersion,
      threads: 8,
      privacyBlocks: { blocks: 0, spread: 0 },
      retrySeconds: 30,
      dustAutoRead: false,
      maxBehindBlocks: 5,
      history: true,
      historyBeforeSession: false,
      shielded: true,
    });
    expect(connection.genesis).toBe(standIn.umbradb.chain.at(0).hash);
    expect(connection.head.height).toBe(1);
    expect(connection.protocolVersion).toBe(2_001_100n);
    expect(connection.eraFirstHeight).toBe(0);
    expect(connection.globalTtlSeconds).toBe(1_209_600);
    expect(connection.shieldedRootTtlSeconds).toBe(1_209_600);
    expect(connection.blocks.at(1)?.hash).toBe(standIn.umbradb.chain.at(1).hash);
    expect(connection.port).toMatchObject({ threads: 8, retrySeconds: 30, dustAutoRead: false });
    expect(connection.ended).toBeUndefined();
  });

  it('tells UmbraDB nothing of the wallet’s', async () => {
    const seen: RequestRecord[] = [];
    await connected({ onRequest: (request) => seen.push(request) });

    expect(new Set(seen.map(({ tells }) => tells))).toEqual(new Set(['nothing', 'a client follows the chain']));
    expect(new Set(seen.map(({ server }) => server))).toEqual(new Set(['umbradb', 'node']));
  });

  it('reads every height a frame names', async () => {
    const connection = await connected();
    await until(() => connection.topics.connected);
    standIn.append();
    await until(() => connection.blocks.height === 1);

    standIn.umbradb.sockets.cut();
    standIn.append();
    standIn.append();
    await until(() => connection.blocks.height === 3);

    expect(connection.blocks.range()).toEqual({ from: 0, to: 3 });
  });

  it.each<[string, string, (at: StandIn) => unknown]>([
    ['UmbraDB is away', 'umbradb-unreachable', (at) => at.umbradb.down()],
    [
      'UmbraDB is not ready',
      'umbradb-unreachable',
      (at) => at.umbradb.fault('/shielded/manifest', answer(503, 'not-ready')),
    ],
    ['the node is away', 'node-unreachable', (at) => at.node.down()],
    ['the node stops answering', 'node-unreachable', (at) => at.node.fault('chain_getBlockHash', { kind: 'down' })],
    [
      'UmbraDB redirects',
      'bad-response',
      (at) => at.umbradb.fault(/./, { kind: 'redirect', to: 'http://127.0.0.1:9/' }),
    ],
    ['the node redirects', 'bad-response', (at) => at.node.fault(/./, { kind: 'redirect', to: 'http://127.0.0.1:9/' })],
    [
      'UmbraDB’s head is malformed',
      'bad-response',
      (at) => at.umbradb.fault('/chain/head', edit('"height"', '"heights"')),
    ],
    [
      'block 0 is malformed',
      'bad-response',
      (at) => at.umbradb.fault('/chain/block', edit('"hash":"0x', '"hash":"0xzz')),
    ],
    [
      'a manifest is malformed',
      'bad-response',
      (at) => at.umbradb.fault('/dust/manifest', edit('"format":1', '"format":2')),
    ],
    ['the node’s genesis is malformed', 'bad-response', (at) => at.node.fault('chain_getBlockHash', edit('"0x', '"'))],
    [
      'the node’s genesis is another',
      'wrong-chain',
      (at) => at.node.fault('chain_getBlockHash', edit(/0x\w+/, `0x${hash32('x')}`)),
    ],
    [
      'the shielded files are of another chain',
      'wrong-chain',
      (at) => at.umbradb.fault('/shielded/manifest', edit(/"genesis":"\w+"/, `"genesis":"${hash32('x')}"`)),
    ],
    [
      'the Dust files are of another chain',
      'wrong-chain',
      (at) => at.umbradb.fault('/dust/manifest', edit(/"genesis":"\w+"/, `"genesis":"${hash32('x')}"`)),
    ],
    [
      'UmbraDB’s addresses are of another network',
      'wrong-chain',
      (at) => at.umbradb.fault('/unshielded/changes', answer(400, 'invalid-request')),
    ],
    [
      'the shielded module does not run',
      'module-not-served',
      (at) => at.umbradb.fault('/shielded/manifest', answer(404, 'not-found')),
    ],
    [
      'the unshielded module does not run',
      'module-not-served',
      (at) => at.umbradb.fault('/unshielded/changes', answer(404, 'not-found')),
    ],
    [
      'identifiers are not stored',
      'module-not-served',
      (at) => at.umbradb.fault('/chain/transaction', answer(400, 'identifiers-unavailable')),
    ],
    [
      'blocks come without their parts',
      'module-not-served',
      (at) => at.umbradb.fault('/chain/blocks', answer(400, 'part-unavailable')),
    ],
    [
      'a file is not named',
      'module-not-served',
      (at) => at.umbradb.fault('/shielded/manifest', edit(/,"date-map":\{[^}]*\}/, '')),
    ],
    [
      'a table is not served',
      'module-not-served',
      (at) =>
        at.umbradb.fault(
          '/shielded/manifest',
          edit(
            '"fileBytes":7,"tableBytes":33,"entries":300,"tables":1,"rows":2048,"cols":2048',
            '"fileBytes":7,"entries":300',
          ),
        ),
    ],
  ])('fails when %s', async (_what, code, happen) => {
    await happen(standIn);

    expect(await refused()).toBe(code);
    expect(standIn.umbradb.sockets.opened).toBe(0);
  });

  it('asks nothing shielded without the shielded part, which UmbraDB then need not serve', async () => {
    standIn.umbradb.fault(/^\/shielded\//, answer(404, 'not-found'));
    expect(await refused()).toBe('module-not-served');

    const before = standIn.umbradb.requestsOf(/^\/shielded\//).length;
    const connection = await connected({ shielded: false });
    expect(connection.options.shielded).toBe(false);
    expect(standIn.umbradb.requestsOf(/^\/shielded\//)).toHaveLength(before);
  });

  it('still needs the Dust files without the shielded part', async () => {
    standIn.umbradb.fault('/dust/manifest', answer(404, 'not-found'));
    expect(await refused({ shielded: false })).toBe('module-not-served');
  });

  it('refuses a chain before ledger 9, and asks no private-sync route', async () => {
    await standIn.close();
    standIn = await start(new StandInChain({ protocolVersion: 1_000_300 }));

    expect(await refused()).toBe('before-ledger-9');
    expect(standIn.umbradb.requests.map(({ path }) => path)).toEqual(['/chain/head']);
  });

  it.each([
    ['preprod', 'Midnight Preprod', true],
    ['mainnet', 'Midnight Mainnet', true],
    ['preview', 'Midnight Preview', true],
    ['qanet', 'Midnight QANet', true],
    ['undeployed', 'Midnight Undeployed', true],
    ['undeployed', 'undeployed1', true],
    ['my-chain', 'Development', true],
    ['preprod', 'Midnight Preview', false],
    ['preprod', 'Midnight Undeployed', false],
    ['preprod', 'Preprod', false],
    ['undeployed', 'Midnight Preprod', false],
  ])('with network id %s and a node named %s connects: %s', async (networkId, chainName, isTaken) => {
    standIn.node.chainName = chainName;

    const outcome = isTaken ? (await connected({ networkId })).options.networkId : await refused({ networkId });

    expect(outcome).toBe(isTaken ? networkId : 'wrong-chain');
  });

  it.each<[string, Partial<ConnectOptions>]>([
    ['privacyBlocks', { privacyBlocks: '10' }],
    ['privacyBlocks', { privacyBlocks: '10 5 1' }],
    ['privacyBlocks', { privacyBlocks: '-1 5' }],
    ['privacyBlocks', { privacyBlocks: ' 1 5' }],
    ['privacyBlocks', { privacyBlocks: '1.5 0' }],
    ['threads', { threads: 0 }],
    ['retrySeconds', { retrySeconds: 0 }],
    ['maxBehindBlocks', { maxBehindBlocks: -1 }],
    ['umbradbUrl', { umbradbUrl: 'ws://127.0.0.1:1' }],
    ['nodeRpcUrl', { nodeRpcUrl: '127.0.0.1' }],
    ['networkId', { networkId: '' }],
  ])('refuses a wrong %s before any request', async (name, given) => {
    const error = await failureOf(connect(options(given)));

    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toContain(name);
    expect(standIn.umbradb.requests).toHaveLength(0);
  });

  it('takes the privacy wait from the option, else from the platform', async () => {
    const connection = await connected({ privacyBlocks: '10 5' });
    expect(connection.port.privacyBlocks).toEqual({ blocks: 10, spread: 5 });

    const onPlatform = connectOn({ ...nodePlatform, privacyBlocks: () => '3 2' }, quick);
    const other = await onPlatform(options());
    open.push(other);
    expect(other.port.privacyBlocks).toEqual({ blocks: 3, spread: 2 });
  });

  it('sends every HTTP request through the fetch of the options, its ports’ too', async () => {
    const urls: string[] = [];
    const logged: typeof fetch = (input, init) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return fetch(input, init);
    };
    const connection = await connected({ fetch: logged });
    await connection.node.finalized();

    expect(urls).toHaveLength(standIn.umbradb.requests.length + standIn.node.calls.length);
    expect(connection.port.platform.fetch).toBe(logged);
  });

  it('goes on when a hook of the application throws', async () => {
    const failing = (): never => {
      throw new Error('the application’s own');
    };
    const connection = await connected({ onRequest: failing, onLog: failing });
    connection.log('a line');
    expect((await connection.client.head()).height).toBe(0);
  });

  it('gives log lines without what looks like a key', async () => {
    const lines: string[] = [];
    const connection = await connected({ onLog: (line) => lines.push(line) });
    connection.log(`read ${hash32('nonce')}`);
    expect(lines).toEqual(['read <hex>']);
  });

  it('reads the node’s finalized head at most once in nodeHeadMs', async () => {
    const connection = await connected();
    standIn.append();
    const before = standIn.node.calls.length;

    const [first, joined] = await Promise.all([connection.node.finalized(), connection.node.finalized()]);
    await connection.node.finalized();
    expect(first).toEqual({ height: 1, hash: standIn.umbradb.chain.at(1).hash });
    expect(joined).toBe(first);
    expect(standIn.node.calls.length - before).toBe(2);

    standIn.append();
    await new Promise((resolve) => setTimeout(resolve, quick.nodeHeadMs));
    expect((await connection.node.finalized()).height).toBe(2);
  });

  describe('an open connection', () => {
    const endOf = async (happen: (connection: UmbraConnection) => unknown): Promise<ConnectError> => {
      const connection = await connected();
      const ends: ConnectError[] = [];
      connection.onEnd((error) => ends.push(error));
      await until(() => connection.topics.connected);
      await happen(connection);
      await until(() => ends.length > 0);
      expect(ends).toHaveLength(1);
      expect(connection.ended).toBe(ends[0]);
      expect(await failureOf(connection.client.head())).toBe(ends[0]);
      return ends[0] ?? new ConnectError('bad-response', 'none');
    };

    it('ends when the protocol version changes', async () => {
      const error = await endOf(() => standIn.append({ protocolVersion: 2_002_000 }));
      expect(error.message).toContain('protocol version');
    });

    it('ends when a manifest names another Dust era', async () => {
      const error = await endOf((connection) => {
        standIn.append();
        standIn.umbradb.fault('/dust/1/manifest', edit('"eraFirstHeight":0', '"eraFirstHeight":1'));
        return connection.client.area('dust').manifestAt(1);
      });
      expect(error.message).toContain('Dust era');
    });

    it('ends when UmbraDB comes back with another chain', async () => {
      const error = await endOf(() => {
        standIn.umbradb.fault('/chain/block', edit(standIn.umbradb.chain.at(0).hash, hash32('another')));
        standIn.umbradb.sockets.cut();
      });
      expect(error.message).toContain('another chain');
    });

    it('releases what was registered, then its socket and requests, once', async () => {
      const connection = await connected();
      await until(() => connection.topics.connected);
      const released: string[] = [];
      connection.onClose(async () => {
        released.push(`the socket is ${connection.topics.connected ? 'open' : 'closed'}`);
        await connection.client.head();
        released.push('a request still answers');
      });
      connection.onClose(() => Promise.reject(new Error('a part that fails')));

      await Promise.all([connection.close(), connection.close()]);

      expect(released).toEqual(['the socket is open', 'a request still answers']);
      await until(() => standIn.umbradb.sockets.held.length === 0);
      expect(connection.topics.connected).toBe(false);
      expect((await failureOf(connection.client.head())).name).toBe('ConnectionClosedError');
      expect(connection.ended).toBeUndefined();
    });
  });
});

const answer = (status: number, code: string): Fault => ({ kind: 'answer', answer: refusal(status, code) });

const edit = (found: string | RegExp, instead: string): Fault => ({
  kind: 'edit',
  edit: (text) => {
    const edited = text.replace(found, instead);
    if (edited === text) throw new Error('the stand-in’s answer has nothing to edit');
    return edited;
  },
});
