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
import { Intent, Transaction } from '@midnightntwrk/ledger-v9';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import type {
  Lifecycle,
  TransactionLifecycleService,
} from '@midnightntwrk/wallet-sdk-capabilities/transactionLifecycle';
import {
  type DefaultConfiguration,
  type InitParams,
  lifecycleTransactionTraits,
  type LifecycleTx,
} from '@midnightntwrk/wallet-sdk-facade';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RequestRecord } from '../../src/umbradb/types.js';
import { lifecycleService } from '../../src/wiring/lifecycle/service.js';
import type { UmbraConnection } from '../../src/wiring/types.js';
import { hash32, onlyLoopback, type StandInTransaction } from '../standin/index.js';
import { failureOf, until } from '../umbradb/setup.js';
import { connectTo, type Started, startWith } from '../unshielded/setup.js';

onlyLoopback();

type State = Lifecycle.LifecycleState;

const VERSION = ProtocolVersion.ProtocolVersion(2_001_100n);
const HOUR = 3_600_000;

describe('the lifecycle service', () => {
  let started: Started;
  let connection: UmbraConnection;
  let lines: string[];
  let requests: RequestRecord[];

  beforeEach(async () => {
    started = { standIn: await startWith(), stops: [] };
    lines = [];
    requests = [];
    connection = await connectTo(started, {
      onLog: (line) => lines.push(line),
      onRequest: (request) => requests.push(request),
    });
  });

  afterEach(async () => {
    for (const stop of started.stops) await stop();
    await started.standIn.close();
  });

  /** The service as the facade makes it, polling, with every state it gave of the one transaction in it. */
  const start = async (
    given: { readonly stored?: string; readonly now?: () => Date } = {},
    submit?: ReturnType<typeof transactionOf>,
  ): Promise<{ readonly service: TransactionLifecycleService<LifecycleTx>; readonly states: readonly State[] }> => {
    const make: NonNullable<InitParams<DefaultConfiguration>['transactionLifecycleService']> = lifecycleService(
      connection,
      given.stored,
    );
    // Type cast required because: the factory reads nothing of the configuration the facade gives it.
    const service = await make({} as never, { clock: { now: given.now ?? (() => new Date()) } });
    started.stops.unshift(() => service.stop());
    const states: State[] = [];
    service.state().subscribe(({ records }) => states.push(...records.map(({ state }) => state)));
    if (submit !== undefined) await service.submitted(submit);
    await service.start();
    return { service, states };
  };
  const tagsOf = (states: readonly State[]): readonly string[] => [...new Set(states.map(({ _tag }) => _tag))];
  const settled = (states: readonly State[]): State | undefined => states.find(({ _tag }) => _tag !== 'Submitted');
  const lookups = () => started.standIn.umbradb.requestsOf('/chain/transaction').length;

  it('confirms a transaction UmbraDB holds', async () => {
    const submitted = transactionOf(1);
    started.standIn.append({ transactions: [onChain(submitted)] });
    const { states } = await start({}, submitted);
    await until(() => settled(states) !== undefined);

    expect(tagsOf(states)).toEqual(['Submitted', 'Confirmed']);
    expect(requests.filter(({ tells }) => tells === 'a transaction the wallet prepared, by identifier')).toHaveLength(
      1,
    );
  });

  it.each<[string, Partial<StandInTransaction>, object]>([
    [
      'a failure',
      { outcome: 'failure', segments: [{ segment: 0, success: false }] },
      { status: 'FAILURE', segments: [] },
    ],
    [
      'a partial success, with its segments',
      {
        outcome: 'partial',
        segments: [
          { segment: 0, success: true },
          { segment: 1, success: false },
        ],
      },
      {
        status: 'PARTIAL_SUCCESS',
        segments: [
          { id: 0, success: true },
          { id: 1, success: false },
        ],
      },
    ],
  ])('rejects on %s', async (_what, given, verdict) => {
    const submitted = transactionOf(1);
    started.standIn.append({ transactions: [onChain(submitted, given)] });
    const { states } = await start({}, submitted);
    await until(() => settled(states) !== undefined);

    expect(settled(states)).toMatchObject({ _tag: 'Rejected', verdict });
  });

  it('takes only a regular transaction that carries every identifier', async () => {
    const submitted = transactionOf(2);
    const [first = '', second = ''] = submitted.identifiers;
    expect(second).not.toBe('');
    const chainOf = (label: string, identifiers: readonly string[], more: Partial<StandInTransaction> = {}) => ({
      ...onChain(submitted, more),
      hash: hash32(label),
      identifiers,
    });
    started.standIn.append({
      transactions: [
        chainOf('one of them', [first], { outcome: 'failure' }),
        chainOf('the other with another', [second, hash32('another')], { outcome: 'failure' }),
        chainOf('a system transaction', [first, second], { kind: 'system' }),
      ],
    });
    const { states } = await start({}, submitted);
    await until(() => lookups() > 2);
    expect(tagsOf(states)).toEqual(['Submitted']);

    started.standIn.append({ transactions: [chainOf('both, and one more', [first, hash32('more'), second])] });
    await until(() => settled(states) !== undefined);
    expect(tagsOf(states)).toEqual(['Submitted', 'Confirmed']);
  });

  it('keeps asking while UmbraDB does not have it, or is away', async () => {
    const submitted = transactionOf(1);
    const { states } = await start({}, submitted);
    await until(() => lookups() > 1);
    await started.standIn.umbradb.down();
    await until(() => lines.some((line) => line.includes('looked up')));
    expect(tagsOf(states)).toEqual(['Submitted']);

    started.standIn.append({ transactions: [onChain(submitted)] });
    await started.standIn.umbradb.up();
    await until(() => settled(states) !== undefined);
    expect(tagsOf(states)).toEqual(['Submitted', 'Confirmed']);
  });

  it('gives no verdict of a partial success without its segments', async () => {
    const submitted = transactionOf(1);
    started.standIn.append({ transactions: [onChain(submitted, { outcome: 'partial' })] });
    started.standIn.umbradb.fault('/chain/transaction', {
      kind: 'edit',
      edit: (text) => text.replace(/"segments":\[[^\]]*\]/, '"segments":null'),
    });
    const { states } = await start({}, submitted);
    await until(() => lookups() > 2);

    expect(tagsOf(states)).toEqual(['Submitted']);
  });

  it('expires a transaction by the facade’s clock', async () => {
    const clock = { ms: Date.now() };
    const { states } = await start({ now: () => new Date(clock.ms) }, transactionOf(1));
    await until(() => lookups() > 1);
    expect(tagsOf(states)).toEqual(['Submitted']);

    clock.ms += 2 * HOUR;
    await until(() => settled(states) !== undefined);
    expect(settled(states)).toMatchObject({ _tag: 'Rejected', verdict: { status: 'TTL_PASSED' } });
  });

  it('goes on from the records of an earlier session', async () => {
    const submitted = transactionOf(1);
    const before = await start({}, submitted);
    const stored = await before.service.serializeState();
    await before.service.stop();
    const asked = lookups();

    started.standIn.append({ transactions: [onChain(submitted)] });
    const { states } = await start({ stored });
    await until(() => settled(states) !== undefined);

    expect(tagsOf(states)).toEqual(['Submitted', 'Confirmed']);
    expect(lookups()).toBeGreaterThan(asked);
    expect((await failureOf(start({ stored: stored.slice(1) }))).message).toBe(
      'the stored transaction records cannot be read',
    );
  });

  it('asks nothing once it stopped', async () => {
    const { service } = await start({}, transactionOf(1));
    await until(() => lookups() > 1);
    await service.stop();
    const asked = lookups();
    await new Promise((resolve) => setTimeout(resolve, 1_200));

    expect(lookups()).toBe(asked);
  });
});

/** A real transaction of so many intents, each with an identifier, and what the facade tells the service of it. */
const transactionOf = (intents: number): Lifecycle.TransactionFacts<LifecycleTx> => {
  const ttl = new Date(Date.now() + HOUR);
  const transaction = Array.from({ length: intents }, () =>
    Transaction.fromPartsRandomized('undeployed', undefined, undefined, Intent.new(ttl)).eraseProofs(),
  ).reduce((merged, part) => merged.merge(part));
  const tx: LifecycleTx = { protocolVersion: VERSION, transaction, form: 'Erased' };
  const trait = lifecycleTransactionTraits(ProtocolVersion.V9NativeForkVersion).entries.find(({ range }) =>
    ProtocolVersion.withinRange(VERSION, range),
  )?.value;
  if (trait === undefined) throw new Error('no trait reads a ledger 9 transaction');
  return {
    tx,
    identifiers: trait.ids(tx),
    intentHashes: trait.intentHashes(tx),
    inputs: trait.inputs(tx),
    ttl,
    protocolVersion: VERSION,
  };
};

const onChain = (
  { identifiers }: Lifecycle.TransactionFacts<LifecycleTx>,
  given: Partial<StandInTransaction> = {},
): StandInTransaction => ({ hash: hash32('on the chain'), identifiers, ...given });
