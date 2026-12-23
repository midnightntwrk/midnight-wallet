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
/** Who waits for a part's next pass: a spend whose state is too old for it. */
import type { Timing } from '../../umbradb/timing.js';
import { wait } from '../../umbradb/wait.js';

/** The private read a payment waited for failed or did not come: the payment can be tried again. */
export class PassFailedError extends Error {
  override readonly name = 'PassFailedError';
}

interface Waiter {
  readonly above: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

export class PassWaiters {
  readonly #timing: Pick<Timing, 'passWatchdogMs'>;
  readonly #waiters = new Set<Waiter>();

  constructor(timing: Pick<Timing, 'passWatchdogMs'>) {
    this.#timing = timing;
  }

  get isEmpty(): boolean {
    return this.#waiters.size === 0;
  }

  /** Resolves once a pass above `height` was applied. Rejects with what `fail` is given, and after `passWatchdogMs`. */
  async above(height: number): Promise<void> {
    const overdue = new AbortController();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const waiter: Waiter = { above: height, resolve, reject };
    this.#waiters.add(waiter);
    void wait(this.#timing.passWatchdogMs, overdue.signal).then(
      () => reject(new PassFailedError('no pass ended in time')),
      () => undefined,
    );
    try {
      await promise;
    } finally {
      this.#waiters.delete(waiter);
      overdue.abort();
    }
  }

  /** The wallet holds a pass of this height. */
  passed(height: number): void {
    [...this.#waiters].filter(({ above }) => height > above).forEach(({ resolve }) => resolve());
  }

  /** The next pass will not come, or was not applied. */
  fail(error: Error): void {
    [...this.#waiters].forEach(({ reject }) => reject(error));
  }
}
