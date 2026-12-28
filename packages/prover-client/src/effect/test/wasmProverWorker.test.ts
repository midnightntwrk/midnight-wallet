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
 * Whether the in-process prover and its worker reach each other in a browser. There, a bundled worker registers its
 * listener only once its WebAssembly has loaded, and a message that arrives before then is lost; and a promise the
 * worker leaves rejected is not reported to the page.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveProofs, type ZkirRuntime } from '../../proof-worker-loop.js';
import type { ProverClient } from '../ProverClient.js';
import * as WasmProver from '../WasmProver.js';

type Listener = (event: { data: unknown; message?: string }) => void;

const wasmLoadTime = 1_000;
const tenMinutes = 10 * 60 * 1_000;

const aProof = new Uint8Array([1, 2, 3]);
const aCheckResult = [1n, undefined];

/** One end of a worker's channel: a message is delivered to whoever listens when it arrives, and is lost otherwise. */
const makeEndpoint = () => {
  const listeners = new Set<Listener>();
  return {
    addEventListener: (type: string, listener: Listener) => void (type === 'message' && listeners.add(listener)),
    removeEventListener: (_type: string, listener: Listener) => void listeners.delete(listener),
    deliver: (data: unknown) =>
      queueMicrotask(() => [...listeners].forEach((listener) => listener({ data: structuredClone(data) }))),
  };
};

/**
 * A browser's `Worker` whose script takes {@link wasmLoadTime} to load its WebAssembly. It then runs the package's own
 * worker loop, on a runtime that answers at once.
 */
class SlowlyLoadingWorker {
  static script: () => void = () => undefined;

  readonly #page = makeEndpoint();
  readonly #worker = makeEndpoint();

  readonly addEventListener = this.#page.addEventListener;

  constructor() {
    vi.stubGlobal('addEventListener', this.#worker.addEventListener);
    vi.stubGlobal('removeEventListener', this.#worker.removeEventListener);
    vi.stubGlobal('postMessage', this.#page.deliver);
    setTimeout(() => SlowlyLoadingWorker.script(), wasmLoadTime);
  }

  postMessage(data: unknown): void {
    this.#worker.deliver(data);
  }

  terminate(): void {}
}

/** Has every worker run the package's own worker loop on the given runtime. */
const runWorkersOn = (runtime: ZkirRuntime): void => {
  SlowlyLoadingWorker.script = () => serveProofs(runtime);
};

/** A worker whose script cannot be loaded: a browser reports that as an error event with no message. */
class UnreachableWorker {
  addEventListener(type: string, listener: (event: { data: undefined; message: undefined }) => void): void {
    if (type === 'error') queueMicrotask(() => listener({ data: undefined, message: undefined }));
  }
  postMessage(): void {}
  terminate(): void {}
}

type Answer = Readonly<{ type: 'message' | 'error'; event: Parameters<Listener>[0] }>;

/** A worker that answers its request with one event, and remembers whether it was stopped. */
class AnsweringWorker {
  terminated = false;
  readonly #listeners = new Map<string, Listener>();
  readonly #answer: Answer;

  constructor(answer: Answer) {
    this.#answer = answer;
  }

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, listener);
    if (type === 'message') queueMicrotask(() => listener({ data: { op: 'ready' } }));
  }

  postMessage(): void {
    this.#listeners.get(this.#answer.type)?.(this.#answer.event);
  }

  terminate(): void {
    this.terminated = true;
  }
}

/** A new prover's provider, which starts its workers as told. */
const proverWith = (
  startWorker: ProverClient.WasmConfig['startWorker'] & {},
  keyMaterialProvider: ProverClient.WasmConfig['keyMaterialProvider'] = {
    lookupKey: () => Promise.resolve(undefined),
    getParams: () => Promise.resolve(new Uint8Array()),
  },
) => Effect.runSync(WasmProver.create({ startWorker, keyMaterialProvider })).asProvingProvider();

/** Asks a new prover for one operation, and returns its result, or the message it was refused with. */
const outcomeOf = (op: 'check' | 'prove'): Promise<unknown> =>
  proverWith(() => new SlowlyLoadingWorker())
    [op](new Uint8Array(), 'midnight/zswap/output')
    .catch((error: Error) => error.message);

describe('the bundled in-process prover and its worker, in a browser', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', SlowlyLoadingWorker);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { op: 'check', expected: aCheckResult },
    { op: 'prove', expected: aProof },
  ] as const)(
    'should complete a $op, because the request waits until the worker is listening',
    async ({ op, expected }) => {
      runWorkersOn({ check: () => Promise.resolve(aCheckResult), prove: () => Promise.resolve(aProof) });
      const outcome = outcomeOf(op);

      await vi.advanceTimersByTimeAsync(tenMinutes);

      expect(await outcome).toEqual(expected);
    },
  );

  it.each([
    { op: 'check', thrown: new Error('failed to fill whole buffer'), kind: 'an error' },
    { op: 'prove', thrown: new Error('failed to fill whole buffer'), kind: 'an error' },
    { op: 'prove', thrown: 'failed to fill whole buffer', kind: 'a string' },
  ] as const)(
    'should refuse a $op with the reason its worker gives as $kind, instead of timing out',
    async ({ op, thrown }) => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a runtime can reject with a string
      const refuse = () => Promise.reject(thrown);
      runWorkersOn({ check: refuse, prove: refuse });
      const outcome = outcomeOf(op);

      await vi.advanceTimersByTimeAsync(tenMinutes);

      expect(await outcome).toBe('failed to fill whole buffer');
    },
  );

  it.each([
    {
      when: 'it reports an error',
      answer: { type: 'error', event: { data: undefined, message: 'out of memory' } },
      reason: 'out of memory',
    },
    {
      when: 'a key it asks for cannot be read',
      answer: { type: 'message', event: { data: { op: 'lookupKey', keyLocation: 'another circuit' } } },
      reason: 'no such key',
    },
    {
      when: 'the parameters it asks for cannot be read',
      answer: { type: 'message', event: { data: { op: 'getParams', k: 14 } } },
      reason: 'no such parameters',
    },
  ] as const)(
    'should stop the worker and give the reason when $when, so its memory is freed',
    async ({ answer, reason }) => {
      const worker = new AnsweringWorker(answer);
      const prover = proverWith(() => worker, {
        lookupKey: (location) =>
          location === 'another circuit' ? Promise.reject(new Error('no such key')) : Promise.resolve(undefined),
        getParams: () => Promise.reject(new Error('no such parameters')),
      });

      await expect(prover.prove(new Uint8Array(), 'midnight/zswap/output')).rejects.toThrow(reason);
      expect(worker.terminated).toBe(true);
    },
  );

  it.each([
    {
      how: 'reports an error without a reason, as when its script is missing from the build',
      startWorker: () => new UnreachableWorker(),
      cause: undefined,
    },
    {
      how: 'cannot be created, as when its script is on another origin',
      startWorker: () => {
        throw new Error('cannot be accessed from origin');
      },
      cause: 'cannot be accessed from origin',
    },
  ])('should say how to pass the workers in when one $how', async ({ startWorker, cause }) => {
    const refusal = await proverWith(startWorker)
      .prove(new Uint8Array(), 'midnight/zswap/output')
      .catch((error: Error) => error);

    expect(refusal).toMatchObject({ message: expect.stringContaining('wallet-sdk-prover-client/browser') as string });
    expect((refusal as { cause?: Error }).cause?.message).toBe(cause);
  });
});
