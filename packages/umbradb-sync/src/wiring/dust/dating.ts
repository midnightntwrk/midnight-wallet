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
 * The time a Dust spend declares. It must be the time of the pass whose trees the wallet holds, and the SDK checks a
 * time it is given for nothing: this checks it, and reads once more when the pass is too old for the transaction.
 */
import { Cause, Data, Effect, Option, Predicate, Runtime } from 'effect';
import type { BlockData, BlockDataSource, HeldDustBlock } from '../block-data.js';
import type { UpdateGate } from '../save/gate.js';
import type { UmbraConnection } from '../types.js';

/** No Dust the wallet can hold now pays for a transaction that is valid for so long. */
export class TtlNotCoveredError extends Data.TaggedError('UmbraDb.TtlNotCovered')<{ readonly message: string }> {}

/** The wallet's Dust is too old for the transaction, and a new pass did not help. */
export class DustTooOldError extends Data.TaggedError('UmbraDb.DustTooOld')<{ readonly message: string }> {}

interface DatingParts {
  readonly connection: Pick<UmbraConnection, 'globalTtlSeconds' | 'options' | 'platform'>;
  readonly gate: UpdateGate;
  readonly blockData: Pick<BlockDataSource, 'newest' | 'holds'>;
  /** The block of the pass whose state the wallet holds. */
  readonly held: () => HeldDustBlock | undefined;
  /** Resolves once the wallet holds a pass above the height. */
  readonly passAbove: (height: number) => Promise<void>;
}

/** Builds one spend at the time it is given. */
type Spend<Built> = (currentTime: Date) => Promise<Built>;
type SpendDating = <Built>(ttl: Date, spend: Spend<Built>) => Promise<Built>;

type Attempt<Built> =
  | { readonly kind: 'built'; readonly built: Built }
  | { readonly kind: 'too old' | 'falls short'; readonly height: number; readonly error: Error };

/**
 * Spends run one at a time, and no update reaches the Dust wallet from the reading of its time until the spend is
 * built. A spend makes one pass at most: when the held one does not reach the transaction's TTL, or when Dust falls
 * short at its time and a newer block exists; for an amount no more than once every `retrySeconds`.
 */
export const spendDating = (parts: DatingParts): SpendDating => {
  const { connection, gate, blockData, held, passAbove } = parts;
  const turn = Effect.unsafeMakeSemaphore(1);
  const amounts = { lastMs: Number.NEGATIVE_INFINITY };

  const mayReadForAmount = (): boolean => {
    const nowMs = connection.platform.monotonic();
    if (nowMs - amounts.lastMs < connection.options.retrySeconds * 1000) return false;
    amounts.lastMs = nowMs;
    return true;
  };

  const attempt = <Built>(ttl: Date, spend: Spend<Built>): Effect.Effect<Attempt<Built>, Error> =>
    Effect.gen(function* () {
      yield* gate.hold;
      const newest = yield* reading(() => blockData.newest());
      const graceMs = graceOf(newest);
      if (newest.timestamp.getTime() + graceMs < ttl.getTime()) {
        return yield* Effect.fail(
          new TtlNotCoveredError({
            message:
              `a Dust spend made now is accepted until ${isoAfter(newest.timestamp, graceMs)}, and the transaction ` +
              `is valid until ${ttl.toISOString()}: give it an earlier TTL`,
          }),
        );
      }
      const block = held();
      if (block === undefined || !(yield* reading(() => covers(block, newest, ttl)))) {
        const error = new DustTooOldError({
          message: `the wallet's Dust is of ${block === undefined ? 'no block yet' : isoAfter(new Date(block.timeMs), 0)}`,
        });
        return { kind: 'too old', height: block?.height ?? -1, error } as const;
      }
      return yield* reading(() => spend(new Date(block.timeMs))).pipe(
        Effect.map((built) => ({ kind: 'built', built }) as const),
        Effect.catchIf(
          (error) => isShort(error) && newest.height > block.height,
          (error) => Effect.succeed({ kind: 'falls short', height: block.height, error } as const),
        ),
      );
    }).pipe(Effect.scoped);

  const covers = async (block: HeldDustBlock, newest: BlockData, ttl: Date): Promise<boolean> =>
    block.timeMs + graceOf(newest) >= ttl.getTime() &&
    newest.timestamp.getTime() - block.timeMs <= connection.globalTtlSeconds * 1000 &&
    (await blockData.holds(block));

  const dated = <Built>(ttl: Date, spend: Spend<Built>): Effect.Effect<Built, Error> =>
    Effect.gen(function* () {
      const first = yield* attempt(ttl, spend);
      if (first.kind === 'built') return first.built;
      if (first.kind === 'falls short' && !mayReadForAmount()) return yield* Effect.fail(first.error);
      yield* reading(() => passAbove(first.height));
      const second = yield* attempt(ttl, spend);
      return second.kind === 'built' ? second.built : yield* Effect.fail(second.error);
    });

  return (ttl, spend) => Effect.runPromise(turn.withPermits(1)(dated(ttl, spend))).catch(rethrowFailure);
};

const graceOf = ({ ledgerParameters }: BlockData): number =>
  Number(ledgerParameters.dust.dustGracePeriodSeconds) * 1000;

const isoAfter = (time: Date, ms: number): string => new Date(time.getTime() + ms).toISOString();

/** A promise as an effect that fails with what the promise rejected with. */
const reading = <Value>(work: () => Promise<Value>): Effect.Effect<Value, Error> =>
  Effect.tryPromise({
    try: work,
    catch: (error) => (error instanceof Error ? error : new Error('a read failed', { cause: error })),
  });

/** The typed failure inside the wrapper an SDK promise rejects with. */
const failureOf = (error: unknown): unknown =>
  Runtime.isFiberFailure(error)
    ? Option.getOrElse(Cause.failureOption(error[Runtime.FiberFailureCauseId]), (): unknown => error)
    : error;

const isShort = (error: Error): boolean => Predicate.isTagged(failureOf(error), 'Wallet.InsufficientFunds');

const rethrowFailure = (error: unknown): never => {
  throw failureOf(error);
};
