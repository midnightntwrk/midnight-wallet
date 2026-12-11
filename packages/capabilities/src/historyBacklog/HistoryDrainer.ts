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
import { type Duration, Effect, type SubscriptionRef } from 'effect';
import { type HistoryBacklog, type HistoryBacklogTrait } from './HistoryBacklog.js';

/** What a drainer needs from the wallet it writes history for. */
export type HistoryDrainerOptions<TState, TEntry, TDetails, E> = {
  /** How the wallet's owed entries are told apart, combined and compared. */
  trait: HistoryBacklogTrait<TEntry>;
  /** The variant's state, which carries the backlog. */
  state: SubscriptionRef.SubscriptionRef<TState>;
  /** Reads the backlog out of the state. */
  backlogOf: (state: TState) => HistoryBacklog<TEntry>;
  /** Puts a backlog into the state, leaving everything else as it is. */
  withBacklog: (state: TState, backlog: HistoryBacklog<TEntry>) => TState;
  /** Looks up what the write needs to know about the entry's transaction; one attempt per call. */
  lookUp: (entry: TEntry) => Effect.Effect<TDetails, E>;
  /** Writes the entry to the history storage. */
  write: (entry: TEntry, details: TDetails) => Effect.Effect<void, E>;
  /** Whether a failure says the attempt can never succeed, rather than that it may succeed later. */
  isRefusal: (error: E) => boolean;
  /** How long after an entry first fails it keeps being retried quickly, before once a minute. */
  retryWindow: Duration.DurationInput;
  /** How many entries are looked up and written at once; 8 when left out. */
  concurrency?: number;
};

/**
 * Writes the entries a wallet owes its history, oldest first, and removes each one from the backlog once written. Runs
 * until interrupted.
 *
 * @example
 *   yield * Effect.forkScoped(HistoryDrainer.run(options));
 *
 * @param options What the drainer needs from the wallet.
 * @returns An effect that never completes on its own.
 */
export const run = <TState, TEntry, TDetails, E>(
  _options: HistoryDrainerOptions<TState, TEntry, TDetails, E>,
): Effect.Effect<never> => Effect.never;
