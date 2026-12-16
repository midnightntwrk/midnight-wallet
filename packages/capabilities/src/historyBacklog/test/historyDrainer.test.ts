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
import {
  Array as EArray,
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Logger,
  Option,
  Order,
  Random,
  Ref,
  Runtime,
  SubscriptionRef,
  TestClock,
  TestContext,
  type Scope,
} from 'effect';
import { describe, expect, it } from 'vitest';
import * as HistoryBacklog from '../HistoryBacklog.js';
import * as HistoryDrainer from '../HistoryDrainer.js';

// An owed entry reduced to what the drainer handles: the transaction it is for, and the coins it records.
type Entry = Readonly<{ txHash: string; coins: readonly string[] }>;
type State = Readonly<{ backlog: HistoryBacklog.HistoryBacklog<Entry> }>;
// How the stand-in history service fails: refused for good, or worth another try.
type Failure = Readonly<{ refused: boolean }>;
// A call the stand-in history service received, at the test clock's time.
type Call = Readonly<{ kind: 'lookUp' | 'write'; entry: Entry; details?: string; at: number }>;

const trait: HistoryBacklog.HistoryBacklogTrait<Entry> = {
  hashOf: (entry) => entry.txHash,
  merge: (owed, later) => ({ txHash: owed.txHash, coins: EArray.union(owed.coins, later.coins) }),
  equals: (a, b) =>
    EArray.difference(a.coins, b.coins).length === 0 && EArray.difference(b.coins, a.coins).length === 0,
};

const entry = (txHash: string, ...coins: readonly string[]): Entry => ({ txHash, coins });

const temporary: Failure = { refused: false };
const refused: Failure = { refused: true };

/**
 * Holds a call of the stand-in history service until the test opens it. Every gate opens when the test ends, pass or
 * fail, before the drainer is torn down, so a write held in its uninterruptible region cannot hang the test.
 */
const gate = (): Effect.Effect<Deferred.Deferred<void>, never, Scope.Scope> =>
  Effect.acquireRelease(Deferred.make<void>(), (opened) => Deferred.succeed(opened, undefined));

/**
 * A stand-in for a wallet's history service. It records every call, then answers as the test says, at once by default.
 * A lookup finds `details of <hash>`, which the drainer must hand to the write.
 */
const historyService = (
  behaviour: {
    readonly lookUp?: (entry: Entry) => Effect.Effect<void, Failure>;
    readonly write?: (entry: Entry) => Effect.Effect<void, Failure>;
  } = {},
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<readonly Call[]>([]);
    const record = (call: Omit<Call, 'at'>) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((at) => Ref.update(calls, EArray.append({ ...call, at }))));
    const callsOf = (kind: Call['kind'], txHash?: string) =>
      Ref.get(calls).pipe(
        Effect.map(
          EArray.filter((call) => call.kind === kind && (txHash === undefined || call.entry.txHash === txHash)),
        ),
      );
    return {
      lookUp: (owed: Entry) =>
        record({ kind: 'lookUp', entry: owed }).pipe(
          Effect.zipRight(behaviour.lookUp?.(owed) ?? Effect.void),
          Effect.as(`details of ${owed.txHash}`),
        ),
      write: (owed: Entry, details: string) =>
        record({ kind: 'write', entry: owed, details }).pipe(Effect.zipRight(behaviour.write?.(owed) ?? Effect.void)),
      lookUps: (txHash?: string) => callsOf('lookUp', txHash),
      writes: (txHash?: string) => callsOf('write', txHash),
    };
  });

type HistoryService = Effect.Effect.Success<ReturnType<typeof historyService>>;

const owing = (...entries: readonly Entry[]) =>
  SubscriptionRef.make<State>({ backlog: HistoryBacklog.fromEntries(trait, entries) });

const backlogOf = (state: SubscriptionRef.SubscriptionRef<State>) =>
  SubscriptionRef.get(state).pipe(Effect.map((current) => HistoryBacklog.entries(current.backlog)));

const addPart = (state: SubscriptionRef.SubscriptionRef<State>, part: Entry) =>
  SubscriptionRef.update(state, (current) => ({ backlog: HistoryBacklog.add(trait, current.backlog, part) }));

const startDrainer = (
  state: SubscriptionRef.SubscriptionRef<State>,
  service: HistoryService,
  options: {
    readonly concurrency?: number;
    readonly retryWindow?: Duration.DurationInput;
    readonly trait?: HistoryBacklog.HistoryBacklogTrait<Entry>;
  } = {},
) =>
  Effect.fork(
    HistoryDrainer.run({
      trait: options.trait ?? trait,
      state,
      backlogOf: (current) => current.backlog,
      withBacklog: (current, backlog) => ({ ...current, backlog }),
      lookUp: service.lookUp,
      write: service.write,
      isRefusal: (failure) => failure.refused,
      retryWindow: options.retryWindow ?? Duration.minutes(10),
      ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    }),
  );

/** Lets every forked fiber run until it is done or waits on something, without moving the test clock. */
const letItRun = TestClock.adjust(Duration.zero);

const entriesOf = (calls: readonly Call[]): readonly Entry[] => calls.map((call) => call.entry);

/** Seconds between consecutive calls. */
const gapsBetween = (calls: readonly Call[]): readonly number[] =>
  EArray.zipWith(EArray.drop(calls, 1), calls, (later, earlier) => (later.at - earlier.at) / 1000);

// A log line the drainer wrote, at the test clock's time.
type Logged = Readonly<{ level: string; message: string; at: number }>;
const capturingLogs = () => {
  // Test instrumentation: a logger's callback is synchronous and returns nothing, so the lines go into an array the
  // test reads back, rather than through an effect.
  const logged: Logged[] = [];
  const layer = Logger.replace(
    Logger.defaultLogger,
    Logger.make(({ logLevel, message, date }) => {
      logged.push({ level: logLevel.label, message: EArray.ensure(message).map(String).join(' '), at: date.getTime() });
    }),
  );
  return { logged, layer };
};

/**
 * The trait, recording the transaction of every entry it is handed. The trait is the drainer's only way to read an
 * entry, so one that is handed only the entries a change touched does not walk the others for that change.
 */
const reading = () => {
  // Test instrumentation: the trait's functions return plain values, so the hashes go into an array the test reads.
  const read: string[] = [];
  const readingTrait: HistoryBacklog.HistoryBacklogTrait<Entry> = {
    hashOf: (owed) => {
      read.push(owed.txHash);
      return trait.hashOf(owed);
    },
    merge: (owed, later) => {
      read.push(owed.txHash, later.txHash);
      return trait.merge(owed, later);
    },
    equals: (a, b) => {
      read.push(a.txHash, b.txHash);
      return trait.equals(a, b);
    },
  };
  return { read, trait: readingTrait };
};

/** Transactions t0 to t(count - 1), owed oldest first. */
const manyOwed = (count: number): readonly Entry[] => EArray.makeBy(count, (i) => entry(`t${i}`, `c${i}`));

// A random draw of 0 leaves every wait at its full length: jitter only ever shortens a wait.
const fullWaits = Random.fixed([0]);

const runTest = <A, E>(program: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestContext.TestContext)));

describe('HistoryDrainer', () => {
  describe('writing', () => {
    it('should look an owed entry up, write it with what the lookup found, and then remove it from the backlog', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService();

          yield* startDrainer(state, service);
          yield* letItRun;

          expect((yield* service.writes()).map(({ entry, details }) => ({ entry, details }))).toEqual([
            { entry: entry('a', 'a1'), details: 'details of a' },
          ]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));

    it('should write an entry owed after it started', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing();
          const service = yield* historyService();

          yield* startDrainer(state, service);
          yield* letItRun;
          yield* addPart(state, entry('a', 'a1'));
          yield* letItRun;

          expect(entriesOf(yield* service.writes())).toEqual([entry('a', 'a1')]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));

    it('should take entries in backlog order, one at a time with a concurrency of one, writing a waiting entry with the parts added while it waited', () =>
      runTest(
        Effect.gen(function* () {
          const firstWrite = yield* gate();
          const state = yield* owing(entry('c', 'c1'), entry('a', 'a1'), entry('b', 'b1'));
          const service = yield* historyService({
            write: (owed) => (owed.txHash === 'c' ? Deferred.await(firstWrite) : Effect.void),
          });

          yield* startDrainer(state, service, { concurrency: 1 });
          yield* letItRun;
          const lookedUpWhileTheFirstWrites = entriesOf(yield* service.lookUps());
          yield* addPart(state, entry('a', 'a2'));
          yield* Deferred.succeed(firstWrite, undefined);
          yield* letItRun;

          expect(lookedUpWhileTheFirstWrites).toEqual([entry('c', 'c1')]);
          expect(entriesOf(yield* service.writes())).toEqual([
            entry('c', 'c1'),
            entry('a', 'a1', 'a2'),
            entry('b', 'b1'),
          ]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));

    it('should take entries owed together oldest first, even one that gained a part after a newer one was owed', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing();
          const service = yield* historyService();

          yield* startDrainer(state, service, { concurrency: 1 });
          yield* letItRun;
          yield* SubscriptionRef.update(state, (current) => ({
            backlog: [entry('a', 'a1'), entry('b', 'b1'), entry('a', 'a2')].reduce(
              (backlog, part) => HistoryBacklog.add(trait, backlog, part),
              current.backlog,
            ),
          }));
          yield* letItRun;

          expect(entriesOf(yield* service.writes())).toEqual([entry('a', 'a1', 'a2'), entry('b', 'b1')]);
        }),
      ));

    it('should start at most eight entries at once by default, the oldest, and start a ninth as soon as one of the eight finishes while another is stuck', () =>
      runTest(
        Effect.gen(function* () {
          const hashes = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9'];
          const gates = yield* Effect.forEach(hashes, () => gate());
          const gateOf = (hash: string) => gates[hashes.indexOf(hash)];
          const state = yield* owing(...hashes.map((hash) => entry(hash, `${hash}-coin`)));
          const service = yield* historyService({ write: (owed) => Deferred.await(gateOf(owed.txHash)) });
          const started = service.writes().pipe(Effect.map(EArray.map((write) => write.entry.txHash)));

          yield* startDrainer(state, service);
          yield* letItRun;
          const startedWhileEightAreStuck = EArray.sort(yield* started, Order.string);
          yield* Deferred.succeed(gateOf('h2'), undefined);
          yield* letItRun;

          expect(startedWhileEightAreStuck).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8']);
          expect(yield* started).toContain('h9');
          expect((yield* backlogOf(state)).map((owed) => owed.txHash)).toEqual([
            'h1',
            'h3',
            'h4',
            'h5',
            'h6',
            'h7',
            'h8',
            'h9',
          ]);
        }),
      ));

    it('should never start a second write for a transaction while one is running, even when a part is added meanwhile', () =>
      runTest(
        Effect.gen(function* () {
          const firstWrite = yield* gate();
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({ write: () => Deferred.await(firstWrite) });

          yield* startDrainer(state, service);
          yield* letItRun;
          yield* addPart(state, entry('a', 'a2'));
          yield* letItRun;

          expect(entriesOf(yield* service.writes())).toEqual([entry('a', 'a1')]);
        }),
      ));

    it('should write an entry again with a part added during its write, keeping it owed until that write ends', () =>
      runTest(
        Effect.gen(function* () {
          const firstWrite = yield* gate();
          const secondWrite = yield* gate();
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({
            write: (owed) => Deferred.await(owed.coins.length === 1 ? firstWrite : secondWrite),
          });

          yield* startDrainer(state, service);
          yield* letItRun;
          yield* addPart(state, entry('a', 'a2'));
          yield* letItRun;
          const owedDuringTheFirstWrite = yield* backlogOf(state);
          yield* Deferred.succeed(firstWrite, undefined);
          yield* letItRun;
          const owedDuringTheSecondWrite = yield* backlogOf(state);
          yield* Deferred.succeed(secondWrite, undefined);
          yield* letItRun;

          expect(owedDuringTheFirstWrite).toEqual([entry('a', 'a1', 'a2')]);
          expect(owedDuringTheSecondWrite).toEqual([entry('a', 'a1', 'a2')]);
          expect(entriesOf(yield* service.writes())).toEqual([entry('a', 'a1'), entry('a', 'a1', 'a2')]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));
  });

  describe('retrying', () => {
    it('should retry a temporary failure after 1, 2, 4, 8 and 16 s, then every 30 s until ten minutes after the first failure, then every minute', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({ lookUp: () => Effect.fail(temporary) });

          yield* startDrainer(state, service).pipe(Effect.withRandom(fullWaits));
          yield* TestClock.adjust(Duration.seconds(721));

          expect(gapsBetween(yield* service.lookUps())).toEqual([1, 2, 4, 8, 16, ...EArray.replicate(30, 19), 60, 60]);
          expect(yield* backlogOf(state)).toEqual([entry('a', 'a1')]);
        }),
      ));

    it('should measure the retry window the wallet sets from each entry’s own first failure, not from when it was owed or first looked up', () =>
      runTest(
        Effect.gen(function* () {
          const { logged, layer } = capturingLogs();
          const state = yield* owing(entry('a', 'a1'));
          // The first lookup of `a` takes 35 s before it fails; every other lookup fails at once.
          const service = yield* historyService({
            lookUp: (owed) =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  owed.txHash === 'a' && now === 0 ? Effect.sleep(Duration.seconds(35)) : Effect.void,
                ),
                Effect.zipRight(Effect.fail(temporary)),
              ),
          });

          yield* startDrainer(state, service, { retryWindow: Duration.minutes(2) }).pipe(
            Effect.provide(layer),
            Effect.withRandom(fullWaits),
          );
          yield* TestClock.adjust(Duration.seconds(45));
          yield* addPart(state, entry('b', 'b1'));
          yield* TestClock.adjust(Duration.seconds(195));

          // `a` first fails at 35 s, and `b` at 45 s: each switches to a minute 120 s after its own first failure.
          expect(gapsBetween(yield* service.lookUps('a'))).toEqual([36, 2, 4, 8, 16, 30, 30, 30, 60]);
          expect(gapsBetween(yield* service.lookUps('b'))).toEqual([1, 2, 4, 8, 16, 30, 30, 30, 60]);
          expect(logged.map(({ at }) => at)).toEqual([156_000, 166_000]);
        }),
      ));

    it('should shorten every wait, capped or after the window, by a fifth of the random draw, so jitter never lengthens a wait', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({ lookUp: () => Effect.fail(temporary) });

          yield* startDrainer(state, service).pipe(Effect.withRandom(Random.fixed([0.5])));
          yield* TestClock.adjust(Duration.seconds(700));

          // A draw of 0.5 makes every wait 0.9 of its full length: 27 s for the capped 30 s, 54 s for the minute.
          const expected = [0.9, 1.8, 3.6, 7.2, 14.4, ...EArray.replicate(27, 22), 54];
          const gaps = gapsBetween(yield* service.lookUps());
          expect(gaps).toHaveLength(expected.length);
          EArray.zip(gaps, expected).forEach(([gap, full]) => expect(gap).toBeCloseTo(full, 3));
        }),
      ));

    it('should, with real jitter, never wait more than 30 s within ten minutes of the first failure, nor more than a minute after', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({ lookUp: () => Effect.fail(temporary) });

          yield* startDrainer(state, service).pipe(Effect.withRandom(Random.make('history-drainer')));
          yield* TestClock.adjust(Duration.minutes(30));

          const lookUps = yield* service.lookUps();
          const firstFailure = lookUps[0]?.at ?? 0;
          const gaps = EArray.zip(EArray.dropRight(lookUps, 1), gapsBetween(lookUps));
          const [withinWindow, afterWindow] = EArray.partition(
            gaps,
            ([earlier]) => earlier.at - firstFailure >= Duration.toMillis(Duration.minutes(10)),
          );
          expect(withinWindow.length).toBeGreaterThan(5);
          expect(afterWindow.length).toBeGreaterThan(5);
          expect(withinWindow.every(([, gap]) => gap > 0 && gap <= 30)).toBe(true);
          expect(afterWindow.every(([, gap]) => gap >= 48 && gap <= 60)).toBe(true);
        }),
      ));

    it('should start the waits afresh after a successful write, even for an entry it leaves owed because a part arrived during it', () =>
      runTest(
        Effect.gen(function* () {
          const failing = yield* Ref.make(true);
          const writeEnd = yield* gate();
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({
            lookUp: () =>
              Ref.get(failing).pipe(Effect.flatMap((fails) => (fails ? Effect.fail(temporary) : Effect.void))),
            write: (owed) => (owed.coins.length === 1 ? Deferred.await(writeEnd) : Effect.void),
          });

          // Lookups fail at 0, 1 and 3 s and succeed at 7 s; the write that follows ends after a part was added.
          yield* startDrainer(state, service).pipe(Effect.withRandom(fullWaits));
          yield* TestClock.adjust(Duration.seconds(3));
          yield* Ref.set(failing, false);
          yield* TestClock.adjust(Duration.seconds(4));
          yield* addPart(state, entry('a', 'a2'));
          yield* Ref.set(failing, true);
          yield* Deferred.succeed(writeEnd, undefined);
          yield* TestClock.adjust(Duration.seconds(1));

          expect((yield* service.lookUps()).map(({ at }) => at / 1000)).toEqual([0, 1, 3, 7, 7, 8]);
        }),
      ));

    it('should retry a failed write as it retries a failed lookup', () =>
      runTest(
        Effect.gen(function* () {
          const writesSoFar = yield* Ref.make(0);
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({
            write: () =>
              Ref.getAndUpdate(writesSoFar, (n) => n + 1).pipe(
                Effect.flatMap((n) => (n === 0 ? Effect.fail(temporary) : Effect.void)),
              ),
          });

          yield* startDrainer(state, service).pipe(Effect.withRandom(fullWaits));
          yield* letItRun;
          const owedAfterTheFailedWrite = yield* backlogOf(state);
          yield* TestClock.adjust(Duration.seconds(1));

          expect(owedAfterTheFailedWrite).toEqual([entry('a', 'a1')]);
          expect((yield* service.writes()).map(({ at }) => at)).toEqual([0, 1000]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));

    it('should retry an entry whose lookup throws instead of failing, and keep writing the others meanwhile', () =>
      runTest(
        Effect.gen(function* () {
          const threw = yield* Ref.make(false);
          const runSync = Runtime.runSync(yield* Effect.runtime<never>());
          const state = yield* owing(entry('a', 'a1'), entry('b', 'b1'));
          // Test instrumentation: the throw has to happen when the lookup is called, before any effect runs.
          const throwOnce = (): Effect.Effect<void> => {
            if (!runSync(Ref.getAndSet(threw, true))) throw new Error('lookUp threw');
            return Effect.void;
          };
          const service = yield* historyService({
            lookUp: (owed) => (owed.txHash === 'a' ? throwOnce() : Effect.void),
          });

          yield* startDrainer(state, service, { concurrency: 1 }).pipe(Effect.withRandom(fullWaits));
          yield* TestClock.adjust(Duration.seconds(1));

          expect((yield* service.writes()).map(({ entry, at }) => ({ txHash: entry.txHash, at }))).toEqual([
            { txHash: 'b', at: 0 },
            { txHash: 'a', at: 1000 },
          ]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));

    it('should retry, not refuse, an entry whose lookup both refuses and dies, because a defect says nothing about the entry', () =>
      runTest(
        Effect.gen(function* () {
          const failedOnce = yield* Ref.make(false);
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({
            lookUp: () =>
              Ref.getAndSet(failedOnce, true).pipe(
                Effect.flatMap((already) =>
                  already ? Effect.void : Effect.fail(refused).pipe(Effect.ensuring(Effect.die('cleanup failed'))),
                ),
              ),
          });

          yield* startDrainer(state, service).pipe(Effect.withRandom(fullWaits));
          yield* TestClock.adjust(Duration.seconds(1));

          expect((yield* service.writes()).map(({ at }) => at)).toEqual([1000]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));

    it('should free its worker while an entry waits to be retried, so the next entry is written meanwhile', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(entry('a', 'a1'), entry('b', 'b1'));
          const service = yield* historyService({
            lookUp: (owed) => (owed.txHash === 'a' ? Effect.fail(temporary) : Effect.void),
          });

          yield* startDrainer(state, service, { concurrency: 1 }).pipe(Effect.withRandom(fullWaits));
          yield* letItRun;

          expect((yield* service.writes('b')).map(({ at }) => at)).toEqual([0]);
          expect(yield* backlogOf(state)).toEqual([entry('a', 'a1')]);
        }),
      ));
  });

  describe('refusals', () => {
    it.each(['lookUp', 'write'] as const)(
      'should leave an entry refused by its %s owed and not try it again, while writing the others',
      (refusingStep) =>
        runTest(
          Effect.gen(function* () {
            const state = yield* owing(entry('a', 'a1'), entry('b', 'b1'));
            const refuseA = (owed: Entry) => (owed.txHash === 'a' ? Effect.fail(refused) : Effect.void);
            const service = yield* historyService(refusingStep === 'lookUp' ? { lookUp: refuseA } : { write: refuseA });
            const attemptsAt = refusingStep === 'lookUp' ? service.lookUps : service.writes;

            yield* startDrainer(state, service);
            yield* TestClock.adjust(Duration.minutes(30));

            expect(yield* attemptsAt('a')).toHaveLength(1);
            expect(entriesOf(yield* service.writes('b'))).toEqual([entry('b', 'b1')]);
            expect(yield* backlogOf(state)).toEqual([entry('a', 'a1')]);
          }),
        ),
    );

    it('should try a refused entry again once a later part of its transaction is added', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({ lookUp: () => Effect.fail(refused) });

          yield* startDrainer(state, service);
          yield* letItRun;
          yield* addPart(state, entry('a', 'a2'));
          yield* letItRun;

          expect(entriesOf(yield* service.lookUps())).toEqual([entry('a', 'a1'), entry('a', 'a1', 'a2')]);
        }),
      ));

    it('should try an entry again at once when a part was added while its refused attempt was running', () =>
      runTest(
        Effect.gen(function* () {
          const refusal = yield* gate();
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({
            lookUp: (owed) =>
              owed.coins.length === 1
                ? Deferred.await(refusal).pipe(Effect.zipRight(Effect.fail(refused)))
                : Effect.void,
          });

          yield* startDrainer(state, service);
          yield* letItRun;
          yield* addPart(state, entry('a', 'a2'));
          yield* letItRun;
          const lookedUpBeforeTheRefusal = entriesOf(yield* service.lookUps());
          yield* Deferred.succeed(refusal, undefined);
          yield* letItRun;

          expect(lookedUpBeforeTheRefusal).toEqual([entry('a', 'a1')]);
          expect(entriesOf(yield* service.lookUps())).toEqual([entry('a', 'a1'), entry('a', 'a1', 'a2')]);
          expect(entriesOf(yield* service.writes())).toEqual([entry('a', 'a1', 'a2')]);
          expect(yield* backlogOf(state)).toEqual([]);
        }),
      ));

    it('should leave a refused entry to the next drainer, which tries it again', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({ lookUp: () => Effect.fail(refused) });

          const first = yield* startDrainer(state, service);
          yield* letItRun;
          yield* Fiber.interrupt(first);
          yield* startDrainer(state, service);
          yield* letItRun;

          expect(yield* service.lookUps()).toHaveLength(2);
          expect(yield* backlogOf(state)).toEqual([entry('a', 'a1')]);
        }),
      ));
  });

  describe('logging', () => {
    it('should warn once, naming the transaction, when an entry is refused', () =>
      runTest(
        Effect.gen(function* () {
          const { logged, layer } = capturingLogs();
          const state = yield* owing(entry('tx-refused', 'c1'));
          const service = yield* historyService({ lookUp: () => Effect.fail(refused) });

          yield* startDrainer(state, service).pipe(Effect.provide(layer));
          yield* TestClock.adjust(Duration.minutes(30));

          expect(logged.map(({ level }) => level)).toEqual(['WARN']);
          expect(logged[0]?.message).toContain('tx-refused');
        }),
      ));

    it('should warn once, naming the transaction, on its first failure after the retry window', () =>
      runTest(
        Effect.gen(function* () {
          const { logged, layer } = capturingLogs();
          const state = yield* owing(entry('tx-late', 'c1'));
          const service = yield* historyService({ lookUp: () => Effect.fail(temporary) });

          yield* startDrainer(state, service).pipe(Effect.provide(layer), Effect.withRandom(fullWaits));
          yield* TestClock.adjust(Duration.minutes(30));

          expect(logged.map(({ level, at }) => ({ level, at }))).toEqual([{ level: 'WARN', at: 601_000 }]);
          expect(logged[0]?.message).toContain('tx-late');
        }),
      ));
  });

  describe('interruption', () => {
    it('should cancel a lookup and stop at once, logging nothing, when interrupted during it', () =>
      runTest(
        Effect.gen(function* () {
          const { logged, layer } = capturingLogs();
          const lookUpAnswer = yield* gate();
          const lookUpCancelled = yield* Deferred.make<void>();
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({
            lookUp: () =>
              Deferred.await(lookUpAnswer).pipe(Effect.onInterrupt(() => Deferred.succeed(lookUpCancelled, undefined))),
          });

          const drainer = yield* startDrainer(state, service).pipe(Effect.provide(layer));
          yield* letItRun;
          const lookUpsStarted = (yield* service.lookUps()).length;
          const interrupting = yield* Effect.fork(Fiber.interrupt(drainer));
          yield* letItRun;

          expect(lookUpsStarted).toBe(1);
          expect(Option.isSome(yield* Fiber.poll(interrupting))).toBe(true);
          expect(yield* Deferred.isDone(lookUpCancelled)).toBe(true);
          expect(logged).toEqual([]);
        }),
      ));

    it('should, when interrupted, cancel every lookup and start nothing new while it waits for a write already handed to the storage', () =>
      runTest(
        Effect.gen(function* () {
          const writeEnd = yield* gate();
          const lookUpAnswer = yield* gate();
          const lookUpCancelled = yield* Deferred.make<void>();
          // With two workers, the first takes `b` and waits in its lookup; the second takes `a` and waits in its write.
          const state = yield* owing(entry('b', 'b1'), entry('a', 'a1'), entry('c', 'c1'));
          const service = yield* historyService({
            lookUp: (owed) =>
              owed.txHash === 'b'
                ? Deferred.await(lookUpAnswer).pipe(
                    Effect.onInterrupt(() => Deferred.succeed(lookUpCancelled, undefined)),
                  )
                : Effect.void,
            write: (owed) => (owed.txHash === 'a' ? Deferred.await(writeEnd) : Effect.void),
          });

          const drainer = yield* startDrainer(state, service, { concurrency: 2 });
          yield* letItRun;
          const interrupting = yield* Effect.fork(Fiber.interrupt(drainer).pipe(Effect.zipRight(backlogOf(state))));
          yield* letItRun;
          const stoppedBeforeTheWriteEnded = Option.isSome(yield* Fiber.poll(interrupting));
          const lookUpCancelledBeforeTheWriteEnded = yield* Deferred.isDone(lookUpCancelled);
          yield* Deferred.succeed(writeEnd, undefined);
          yield* letItRun;

          expect(stoppedBeforeTheWriteEnded).toBe(false);
          expect(lookUpCancelledBeforeTheWriteEnded).toBe(true);
          expect(
            EArray.sort(
              (yield* service.lookUps()).map((lookUp) => lookUp.entry.txHash),
              Order.string,
            ),
          ).toEqual(['a', 'b']);
          expect(yield* Fiber.join(interrupting)).toEqual([entry('b', 'b1'), entry('c', 'c1')]);
        }),
      ));

    it('should wait for a write already handed to the storage when interrupted, and have removed its entry when it stops', () =>
      runTest(
        Effect.gen(function* () {
          const writeEnd = yield* gate();
          const state = yield* owing(entry('a', 'a1'));
          const service = yield* historyService({ write: () => Deferred.await(writeEnd) });

          const drainer = yield* startDrainer(state, service);
          yield* letItRun;
          const writesStarted = (yield* service.writes()).length;
          const interrupting = yield* Effect.fork(Fiber.interrupt(drainer).pipe(Effect.zipRight(backlogOf(state))));
          yield* letItRun;
          const stoppedBeforeTheWriteEnded = Option.isSome(yield* Fiber.poll(interrupting));
          yield* Deferred.succeed(writeEnd, undefined);
          yield* letItRun;

          expect(writesStarted).toBe(1);
          expect(stoppedBeforeTheWriteEnded).toBe(false);
          expect(Option.isSome(yield* Fiber.poll(interrupting))).toBe(true);
          expect(yield* Fiber.join(interrupting)).toEqual([]);
        }),
      ));
  });

  describe('work per state change', () => {
    it('should read no owed entry when the state changes but its backlog does not, so an unrelated update costs the same however much is owed', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(...manyOwed(20));
          const service = yield* historyService({ lookUp: () => Effect.never });
          const { read, trait: readingTrait } = reading();
          yield* startDrainer(state, service, { trait: readingTrait });
          yield* letItRun;
          const readBefore = read.length;

          yield* SubscriptionRef.update(state, (current) => ({ ...current }));
          yield* letItRun;

          expect(read.slice(readBefore)).toEqual([]);
        }),
      ));

    it('should read only the new entry when one more transaction is owed, so owing n transactions while others wait costs time linear in n', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(...manyOwed(20));
          const service = yield* historyService({ lookUp: () => Effect.never });
          const { read, trait: readingTrait } = reading();
          yield* startDrainer(state, service, { trait: readingTrait });
          yield* letItRun;
          const readBefore = read.length;

          yield* addPart(state, entry('new', 'n1'));
          yield* letItRun;

          expect(read.slice(readBefore).filter((hash) => hash !== 'new')).toEqual([]);
        }),
      ));

    it('should read no other owed entry when it writes one and removes it, so draining n transactions costs time linear in n', () =>
      runTest(
        Effect.gen(function* () {
          const state = yield* owing(...manyOwed(20));
          const firstWrite = yield* gate();
          const othersHeld = yield* gate();
          const service = yield* historyService({
            write: (owed) => Deferred.await(owed.txHash === 't0' ? firstWrite : othersHeld),
          });
          const { read, trait: readingTrait } = reading();
          yield* startDrainer(state, service, { trait: readingTrait, concurrency: 20 });
          yield* letItRun;
          // Every entry is already in its write, so nothing starts once t0's ends: only its write and removal count.
          expect(yield* service.writes()).toHaveLength(20);
          const readBefore = read.length;

          yield* Deferred.succeed(firstWrite, undefined);
          yield* letItRun;

          // The premise: the write landed and its entry is no longer owed.
          expect((yield* backlogOf(state)).map((owed) => owed.txHash)).not.toContain('t0');
          expect(read.slice(readBefore).filter((hash) => hash !== 't0')).toEqual([]);
        }),
      ));

    it('should write everything owed in a backlog the wallet starts afresh, after dropping the one it had emptied', () =>
      runTest(
        Effect.gen(function* () {
          // A wallet that holds no backlog once it owes nothing, and starts a new one for the next transaction it owes.
          type Dropping = Readonly<{ backlog?: HistoryBacklog.HistoryBacklog<Entry> }>;
          const state = yield* SubscriptionRef.make<Dropping>({
            backlog: HistoryBacklog.fromEntries(trait, [entry('a', 'a1'), entry('b', 'b1'), entry('c', 'c1')]),
          });
          const service = yield* historyService();
          yield* Effect.fork(
            HistoryDrainer.run({
              trait,
              state,
              backlogOf: (current) => current.backlog ?? HistoryBacklog.empty(),
              withBacklog: (current, backlog) => (HistoryBacklog.size(backlog) === 0 ? {} : { ...current, backlog }),
              lookUp: service.lookUp,
              write: service.write,
              isRefusal: (failure) => failure.refused,
              retryWindow: Duration.minutes(10),
            }),
          );
          yield* letItRun;
          // The premise: the first backlog was drained and dropped.
          expect((yield* SubscriptionRef.get(state)).backlog).toBeUndefined();

          const later = ['d', 'e', 'f', 'g', 'h'].map((hash) => entry(hash, `${hash}1`));
          yield* SubscriptionRef.set(state, { backlog: HistoryBacklog.fromEntries(trait, later) });
          yield* letItRun;

          const written = EArray.sort(
            entriesOf(yield* service.writes()).map((owed) => owed.txHash),
            Order.string,
          );
          expect(written).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
          expect((yield* SubscriptionRef.get(state)).backlog).toBeUndefined();
        }),
      ));
  });
});
