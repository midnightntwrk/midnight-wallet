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
import { Deferred, Effect, Fiber, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { behindGate, makeUpdateGate } from '../../../src/wiring/save/gate.js';

const said = () => {
  const lines: string[] = [];
  return { lines, say: (line: string) => Effect.sync(() => void lines.push(line)) };
};
const turns = Effect.repeatN(Effect.yieldNow(), 50);

describe('the update gate', () => {
  it('should give no update while it is held, and every one of them after', () =>
    Effect.gen(function* () {
      const gate = makeUpdateGate();
      const { lines, say } = said();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.fork(Effect.scoped(Effect.zipRight(gate.hold, Deferred.await(release))));
      yield* turns;
      const stream = yield* Effect.fork(
        Stream.make('a', 'b').pipe(Stream.rechunk(1), behindGate(gate), Stream.runForEach(say)),
      );
      yield* turns;
      expect(lines).toEqual([]);

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.joinAll([holder, stream]);
      expect(lines).toEqual(['a', 'b']);
    }).pipe(Effect.runPromise));

  it('should open once the update being applied is applied and settled, so a holder never sees half of one', () =>
    Effect.gen(function* () {
      const gate = makeUpdateGate();
      const { lines, say } = said();
      const isApplying = yield* Deferred.make<void>();
      const applied = yield* Deferred.make<void>();
      const apply = (update: string) =>
        Deferred.succeed(isApplying, undefined).pipe(
          Effect.zipRight(Deferred.await(applied)),
          Effect.zipRight(say(`applied ${update}`)),
        );
      const stream = yield* Effect.fork(
        Stream.make('a', 'b').pipe(
          Stream.rechunk(1),
          behindGate(gate, Effect.zipRight(turns, say('settled'))),
          Stream.mapEffect(apply),
          Stream.runDrain,
        ),
      );
      yield* Deferred.await(isApplying);
      const holder = yield* Effect.fork(Effect.scoped(Effect.zipRight(gate.hold, say('held'))));
      yield* turns;
      expect(lines).toEqual([]);

      yield* Deferred.succeed(applied, undefined);
      yield* Fiber.joinAll([holder, stream]);
      expect(lines).toEqual(['applied a', 'settled', 'held', 'applied b', 'settled']);
    }).pipe(Effect.runPromise));

  it('should settle and open when the stream is stopped inside an update', () =>
    Effect.gen(function* () {
      const gate = makeUpdateGate();
      const { lines, say } = said();
      const isApplying = yield* Deferred.make<void>();
      const stream = yield* Effect.fork(
        Stream.make('a').pipe(
          behindGate(gate, say('settled')),
          Stream.runForEach(() => Effect.zipRight(Deferred.succeed(isApplying, undefined), Effect.never)),
        ),
      );
      yield* Deferred.await(isApplying);
      yield* Fiber.interrupt(stream);
      yield* Effect.scoped(gate.hold).pipe(Effect.timeout('1 second'));
      expect(lines).toEqual(['settled']);
    }).pipe(Effect.runPromise));

  it('should stay usable after somebody gave up waiting for it', () =>
    Effect.gen(function* () {
      const gate = makeUpdateGate();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.fork(Effect.scoped(Effect.zipRight(gate.hold, Deferred.await(release))));
      yield* turns;
      const waiting = yield* Effect.fork(Effect.scoped(gate.hold));
      const stream = yield* Effect.fork(Stream.make('a').pipe(behindGate(gate), Stream.runDrain));
      yield* turns;
      yield* Fiber.interruptAll([waiting, stream]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* Effect.scoped(gate.hold).pipe(Effect.timeout('1 second'));
    }).pipe(Effect.runPromise));
});
