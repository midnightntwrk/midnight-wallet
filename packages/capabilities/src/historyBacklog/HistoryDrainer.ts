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
  Cause,
  Chunk,
  Clock,
  Duration,
  Effect,
  HashMap,
  HashSet,
  Option,
  Queue,
  Random,
  Ref,
  Stream,
  SubscriptionRef,
  SynchronizedRef,
} from 'effect';
import { type HistoryBacklog, type HistoryBacklogTrait, removeIfUnchanged } from './HistoryBacklog.js';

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
 * Where the drainer is with an owed entry. An owed entry with no status is idle: the next scan queues it. A refused
 * entry is remembered as it was when refused, so the scan queues it again once a later part has changed it.
 */
type Status<TEntry> =
  | { readonly _tag: 'Queued' }
  | { readonly _tag: 'Running' }
  | { readonly _tag: 'Waiting' }
  | { readonly _tag: 'Refused'; readonly entry: TEntry };

const queued: Status<never> = { _tag: 'Queued' };
const running: Status<never> = { _tag: 'Running' };
const waiting: Status<never> = { _tag: 'Waiting' };
const refusedAs = <TEntry>(entry: TEntry): Status<TEntry> => ({ _tag: 'Refused', entry });

/** An entry's failures since it was last written: when the first one happened, how many, and whether it was warned of. */
type Failures = Readonly<{ first: number; count: number; warned: boolean }>;

/** How an attempt to write an entry ended. */
type Outcome = 'written' | 'temporary' | 'refused';

const DEFAULT_CONCURRENCY = 8;
const FIRST_WAIT = Duration.seconds(1);
const LONGEST_WAIT_IN_WINDOW = Duration.seconds(30);
const WAIT_AFTER_WINDOW = Duration.minutes(1);
// The largest share of a wait that jitter takes off; jitter never adds to a wait.
const MOST_JITTER = 0.2;

/**
 * How long to wait before trying an entry again: doubling from a second, at most 30 s, while the retry window lasts; a
 * minute after it. `draw` is a random number in [0, 1) that shortens the wait by up to a fifth.
 */
const waitBeforeRetry = (failures: Failures, pastWindow: boolean, draw: number): Duration.Duration =>
  Duration.times(
    pastWindow
      ? WAIT_AFTER_WINDOW
      : Duration.min(Duration.times(FIRST_WAIT, 2 ** (failures.count - 1)), LONGEST_WAIT_IN_WINDOW),
    1 - MOST_JITTER * draw,
  );

/**
 * Writes the entries a wallet owes its history, oldest first, and removes each one from the backlog once written. Runs
 * until interrupted.
 *
 * @remarks
 *   A scan queues every owed entry that is idle, after each change to the state and after each attempt ends. Workers take
 *   queued entries in order and read each one afresh from the state, so parts added while it waited are written with
 *   it. The write and the removal that follows it are uninterruptible: the storage call cannot be cancelled, and
 *   whoever writes the entry next must not race it. The removal leaves an entry that gained a part during the write, to
 *   be written again. An entry that fails waits for its retry outside the workers, and one refused waits for a later
 *   part, or for the next drainer. A defect, thrown or not, is retried like a temporary failure, even when it comes
 *   with a refusal: it says nothing about the entry. Interrupting the drainer cancels every lookup at once and waits
 *   only for the writes already handed to the storage.
 * @example
 *   yield * Effect.forkScoped(HistoryDrainer.run(options));
 *
 * @param options What the drainer needs from the wallet.
 * @returns An effect that never completes on its own.
 */
export const run = <TState, TEntry, TDetails, E>(
  options: HistoryDrainerOptions<TState, TEntry, TDetails, E>,
): Effect.Effect<never> =>
  Effect.gen(function* () {
    const { trait, state, backlogOf, withBacklog } = options;
    const retryWindow = Duration.decode(options.retryWindow);
    // Synchronized, so that a scan's read of the backlog and its update of the statuses form one step that no worker's
    // change of status can fall between: a scan must never judge a status against a backlog older than that status.
    const statuses = yield* SynchronizedRef.make(HashMap.empty<string, Status<TEntry>>());
    const failures = yield* Ref.make(HashMap.empty<string, Failures>());
    const scansDue = yield* Queue.sliding<void>(1);
    const queue = yield* Queue.unbounded<string>();

    const askForScan = Effect.asVoid(Queue.offer(scansDue, undefined));

    const isDue = (owed: TEntry, status: Option.Option<Status<TEntry>>): boolean =>
      Option.match(status, {
        onNone: () => true,
        onSome: (current) => current._tag === 'Refused' && !trait.equals(owed, current.entry),
      });

    // Queues every owed entry that is idle, oldest first, and forgets refusals of entries no longer owed.
    const scan = SynchronizedRef.modifyEffect(statuses, (current) =>
      SubscriptionRef.get(state).pipe(
        Effect.map(backlogOf),
        Effect.map((backlog) => {
          const owedHashes = HashSet.fromIterable(backlog.map(trait.hashOf));
          const due = EArray.filter(backlog, (owed) => isDue(owed, HashMap.get(current, trait.hashOf(owed)))).map(
            trait.hashOf,
          );
          const kept = HashMap.filter(
            current,
            (status, hash) => status._tag !== 'Refused' || HashSet.has(owedHashes, hash),
          );
          return [due, EArray.reduce(due, kept, (next, hash) => HashMap.set(next, hash, queued))] as const;
        }),
      ),
    ).pipe(Effect.flatMap((due) => Queue.offerAll(queue, due)));

    const owedEntry = (hash: string) =>
      SubscriptionRef.get(state).pipe(
        Effect.map((current) => EArray.findFirst(backlogOf(current), (owed) => trait.hashOf(owed) === hash)),
      );

    // Refused only when every failure is a refusal and nothing died.
    const outcomeOf = (cause: Cause.Cause<E>): Outcome =>
      Cause.isFailure(cause) && !Cause.isDie(cause) && Chunk.every(Cause.failures(cause), options.isRefusal)
        ? 'refused'
        : 'temporary';

    // The callbacks are suspended so that one which throws, rather than returning a failing effect, is a defect here.
    const attempt = (entry: TEntry): Effect.Effect<Outcome> =>
      Effect.suspend(() => options.lookUp(entry)).pipe(
        Effect.flatMap((details) =>
          Effect.uninterruptible(
            Effect.suspend(() => options.write(entry, details)).pipe(
              Effect.zipRight(
                SubscriptionRef.update(state, (current) =>
                  withBacklog(current, removeIfUnchanged(trait, backlogOf(current), entry)),
                ),
              ),
            ),
          ),
        ),
        Effect.matchCause({ onSuccess: (): Outcome => 'written', onFailure: outcomeOf }),
      );

    const becomeIdle = (hash: string) =>
      SynchronizedRef.update(statuses, (current) => HashMap.remove(current, hash)).pipe(Effect.zipRight(askForScan));

    const written = (hash: string) =>
      Ref.update(failures, (current) => HashMap.remove(current, hash)).pipe(Effect.zipRight(becomeIdle(hash)));

    const refuse = (hash: string, entry: TEntry) =>
      SynchronizedRef.update(statuses, (current) => HashMap.set(current, hash, refusedAs(entry))).pipe(
        Effect.zipRight(
          Effect.logWarning(
            `The history entry for transaction ${hash} was refused. It stays owed, and is tried again once more of the transaction arrives or the wallet starts again.`,
          ),
        ),
        Effect.zipRight(askForScan),
      );

    const retryLater = (hash: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const draw = yield* Random.next;
        const { failuresNow, pastWindow, warnNow } = yield* Ref.modify(failures, (current) => {
          const before = Option.getOrElse(HashMap.get(current, hash), () => ({ first: now, count: 0, warned: false }));
          const outsideWindow = now - before.first >= Duration.toMillis(retryWindow);
          const after = { first: before.first, count: before.count + 1, warned: before.warned || outsideWindow };
          return [
            { failuresNow: after, pastWindow: outsideWindow, warnNow: outsideWindow && !before.warned },
            HashMap.set(current, hash, after),
          ] as const;
        });
        yield* SynchronizedRef.update(statuses, (current) => HashMap.set(current, hash, waiting));
        yield* Effect.logWarning(
          `The history entry for transaction ${hash} is still not written ${Duration.format(retryWindow)} after it first failed. It stays owed and is tried once a minute.`,
        ).pipe(Effect.when(() => warnNow));
        // Forked into the drainer's scope in one step, so no timer can outlive the drainer.
        yield* Effect.forkScoped(
          Effect.sleep(waitBeforeRetry(failuresNow, pastWindow, draw)).pipe(Effect.zipRight(becomeIdle(hash))),
        );
      });

    const work = (hash: string) =>
      SynchronizedRef.update(statuses, (current) => HashMap.set(current, hash, running)).pipe(
        Effect.zipRight(owedEntry(hash)),
        Effect.flatMap(
          Option.match({
            onNone: () => becomeIdle(hash),
            onSome: (entry) =>
              attempt(entry).pipe(
                Effect.flatMap((outcome) =>
                  ({
                    written: () => written(hash),
                    refused: () => refuse(hash, entry),
                    temporary: () => retryLater(hash),
                  })[outcome](),
                ),
              ),
          }),
        ),
      );

    const scanning = Queue.take(scansDue).pipe(Effect.zipRight(scan), Effect.forever);
    const watching = Stream.runForEach(state.changes, () => askForScan);
    const worker = Queue.take(queue).pipe(Effect.flatMap(work), Effect.forever);

    // Run as children of one effect, so that interrupting it reaches all of them at once.
    yield* Effect.all([scanning, watching, ...EArray.replicate(worker, options.concurrency ?? DEFAULT_CONCURRENCY)], {
      concurrency: 'unbounded',
      discard: true,
    });
    return yield* Effect.never;
  }).pipe(Effect.scoped);
