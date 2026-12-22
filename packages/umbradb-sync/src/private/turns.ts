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
import { orAborted } from '../umbradb/wait.js';

/**
 * Turns: one holder at a time, in the order asked. A pass keeps its turn until it is accepted or rejected, so nothing
 * else sees a state between two.
 */
export class Turns {
  #last: Promise<void> = Promise.resolve();

  /**
   * Resolves with what ends the turn, once every turn asked for before has ended. When the signal aborts first it
   * rejects with its reason, and the turn passes to the next one asked for.
   */
  async take(signal?: AbortSignal): Promise<() => void> {
    const before = this.#last;
    const turn = Promise.withResolvers<void>();
    this.#last = turn.promise;
    try {
      await orAborted(before, signal);
    } catch (error) {
      void before.then(turn.resolve);
      throw error;
    }
    return turn.resolve;
  }

  async run<A>(work: () => Promise<A>, signal?: AbortSignal): Promise<A> {
    const end = await this.take(signal);
    try {
      return await work();
    } finally {
      end();
    }
  }
}
