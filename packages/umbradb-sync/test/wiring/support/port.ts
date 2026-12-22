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
import type { ShieldedPort } from '../../../src/ports/types.js';
import type { Following } from '../../../src/ports/types.js';
import type { PassHead, SavedArea } from '../../../src/private/types.js';

/** A block's time as the ledger and the manifests have it: its whole second. */
export const ledgerMs = (timeMs: number): number => Math.floor(timeMs / 1000) * 1000;

type Outcome<Pass> = { readonly pass: Pass } | { readonly error: Error };

/** A port whose passes a test gives, one after another, and which keeps what the wiring did with each. */
export abstract class FakePort<Pass extends PassHead> {
  readonly accepted: Pass[] = [];
  readonly rejected: Pass[] = [];
  /** Called at each `demand`. */
  onDemand: () => void = () => undefined;
  demands = 0;
  isClosed = false;
  /** The private state it was opened from. */
  loaded: SavedArea | undefined;
  /** Set to make a roll back fail. */
  rejectError: Error | undefined;

  readonly #area: SavedArea['area'];
  readonly #outcomes: Outcome<Pass>[] = [];
  readonly #listeners = new Set<(following: Following) => void>();
  #waiting: ((outcome: Outcome<Pass>) => void) | undefined;
  #undecided: Pass | undefined;
  #following: Following = { live: true, reached: undefined, waiting: true, refused: undefined };

  constructor(area: SavedArea['area']) {
    this.#area = area;
  }

  give(pass: Pass): void {
    this.#outcome({ pass });
  }

  fail(error: Error): void {
    this.#outcome({ error });
  }

  /** Changes where the following stands. */
  follow(change: Partial<Following>): void {
    this.#following = { ...this.#following, ...change };
    this.#listeners.forEach((listener) => listener(this.#following));
  }

  /** Whether the wiring waits for a pass now. */
  get isAsked(): boolean {
    return this.#waiting !== undefined;
  }

  async pass(signal?: AbortSignal): Promise<Pass> {
    if (this.#waiting !== undefined) throw new Error('two passes were asked for at once');
    if (this.#undecided !== undefined) throw new Error('a pass was asked for before the last one was decided');
    const outcome = await new Promise<Outcome<Pass>>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('the pass was cancelled')), { once: true });
      const given = this.#outcomes.shift();
      if (given === undefined) this.#waiting = resolve;
      else resolve(given);
    });
    if ('error' in outcome) throw outcome.error;
    this.#undecided = outcome.pass;
    return outcome.pass;
  }

  accept(pass: Pass): void {
    this.#decide(pass);
    this.accepted.push(pass);
    this.forget(pass);
    this.follow({ reached: pass.height, waiting: !pass.complete, refused: undefined });
  }

  async reject(pass: Pass): Promise<void> {
    this.#decide(pass);
    this.rejected.push(pass);
    this.follow({ waiting: true });
    await Promise.resolve();
    if (this.rejectError !== undefined) throw this.rejectError;
  }

  demand(): void {
    this.demands += 1;
    this.onDemand();
  }

  following(): Following {
    return this.#following;
  }

  onFollowing(listener: (following: Following) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  stats(): ReturnType<ShieldedPort['stats']> {
    const passes = this.accepted.length;
    return { passes, failedPasses: 0, probes: 0, messages: 0, matches: 0, gaps: 0, lastReason: undefined };
  }

  save(): Promise<SavedArea> {
    const last = this.accepted.at(-1);
    if (last === undefined) {
      return this.loaded === undefined
        ? Promise.reject(new Error('there is no private state yet'))
        : Promise.resolve(this.loaded);
    }
    return Promise.resolve({
      area: this.#area,
      genesis: FakePort.genesis,
      height: last.height,
      eraFirstHeight: this.#area === 'dust' ? 0 : null,
      files: {
        entries: { from: 3, bytes: Uint8Array.of(1, 2, 3) },
        roots: { from: 0, bytes: Uint8Array.of(9), rewritten: true },
      },
      blobs: { masks: new Uint8Array(1_000).fill(7) },
      state: { queue: ['12', 34] },
    });
  }

  close(): Promise<void> {
    this.isClosed = true;
    return Promise.resolve();
  }

  /** Block 0's hash on the stand-in's chain. */
  static genesis = '';

  /** What an accepted pass gave of spends is in no later one. */
  protected abstract forget(pass: Pass): void;

  #decide(pass: Pass): void {
    if (this.#undecided !== pass) throw new Error('a pass was decided that was not the last one given');
    this.#undecided = undefined;
  }

  #outcome(outcome: Outcome<Pass>): void {
    const waiting = this.#waiting;
    this.#waiting = undefined;
    if (waiting === undefined) this.#outcomes.push(outcome);
    else waiting(outcome);
  }
}
