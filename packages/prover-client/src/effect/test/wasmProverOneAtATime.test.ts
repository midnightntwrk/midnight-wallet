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
/** In a browser, proof workers share the page's memory, and the proofs of one transaction together exhaust it. */
import type { KeyMaterialProvider } from '@midnightntwrk/zkir-v2';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as WasmProver from '../WasmProver.js';

type Listener = (event: { data: unknown; message?: string }) => void;

const oneMinute = 60 * 1_000;
const aProof = new Uint8Array([1, 2, 3]);
const aCheckResult = [1n, undefined];

/** The preimages the page asks for; the worker below fails on the second kind. */
const provable = new Uint8Array([0]);
const unprovable = new Uint8Array([1]);

class CountedWorker {
  static provingTime = oneMinute;
  static running = 0;
  static mostRunning = 0;
  static requests = 0;

  readonly #listeners = new Map<string, Listener>();
  #terminated = false;

  constructor() {
    CountedWorker.running += 1;
    CountedWorker.mostRunning = Math.max(CountedWorker.mostRunning, CountedWorker.running);
    queueMicrotask(() => this.#listeners.get('message')?.({ data: { op: 'ready' } }));
  }

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, listener);
  }

  postMessage({ op, args }: { op: string; args: [Uint8Array] }): void {
    CountedWorker.requests += 1;
    setTimeout(
      () =>
        args[0][0] === unprovable[0]
          ? this.#listeners.get('message')?.({ data: { op: 'failure', message: 'cannot prove this' } })
          : this.#listeners.get('message')?.({
              data: { op: 'result', value: op === 'prove' ? Array.from(aProof) : aCheckResult },
            }),
      CountedWorker.provingTime,
    );
  }

  terminate(): void {
    if (!this.#terminated) CountedWorker.running -= 1;
    this.#terminated = true;
  }
}

/** A worker that answers its request by asking the page for something. */
class AskingWorker extends CountedWorker {
  readonly #asked: unknown;
  #ask: Listener = () => undefined;

  constructor(asked: unknown) {
    super();
    this.#asked = asked;
  }

  override addEventListener(type: string, listener: Listener): void {
    super.addEventListener(type, listener);
    if (type === 'message') this.#ask = listener;
  }

  override postMessage(): void {
    queueMicrotask(() => this.#ask({ data: this.#asked }));
  }
}

const workers = () => ({
  mostRunning: CountedWorker.mostRunning,
  running: CountedWorker.running,
  requests: CountedWorker.requests,
});

/** A prover of its own, as each wallet on a page has. */
const makeProvider = (lookupKey: KeyMaterialProvider['lookupKey'] = () => Promise.resolve(undefined)) =>
  Effect.runSync(
    WasmProver.create({
      startWorker: () => new CountedWorker(),
      keyMaterialProvider: { lookupKey, getParams: () => Promise.resolve(new Uint8Array()) },
    }),
  ).asProvingProvider();

const outcomeOf = <A>(operation: Promise<A>): Promise<A | string> => operation.catch((error: Error) => error.message);

describe('the bundled in-process prover, asked for several proofs at once in a browser', () => {
  beforeEach(() => {
    CountedWorker.provingTime = oneMinute;
    CountedWorker.running = 0;
    CountedWorker.mostRunning = 0;
    CountedWorker.requests = 0;
    vi.stubGlobal('Worker', CountedWorker);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('should run one worker at a time, across every prover on the page', async () => {
    const [one, another] = [makeProvider(), makeProvider()];
    const outcomes = Promise.all([
      outcomeOf(one.prove(provable, 'midnight/zswap/spend')),
      outcomeOf(one.prove(provable, 'midnight/zswap/output')),
      outcomeOf(another.prove(provable, 'midnight/dust/spend')),
      outcomeOf(another.check(provable, 'midnight/dust/spend')),
    ]);

    await vi.advanceTimersByTimeAsync(5 * oneMinute);

    expect(await outcomes).toEqual([aProof, aProof, aProof, aCheckResult]);
    expect(workers()).toMatchObject({ mostRunning: 1, running: 0, requests: 4 });
  });

  it('should go on to the next proof after one that fails, and report the failure as it was', async () => {
    const provider = makeProvider();
    const outcomes = Promise.all([
      outcomeOf(provider.prove(unprovable, 'midnight/zswap/output')),
      outcomeOf(provider.prove(provable, 'midnight/zswap/output')),
    ]);

    await vi.advanceTimersByTimeAsync(3 * oneMinute);

    expect(await outcomes).toEqual(['cannot prove this', aProof]);
    expect(workers()).toMatchObject({ mostRunning: 1, running: 0 });
  });

  it('should give each proof its full ten minutes, not counting the time it waited for its turn', async () => {
    CountedWorker.provingTime = 10 * oneMinute - 1;
    const provider = makeProvider();
    const outcomes = Promise.all([
      outcomeOf(provider.prove(provable, 'midnight/zswap/output')),
      outcomeOf(provider.prove(provable, 'midnight/zswap/output')),
    ]);

    await vi.advanceTimersByTimeAsync(20 * oneMinute);

    expect(await outcomes).toEqual([aProof, aProof]);
    expect(CountedWorker.mostRunning).toBe(1);
  });

  it('should stop the worker of a proof that runs out of time, and go on to the next one', async () => {
    CountedWorker.provingTime = 11 * oneMinute;
    const provider = makeProvider();
    const tooSlow = outcomeOf(provider.prove(provable, 'midnight/zswap/output'));
    await vi.advanceTimersByTimeAsync(oneMinute);
    CountedWorker.provingTime = oneMinute;
    const next = outcomeOf(provider.prove(provable, 'midnight/zswap/output'));

    await vi.advanceTimersByTimeAsync(11 * oneMinute);

    expect(await Promise.all([tooSlow, next])).toEqual(['prove action timed out', aProof]);
    expect(workers()).toMatchObject({ mostRunning: 1, running: 0 });
  });

  it('should not hold up other proofs while the key material of one never arrives', async () => {
    const stalled = outcomeOf(makeProvider(() => new Promise(() => undefined)).prove(provable, 'midnight/dust/spend'));
    const healthy = outcomeOf(makeProvider().prove(provable, 'midnight/zswap/output'));

    await vi.advanceTimersByTimeAsync(2 * oneMinute);
    expect(await Promise.race([healthy, Promise.resolve('still waiting')])).toEqual(aProof);

    await vi.advanceTimersByTimeAsync(9 * oneMinute);
    expect(await stalled).toBe('prove action timed out');
  });

  it('should refuse a proof with the very error its key material provider throws', async () => {
    const thrown = new RangeError('no such circuit');
    const provider = makeProvider(() => {
      throw thrown;
    });

    await expect(provider.prove(provable, 'midnight/zswap/output')).rejects.toBe(thrown);
  });

  it.each([
    { asked: { op: 'getParams', k: 14 }, what: 'parameters' },
    { asked: { op: 'lookupKey', keyLocation: 'another circuit' }, what: 'another key' },
  ])('should not hold up other proofs when reading $what for one throws', async ({ asked }) => {
    const failsToRead = (): never => {
      throw new Error('cannot read that');
    };
    const provider = Effect.runSync(
      WasmProver.create({
        startWorker: () => new AskingWorker(asked),
        keyMaterialProvider: {
          lookupKey: (location) => (location === 'another circuit' ? failsToRead() : Promise.resolve(undefined)),
          getParams: failsToRead,
        },
      }),
    ).asProvingProvider();
    const outcomes = Promise.all([
      outcomeOf(provider.prove(provable, 'midnight/zswap/output')),
      outcomeOf(makeProvider().prove(provable, 'midnight/zswap/output')),
    ]);

    await vi.advanceTimersByTimeAsync(2 * oneMinute);

    expect(await Promise.race([outcomes, Promise.resolve('still waiting')])).toEqual(['cannot read that', aProof]);
  });

  it('should run them all together in Node, which has no page to share memory with', async () => {
    vi.stubGlobal('Worker', undefined);
    const provider = makeProvider();
    const outcomes = Promise.all([1, 2, 3, 4].map(() => outcomeOf(provider.prove(provable, 'midnight/zswap/output'))));

    await vi.advanceTimersByTimeAsync(oneMinute);

    expect(await outcomes).toEqual([aProof, aProof, aProof, aProof]);
    expect(CountedWorker.mostRunning).toBe(4);
  });
});
