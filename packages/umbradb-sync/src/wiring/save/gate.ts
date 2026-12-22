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
 * Holds one part's updates back while its wallet is read (a save) or a spend is dated and built. An update waits, it is
 * not lost: the part's stream goes on where it stood.
 */
import { Deferred, Effect, Exit, Ref, Scope, Stream } from 'effect';

export interface UpdateGate {
  /**
   * No update is applied while the scope is open. It opens once the update that is being applied has ended. One holder
   * has the gate at a time, in the order they asked for it; waiting for it can be interrupted.
   */
  readonly hold: Effect.Effect<void, never, Scope.Scope>;
}

export const makeUpdateGate = (): UpdateGate => {
  /** Ends when the last one that asked for the gate has given it back. */
  const last = Ref.unsafeMake<Effect.Effect<void>>(Effect.void);
  return {
    hold: Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const over = yield* Deferred.make<void>();
        const release = Deferred.succeed(over, undefined);
        const before = yield* Ref.getAndSet(last, Deferred.await(over));
        yield* restore(before).pipe(Effect.onInterrupt(() => Effect.forkDaemon(Effect.zipRight(before, release))));
        yield* Effect.addFinalizer(() => release);
      }),
    ),
  };
};

/**
 * `updates`, given while the gate is held. What a pull gave counts as applied when the next pull comes, which is when
 * the SDK has put it into the wallet's state.
 *
 * @param settled Runs after an update was applied, or the stream was stopped, and before the gate opens.
 */
export const behindGate =
  (gate: UpdateGate, settled: Effect.Effect<void> = Effect.void) =>
  <Update, Failure, Needs>(updates: Stream.Stream<Update, Failure, Needs>): Stream.Stream<Update, Failure, Needs> =>
    Stream.fromPull(
      Effect.gen(function* () {
        const openGate = yield* Ref.make<Effect.Effect<void>>(Effect.void);
        const open = Effect.uninterruptible(Effect.flatten(Ref.getAndSet(openGate, Effect.void)));
        const hold = Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const release = Scope.close(scope, Exit.void);
            yield* restore(Scope.extend(gate.hold, scope)).pipe(Effect.onInterrupt(() => release));
            yield* Ref.set(openGate, Effect.zipRight(settled, release));
          }),
        );
        yield* Effect.addFinalizer(() => open);
        const pull = yield* Stream.toPull(updates);
        return open.pipe(
          Effect.zipRight(pull),
          Effect.tap(() => hold),
        );
      }),
    );
