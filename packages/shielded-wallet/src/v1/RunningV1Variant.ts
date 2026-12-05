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
import type * as ledger from '@midnightntwrk/ledger-v8';
import {
  type Option,
  Effect,
  pipe,
  type Record,
  Scope,
  Stream,
  SubscriptionRef,
  Schedule,
  Duration,
  Sink,
  Console,
} from 'effect';
import { ProtocolVersion, VariantState } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  type WalletRuntimeError,
  type Variant,
  StateChange,
  VersionChangeType,
} from '@midnightntwrk/wallet-sdk-runtime/abstractions';
import { EitherOps } from '@midnightntwrk/wallet-sdk-utilities';
import { type SerializationCapability } from './Serialization.js';
import { type ChangesResult, type EventsSyncUpdate, type SyncCapability, type SyncService } from './Sync.js';
import { type TransactingCapability, type TokenTransfer, type BalancingResult } from './Transacting.js';
import {
  type BlocklessFinalizedEntryError,
  OtherWalletError,
  type TransactionHistoryError,
  type TransactionLookupRefusedError,
  type WalletError,
} from './WalletError.js';
import { type CoinsAndBalancesCapability } from './CoinsAndBalances.js';
import { type KeysCapability } from './Keys.js';
import { type CoinSelection } from '@midnightntwrk/wallet-sdk-capabilities';
import { CoreWallet, type HistoryBacklogItem } from './CoreWallet.js';
import { backlogItemOf, type TransactionHistoryService } from './TransactionHistory.js';

const progress = (state: CoreWallet): StateChange.StateChange<CoreWallet>[] => {
  const appliedIndex = state.progress?.appliedIndex ?? 0n;
  const highestRelevantWalletIndex = state.progress?.highestRelevantWalletIndex ?? 0n;
  const highestIndex = state.progress?.highestIndex ?? 0n;
  const highestRelevantIndex = state.progress?.highestRelevantIndex ?? 0n;

  const sourceGap = highestIndex - highestRelevantIndex;
  const applyGap = highestRelevantWalletIndex - appliedIndex;

  return [StateChange.ProgressUpdate({ sourceGap, applyGap })];
};

/**
 * Reports the protocol version a state observation implies, if any.
 *
 * @remarks
 *   Two situations call for a signal. The ordinary one is a transition: sync annotated the state with a version it did
 *   not have before, and the runtime decides whether that is a re-annotation inside this variant's range or a hand-over
 *   to the next one.
 *
 *   The other is a state that arrives already outside this variant's range — a snapshot serialized in the window between
 *   the annotation and the migration it should have caused, or one written by an older protocol version entirely.
 *   Nothing further will change that value, so waiting for a transition would strand the wallet on a version it does
 *   not own. Emitting on sight heals it.
 */
const protocolVersionChange = (
  previous: CoreWallet,
  current: CoreWallet,
  isInitial: boolean,
  activationRange: ProtocolVersion.ProtocolVersion.Range,
): StateChange.StateChange<CoreWallet>[] => {
  const transitioned = previous.protocolVersion != current.protocolVersion;
  const strandedOutsideRange = isInitial && !ProtocolVersion.withinRange(current.protocolVersion, activationRange);

  return transitioned || strandedOutsideRange
    ? [
        StateChange.VersionChange({
          change: VersionChangeType.Version({
            version: ProtocolVersion.ProtocolVersion(current.protocolVersion),
          }),
        }),
      ]
    : [];
};

export declare namespace RunningV1Variant {
  export type Context<TSerialized, TSyncUpdate, TTransaction, TStartAux> = {
    serializationCapability: SerializationCapability<CoreWallet, null, TSerialized>;
    syncService: SyncService<CoreWallet, TStartAux, TSyncUpdate>;
    syncCapability: SyncCapability<CoreWallet, TSyncUpdate, ChangesResult>;
    transactingCapability: TransactingCapability<ledger.ZswapSecretKeys, CoreWallet, TTransaction>;
    coinsAndBalancesCapability: CoinsAndBalancesCapability<CoreWallet>;
    keysCapability: KeysCapability<CoreWallet>;
    coinSelection: CoinSelection<ledger.QualifiedShieldedCoinInfo>;
    transactionHistoryService: TransactionHistoryService;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type AnyContext = Context<any, any, any, any>;
}

/**
 * How often a change's history entry is attempted again after an attempt gave up: its lookup outlasted
 * `getTransactionDetails`' own retry window, or the write failed. The change stays on the backlog meanwhile; the
 * attempts keep going until the wallet stops, past a hand-over to the next variant when the runtime runs them. An
 * attempt holds a lookup permit for the whole lookup, its own retry window included, and releases it between attempts,
 * so a change the indexer cannot answer for yet holds none while it waits here.
 */
const recordRetrySchedule = Schedule.spaced(Duration.minutes(1)).pipe(Schedule.jittered);

/** Every way one history write can fail: a {@link TransactionHistoryError} may clear by trying again, the others cannot. */
type HistoryWriteError = TransactionHistoryError | TransactionLookupRefusedError | BlocklessFinalizedEntryError;

export const V1Tag: unique symbol = Symbol('V1');

/**
 * This variant's core state, when this variant produced the wallet state it is read from.
 *
 * @remarks
 *   A shielded wallet's state carries its core state sealed, because that state is made of one ledger version's objects.
 *   This is how the variant — or a test or tool that needs its ledger-level detail — reads it back. A state another
 *   variant produced gives nothing, since this variant's ledger version could not read it.
 * @example
 *   ```typescript
 *   import { coreStateOf } from '@midnightntwrk/wallet-sdk-shielded/v1';
 *
 *   const state = await shieldedWallet.waitForSyncedState();
 *   // Some while the V1 variant runs; none once the wallet has handed over to the V2 variant.
 *   const core = coreStateOf(state);
 *   ```;
 *
 * @param walletState A state, as a shielded wallet emits it.
 * @returns This variant's core state, or nothing when another variant produced the state.
 */
export const coreStateOf = (walletState: Readonly<{ state: VariantState }>): Option.Option<CoreWallet> =>
  VariantState.unwrapFor<CoreWallet>(walletState.state, V1Tag);

export type DefaultRunningV1 = RunningV1Variant<
  string,
  EventsSyncUpdate,
  ledger.FinalizedTransaction,
  ledger.ZswapSecretKeys
>;

export class RunningV1Variant<TSerialized, TSyncUpdate, TTransaction, TStartAux> implements Variant.RunningVariant<
  typeof V1Tag,
  CoreWallet
> {
  readonly __polyTag__: typeof V1Tag = V1Tag;
  readonly #scope: Scope.Scope;
  /**
   * Starts history work beyond this variant, through the runtime, so a write still running when this variant hands over
   * to the next one finishes. Stopping the wallet gives that work a short grace to land, then interrupts the rest; each
   * interrupted write is logged. A context built outside the runtime does not offer this, and falls back to the
   * variant's own scope.
   */
  readonly #runBeyondVariant: (work: Effect.Effect<void>) => Effect.Effect<void>;
  readonly #context: Variant.VariantContext<CoreWallet>;
  readonly #v1Context: RunningV1Variant.Context<TSerialized, TSyncUpdate, TTransaction, TStartAux>;
  // This variant's cap on concurrent tx-history writes. Each sync batch forks its own fan-out fiber, so a per-batch
  // `concurrency` limit alone would let in-flight indexer queries grow with the number of live batches while their
  // lookups retry through the indexer-lag window. Every write acquires a permit here, making the cap span every batch
  // of this variant. Each variant has its own, and the writes a hand-over carries keep retrying until they land or the
  // wallet stops, so after a hand-over the wallet can run up to twice as many lookups, and the next variant looks up the
  // same carried items too.
  readonly #txHistoryPermits = Effect.makeSemaphore(8).pipe(Effect.runSync);

  readonly state: Stream.Stream<StateChange.StateChange<CoreWallet>, WalletRuntimeError>;
  /**
   * Writes the entries of every change the wallet's backlog carried when this variant first started syncing; runs at
   * most once however often it is evaluated.
   */
  readonly #writeCarriedBacklogOnce: Effect.Effect<void>;

  constructor(
    scope: Scope.Scope,
    context: Variant.VariantContext<CoreWallet>,
    v1Context: RunningV1Variant.Context<TSerialized, TSyncUpdate, TTransaction, TStartAux>,
  ) {
    this.#scope = scope;
    this.#runBeyondVariant = context.runBeyondVariant ?? ((work) => Effect.forkIn(work, scope).pipe(Effect.asVoid));
    this.#context = context;
    this.#v1Context = v1Context;
    this.#writeCarriedBacklogOnce = Effect.runSync(Effect.once(this.#writeCarriedBacklog()));
    this.state = Stream.fromEffect(context.stateRef.get).pipe(
      Stream.flatMap((initialState) =>
        context.stateRef.changes.pipe(
          // The accumulator carries the "have we seen anything yet" flag alongside the previous state: the first
          // observation is the only one that can be a restored state nobody has inspected against this variant's
          // range yet, and `SubscriptionRef.changes` replays the current value, so it is exactly this element.
          Stream.mapAccum(
            { previous: initialState, isInitial: true },
            (seen, current: CoreWallet) =>
              [{ previous: current, isInitial: false }, [seen.previous, current, seen.isInitial] as const] as const,
          ),
        ),
      ),
      Stream.mapConcat(
        ([previous, current, isInitial]: readonly [
          CoreWallet,
          CoreWallet,
          boolean,
        ]): StateChange.StateChange<CoreWallet>[] => {
          // TODO: emit progress only upon actual change
          return [
            StateChange.State({ state: current }),
            ...progress(current),
            ...protocolVersionChange(previous, current, isInitial, context.activationRange),
          ];
        },
      ),
    );
  }

  startSyncInBackground(startAux: TStartAux): Effect.Effect<void> {
    return this.startSync(startAux).pipe(
      Stream.runScoped(Sink.drain),
      Effect.forkScoped,
      Effect.provideService(Scope.Scope, this.#scope),
    );
  }

  startSync(startAux: TStartAux): Stream.Stream<void, WalletError, Scope.Scope> {
    return pipe(
      // The backlog is read before the sync applies anything, so a change the sync itself adds is not also read as
      // carried and looked up twice. Run once, outside the retried sync below, so a sync retry never repeats it.
      Stream.execute(this.#writeCarriedBacklogOnce),
      Stream.concat(this.#syncUpdates(startAux)),
    );
  }

  #syncUpdates(startAux: TStartAux): Stream.Stream<void, WalletError, Scope.Scope> {
    return pipe(
      SubscriptionRef.get(this.#context.stateRef),
      Stream.fromEffect,
      Stream.flatMap((state) => this.#v1Context.syncService.updates(state, startAux)),
      Stream.mapEffect((update) =>
        // Applying an update and starting the fiber that writes its entries happen as one uninterruptible step, so every
        // applied change has its write started; a change whose write never ran stays on the backlog for the next start.
        Effect.uninterruptibleMask((restore) =>
          SubscriptionRef.modifyEffect(this.#context.stateRef, (state) =>
            Effect.try({
              try: () => {
                const [newState, { changes, protocolVersion }] = this.#v1Context.syncCapability.applyUpdate(
                  state,
                  update,
                  this.#context.activationRange,
                );
                const items = changes.map((change) => backlogItemOf(change, protocolVersion));
                // Each change goes on the backlog in the update that applies it, so a snapshot of this state lists
                // every change whose entry is still owed.
                return [items, CoreWallet.addToHistoryBacklog(newState, items)] as const;
              },
              catch: (err) =>
                new OtherWalletError({
                  message: 'Error while applying sync update',
                  cause: err,
                }),
            }),
          ).pipe(
            Effect.flatMap((items) =>
              // Skip the tx-history fork entirely when there are no changes: forking for every update would start a
              // fiber per sync batch, even the progress-only ones, which adds up fast during catch-up.
              items.length === 0 ? Effect.void : pipe(this.#writeAll(items), restore, this.#runBeyondVariant),
            ),
          ),
        ),
      ),
      Stream.tapError((error) => Console.error(error)),
      Stream.retry(
        pipe(
          Schedule.exponential(Duration.seconds(1), 2),
          Schedule.map((delay) => {
            const maxDelay = Duration.minutes(2);
            const jitter = Duration.millis(Math.floor(Math.random() * 1000));
            const delayWithJitter = Duration.toMillis(delay) + Duration.toMillis(jitter);

            return Duration.millis(Math.min(delayWithJitter, Duration.toMillis(maxDelay)));
          }),
        ),
      ),
    );
  }

  /** Forks the writes of every item the backlog carried when this variant first started syncing. */
  #writeCarriedBacklog(): Effect.Effect<void> {
    return pipe(
      SubscriptionRef.get(this.#context.stateRef),
      Effect.flatMap((state) => {
        const carried = state.historyBacklog ?? [];
        return carried.length === 0 ? Effect.void : this.#runBeyondVariant(this.#writeAll(carried));
      }),
    );
  }

  /**
   * Writes the entry of each item, each in its own fiber, so one the indexer cannot answer for holds up the rest for at
   * most one lookup's retry window; the cap on simultaneous lookups across batches is the variant's semaphore acquired
   * around each write.
   */
  #writeAll(items: readonly HistoryBacklogItem[]): Effect.Effect<void> {
    return Effect.forEach(items, (item) => this.#write(item), { discard: true, concurrency: 'unbounded' });
  }

  /**
   * Looks up an item's details, writes its entry, then drops it from the backlog: dropped only once written, so a stop
   * at any point leaves it on the backlog, and the next start writes it again.
   */
  #write(item: HistoryBacklogItem): Effect.Effect<void> {
    const service = this.#v1Context.transactionHistoryService;
    return this.#recordWithRetries(
      item.hash,
      pipe(
        service.getTransactionDetails(item.hash),
        Effect.flatMap((metadata) => service.put(item, metadata)),
        Effect.zipRight(
          SubscriptionRef.update(this.#context.stateRef, (state) => CoreWallet.dropFromHistoryBacklog(state, item)),
        ),
      ),
    );
  }

  /**
   * Runs one history write for `hash` under a lookup permit, trying it again while it fails in a way waiting can fix
   * (an indexer outage longer than getTransactionDetails' retry window, or a failed write): until it lands, the change
   * stays on the backlog. It stops at a failure waiting cannot fix (a refused lookup, or a blockless entry); the change
   * then stays on the backlog until the wallet next starts or the V2 variant takes over at the v9 fork.
   */
  #recordWithRetries(hash: string, attempt: Effect.Effect<void, HistoryWriteError>): Effect.Effect<void> {
    const isRetryable = (error: HistoryWriteError): boolean => error._tag === 'Wallet.TransactionHistory';
    return pipe(
      this.#txHistoryPermits.withPermits(1)(attempt),
      Effect.tapErrorTag('Wallet.TransactionHistory', (error) =>
        Effect.logWarning(error, `Failed to record shielded tx-history section for ${hash}; trying again`),
      ),
      Effect.retry({ schedule: recordRetrySchedule, while: isRetryable }),
      Effect.onInterrupt(() =>
        Effect.logWarning(
          `Shielded tx-history section for ${hash} not recorded when the wallet stopped; it stays on the backlog for the next start`,
        ),
      ),
      Effect.catchAllCause((cause) =>
        // A failure waiting cannot fix, or a defect. Surface it as a structured error carrying the tx hash.
        Effect.logError(
          cause,
          `Failed to record shielded tx-history section for ${hash} and will not try again until the wallet next starts or the V2 variant takes over; it stays on the backlog`,
        ),
      ),
    );
  }

  balanceTransaction(
    secretKeys: ledger.ZswapSecretKeys,
    tx: ledger.Transaction<ledger.Signaturish, ledger.Proofish, ledger.Bindingish>,
    ttl?: Date,
  ): Effect.Effect<BalancingResult, WalletError> {
    return SubscriptionRef.modifyEffect(this.#context.stateRef, (state) => {
      return pipe(
        this.#v1Context.transactingCapability.balanceTransaction(secretKeys, state, tx, ttl),
        EitherOps.toEffect,
      );
    });
  }

  transferTransaction(
    secretKeys: ledger.ZswapSecretKeys,
    outputs: ReadonlyArray<TokenTransfer>,
    ttl?: Date,
  ): Effect.Effect<ledger.UnprovenTransaction, WalletError> {
    return SubscriptionRef.modifyEffect(this.#context.stateRef, (state) => {
      return pipe(
        this.#v1Context.transactingCapability.makeTransfer(secretKeys, state, outputs, ttl),
        EitherOps.toEffect,
      );
    });
  }

  initSwap(
    secretKeys: ledger.ZswapSecretKeys,
    desiredInputs: Record<ledger.RawTokenType, bigint>,
    desiredOutputs: ReadonlyArray<TokenTransfer>,
    ttl?: Date,
  ): Effect.Effect<ledger.UnprovenTransaction, WalletError> {
    return SubscriptionRef.modifyEffect(this.#context.stateRef, (state) => {
      return pipe(
        this.#v1Context.transactingCapability.initSwap(secretKeys, state, desiredInputs, desiredOutputs, ttl),
        EitherOps.toEffect,
      );
    });
  }

  revertTransaction(
    transaction: ledger.Transaction<ledger.Signaturish, ledger.Proofish, ledger.Bindingish>,
  ): Effect.Effect<void, WalletError> {
    return SubscriptionRef.updateEffect(this.#context.stateRef, (state) => {
      return pipe(this.#v1Context.transactingCapability.revertTransaction(state, transaction), EitherOps.toEffect);
    });
  }

  revertFailedSegments(
    transaction: ledger.Transaction<ledger.Signaturish, ledger.Proofish, ledger.Bindingish>,
    failedSegments: ReadonlyArray<number>,
  ): Effect.Effect<void, WalletError> {
    return SubscriptionRef.updateEffect(this.#context.stateRef, (state) => {
      return pipe(
        this.#v1Context.transactingCapability.revertFailedSegments(state, transaction, failedSegments),
        EitherOps.toEffect,
      );
    });
  }

  serializeState(state: CoreWallet): TSerialized {
    return this.#v1Context.serializationCapability.serialize(state);
  }
}
