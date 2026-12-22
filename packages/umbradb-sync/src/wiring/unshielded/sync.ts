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
import { IndexerLiveness } from '@midnightntwrk/wallet-sdk-abstractions';
import { type CoreWallet, type Sync, WalletError } from '@midnightntwrk/wallet-sdk-unshielded-wallet/v2';
import { Array as EArray, Chunk, Deferred, Effect, FiberId, HashMap, Match, Option, pipe, Queue, Stream } from 'effect';
import type { ChainBlock, UnshieldedFrame } from '../../umbradb/chain.js';
import { UmbraAnswerError } from '../../umbradb/errors.js';
import { messageOf } from '../../umbradb/redact.js';
import type { TopicEvent } from '../../umbradb/types.js';
import type { UmbraConnection } from '../types.js';
import {
  type Held,
  heldAfter,
  heightOf,
  keyOf,
  type Movement,
  movementsOfFrame,
  movementsOfRows,
  type SyncUpdate,
} from './movements.js';
import { makeReadiness } from './readiness.js';
import { updateBeforeSession, updateOf } from './updates.js';

/** What the updates given so far amount to. */
interface Given {
  /** The last transaction given, or the wallet's own at the start. */
  readonly position: number;
  /** The last block whose changes were all given; of the wallet's own position, some may be missing. */
  readonly height: number;
  readonly held: Held;
}

/** What is given after a step, and the updates to give for it. */
type Step = readonly [Given, Stream.Stream<SyncUpdate>];

type Event =
  | Extract<TopicEvent<UnshieldedFrame>, { readonly kind: 'connected' | 'frame' }>
  /** Everything above what was given is to be read over HTTP. */
  | { readonly kind: 'read' };

const READ: Event = { kind: 'read' };
/** Frames that wait while a read runs. When more come the oldest go, and the jump they leave is read over HTTP. */
const WAITING_EVENTS = 256;
const BLOCK_READS_AT_ONCE = 4;

/**
 * The unshielded wallet's changes from UmbraDB: one read of everything above the wallet's position, then the frames of
 * `unshielded.changes`, each update once and along the chain. What frames do not tell is read over HTTP: after a new
 * connection or a skipped frame, for a block with too many changes for a message, for a spend of an output that is not
 * held, and when nothing comes for a while. What fails is read again until it holds, and the wallet does not read
 * synced meanwhile. Only the connection's end fails the stream; its close leaves the wallet as it is.
 *
 * @param connection The open connection; the service is of one wallet, as the connection is.
 * @param isRestored Whether the wallet was saved before: nothing it reads is then from before the session.
 * @returns The service, for the SDK's default capability.
 */
export const makeUnshieldedSync = (
  connection: UmbraConnection,
  isRestored: boolean,
): Sync.SyncService<CoreWallet, SyncUpdate> => {
  const { blocks, client, head, options, timing, topics } = connection;
  const readiness = makeReadiness(connection);
  const closed = Deferred.unsafeMake<void>(FiberId.none);
  connection.onClose(() => void Deferred.unsafeDone(closed, Effect.void));

  const attempt = <A>(read: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, WalletError.SyncWalletError> =>
    Effect.tryPromise({ try: read, catch: syncError });

  /** What was on the chain when a new wallet connected. */
  const isBeforeSession = ({ place }: Movement): boolean => !isRestored && place.height <= head.height;
  const namesTransaction = (movement: Movement): boolean => options.historyBeforeSession || !isBeforeSession(movement);

  /** The followed block when it is one of the session's and still kept, else read by itself. */
  const blockAt = (height: number): Effect.Effect<ChainBlock, WalletError.SyncWalletError> =>
    attempt(async (signal) => {
      if (height > head.height) await blocks.readTo(height, { signal });
      return blocks.at(height) ?? client.block(height, 'the blocks of old unshielded rows', { signal });
    });

  const updatesOf = (
    movements: readonly Movement[],
  ): Effect.Effect<readonly SyncUpdate[], WalletError.SyncWalletError> =>
    Effect.gen(function* () {
      const heights = EArray.dedupe(movements.filter(namesTransaction).map(({ place }) => place.height));
      const read = yield* Effect.forEach(heights, blockAt, { concurrency: BLOCK_READS_AT_ONCE });
      const byHeight = new Map(read.map((block) => [block.height, block]));
      return yield* Effect.forEach(movements, (movement) => {
        const block = byHeight.get(movement.place.height);
        return block === undefined
          ? Effect.succeed(updateBeforeSession(movement, Number(connection.protocolVersion)))
          : Effect.mapError(updateOf(movement, block), syncError);
      });
    });

  /**
   * The last position, which also marks the wallet connected, then the movements: the wallet knows that it is behind
   * until it took the last of them. The changes count as read once it did, which is when the next update is asked for.
   */
  const give = (
    given: Given,
    movements: readonly Movement[],
    height: number,
  ): Effect.Effect<Step, WalletError.SyncWalletError> =>
    Effect.gen(function* () {
      const updates = yield* updatesOf(movements);
      const position = EArray.last(movements).pipe(
        Option.match({ onNone: () => given.position, onSome: (last) => last.position }),
      );
      const progress: SyncUpdate = {
        type: 'UnshieldedTransactionsProgress',
        highestTransactionId: position,
        protocolVersion: Number(connection.protocolVersion),
      };
      return [
        { position, height, held: heldAfter(given.held, movements) },
        Stream.concat(
          Stream.fromChunk(Chunk.prepend(Chunk.fromIterable(updates), progress)),
          Stream.execute(readiness.changesRead(height)),
        ),
      ];
    });

  /** Everything above the position over HTTP, from the last block given on: a wallet may hold a part of that one. */
  const read = (address: string, given: Given): Effect.Effect<Step, WalletError.SyncWalletError> =>
    Effect.gen(function* () {
      const since = given.height - 1;
      const { height, hash, rows } = yield* attempt((signal) =>
        since < 0
          ? client.unshieldedOutputs(address, { signal })
          : client.unshieldedChanges(address, since, { signal }),
      );
      if (height < given.height) {
        return yield* Effect.fail(
          syncError(new UmbraAnswerError('the unshielded rows end below a block given before')),
        );
      }
      if ((blocks.at(height)?.hash ?? hash) !== hash) {
        return yield* Effect.fail(
          syncError(new UmbraAnswerError(`the unshielded rows are of another block ${height} than the one followed`)),
        );
      }
      const movements = yield* Effect.mapError(movementsOfRows(rows, address, connection.eraFirstHeight), syncError);
      return yield* give(
        given,
        movements.filter(({ position }) => position > given.position),
        height,
      );
    });

  const follow = (
    address: string,
    given: Given,
    frame: Extract<Event, { readonly kind: 'frame' }>,
  ): Effect.Effect<Step, WalletError.SyncWalletError> =>
    Effect.gen(function* () {
      if (frame.messages.length === 0) return yield* give(given, [], frame.height);
      const block = yield* blockAt(frame.height);
      const movements = movementsOfFrame(frame.messages, block, address, given.held);
      return yield* Option.match(movements, {
        onNone: () => read(address, given),
        onSome: (known) => give(given, known, frame.height),
      });
    });

  const step = (address: string, given: Given, event: Event): Effect.Effect<Step, WalletError.SyncWalletError> => {
    const nothing = Effect.succeed([given, Stream.empty] as const);
    return Match.value(event).pipe(
      Match.discriminatorsExhaustive('kind')({
        // At the block given last nothing was missed. Below it the event waited behind a read that went further.
        connected: ({ height }) =>
          height > given.height ? read(address, given) : height === given.height ? give(given, [], height) : nothing,
        frame: (frame) =>
          frame.height > given.height + 1
            ? read(address, given)
            : frame.height > given.height
              ? follow(address, given, frame)
              : nothing,
        read: () => read(address, given),
      }),
    );
  };

  /** What the topic tells from now on. */
  const eventsOf = (address: string) =>
    Effect.gen(function* () {
      const waiting = yield* Queue.sliding<Event>(WAITING_EVENTS);
      yield* Effect.acquireRelease(
        Effect.sync(() => [
          topics.unshieldedChanges(address, (event) => {
            // A frame's height shows a gap before it, and a read comes when the socket stays away.
            if (event.kind === 'connected' || event.kind === 'frame') waiting.unsafeOffer(event);
          }),
          // The read fails at once, which is when the end is looked at.
          connection.onEnd(() => void waiting.unsafeOffer(READ)),
        ]),
        (releases) => Effect.sync(() => releases.forEach((release) => release())),
      );
      return waiting;
    });

  /** Until the topics are connected again, `waitMs` at most. The read that follows holds what other events told. */
  const pause = (events: Queue.Dequeue<Event>, waitMs: number): Effect.Effect<void> =>
    Queue.take(events).pipe(
      Effect.repeat({ while: ({ kind }) => kind === 'frame' }),
      Effect.timeoutOption(waitMs),
      Effect.asVoid,
    );

  /** One step, and when it fails a read of everything above what was given, until one holds or the connection ends. */
  const stepWhole = (
    address: string,
    events: Queue.Dequeue<Event>,
    given: Given,
    event: Event,
    waitMs = timing.requestRetryMs,
  ): Effect.Effect<Step, WalletError.SyncWalletError> =>
    step(address, given, event).pipe(
      Effect.catchAll((error) =>
        Effect.gen(function* () {
          yield* readiness.changesFailed;
          if (connection.ended !== undefined) return yield* Effect.fail(syncError(connection.ended));
          connection.log(`the unshielded changes were not read, again in ${waitMs} ms: ${error.message}`);
          yield* pause(events, waitMs);
          return yield* stepWhole(address, events, given, READ, Math.min(2 * waitMs, timing.reconnectMaxMs));
        }),
      ),
    );

  return {
    updates: (state) =>
      Stream.unwrapScoped(
        Effect.gen(function* () {
          const { address } = state.publicKey;
          const events = yield* eventsOf(address);
          const next = Queue.take(events).pipe(
            Effect.timeoutTo({
              duration: timing.unshieldedQuietMs,
              onSuccess: (event): Event => event,
              onTimeout: () => READ,
            }),
          );
          return Stream.concat(Stream.succeed(READ), Stream.repeatEffect(next)).pipe(
            Stream.mapAccumEffect(givenBy(state), (given, event) => stepWhole(address, events, given, event)),
            Stream.flatten(),
          );
        }),
      ).pipe(Stream.interruptWhenDeferred(closed), Stream.concat(silence)),
    livenessUpdates: () =>
      readiness.verdicts.pipe(
        Stream.interruptWhenDeferred(closed),
        Stream.concat(Stream.succeed({ type: 'IndexerLiveness' as const, verdict: IndexerLiveness.Unknown() })),
      ),
  };
};

/** Gives nothing and never ends: the SDK takes the end of the updates for a failure. `Stream.never` holds a timer. */
const silence = Stream.fromEffect(Effect.async<never>(() => undefined));

const syncError = (error: unknown): WalletError.SyncWalletError =>
  new WalletError.SyncWalletError({ message: messageOf(error), cause: error });

/** What a wallet holds already. */
const givenBy = ({ progress, state }: CoreWallet): Given => {
  const position = Number(progress.appliedId);
  return {
    position,
    height: heightOf(position),
    held: pipe(state.availableUtxos, HashMap.union(HashMap.map(state.pendingUtxos, ({ utxo }) => utxo)), (outputs) =>
      HashMap.fromIterable(EArray.map(HashMap.toValues(outputs), (output) => [keyOf(output.utxo), output])),
    ),
  };
};
