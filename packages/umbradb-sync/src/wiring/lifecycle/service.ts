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
  Lifecycle,
  type TransactionLifecycleService,
  TransactionLifecycleServiceEffectImpl,
  TransactionLifecycleServiceImpl,
  type WallClock,
} from '@midnightntwrk/wallet-sdk-capabilities/transactionLifecycle';
import { lifecycleTransactionTraits, type LifecycleTx } from '@midnightntwrk/wallet-sdk-facade';
import { Clock, Context, Effect, Either, Scope, type Stream } from 'effect';
import { messageOf } from '../../umbradb/redact.js';
import { indexerPlaceholder } from '../placeholder.js';
import type { UmbraConnection } from '../types.js';
import { type TransactionStatus, transactionStatusOf } from './status.js';

/** What the SDK's poller asks the environment for besides a scope: a client for its one query. */
type QueryClient = Exclude<
  Effect.Effect.Context<ReturnType<TransactionLifecycleServiceEffectImpl<LifecycleTx>['startPolling']>>,
  Scope.Scope
>;

/**
 * The poller's query client, under the key the SDK gives it. The class of that name is in the SDK's indexer client,
 * which this package does not import; a service is found by its key alone.
 */
const QueryClient = Context.GenericTag<
  QueryClient,
  {
    readonly query: (
      document: unknown,
      variables: { readonly transactionId: string },
    ) => Effect.Effect<TransactionStatus>;
  }
>('@midnight-ntwrk/indexer-client#QueryClient');

/** The SDK's records and poller, with the poller's query answered by UmbraDB. */
class PolledFromUmbraDb extends TransactionLifecycleServiceEffectImpl<LifecycleTx> {
  readonly #connection: UmbraConnection;

  constructor(connection: UmbraConnection, stored?: Lifecycle.TransactionLifecycle<LifecycleTx>) {
    super(traitsOf(connection), stored);
    this.#connection = connection;
  }

  override startPolling(ticks: Stream.Stream<unknown>): Effect.Effect<void, Error, Scope.Scope> {
    return super
      .startPolling(ticks)
      .pipe(Effect.provideService(QueryClient, { query: (_document, asked) => this.#statusOf(asked.transactionId) }));
  }

  /** A failed read finds nothing, so the record stays as it is and is asked about again a second later. */
  #statusOf(identifier: string): Effect.Effect<TransactionStatus> {
    const { client, log } = this.#connection;
    return Effect.tryPromise((signal) => client.transactionsByIdentifier(identifier, { signal })).pipe(
      Effect.catchAll(({ error }) =>
        Effect.sync(() => {
          log(`a transaction could not be looked up, and is again in a second: ${messageOf(error)}`);
          return [];
        }),
      ),
      Effect.map(transactionStatusOf),
    );
  }
}

const traitsOf = ({ options }: UmbraConnection) => lifecycleTransactionTraits(options.ledger9From);

/** The Effect clock that reads the facade's, and sleeps as the system's does. */
const effectClockOf = (clock: WallClock): Clock.Clock => {
  const millis = (): number => clock.now().getTime();
  const nanos = (): bigint => BigInt(millis()) * 1_000_000n;
  const system = Clock.make();
  return {
    [Clock.ClockTypeId]: Clock.ClockTypeId,
    unsafeCurrentTimeMillis: millis,
    currentTimeMillis: Effect.sync(millis),
    unsafeCurrentTimeNanos: nanos,
    currentTimeNanos: Effect.sync(nanos),
    sleep: (duration) => system.sleep(duration),
  };
};

/**
 * The facade's `transactionLifecycleService`: the SDK's own, except that what became of a transaction is read from
 * UmbraDB. A transaction counts as found when it carries every identifier of the one the wallet built.
 *
 * @example
 *   ```typescript
 *   const facade = await WalletFacade.init({ transactionLifecycleService: lifecycleService(connection, stored), … });
 *   const stored = await facade.transactionLifecycleService.serializeState();
 *   ```;
 *
 * @param connection The open connection.
 * @param stored What `serializeState` gave before; the records go on from it.
 * @returns The factory the facade calls. It rejects when `stored` cannot be read.
 */
export const lifecycleService =
  (connection: UmbraConnection, stored?: string) =>
  async (
    _configuration: unknown,
    { clock }: { readonly clock: WallClock },
  ): Promise<TransactionLifecycleService<LifecycleTx>> => {
    const records =
      stored === undefined
        ? undefined
        : Either.getOrThrowWith(
            Lifecycle.deserialize(stored, traitsOf(connection)),
            () => new Error('the stored transaction records cannot be read'),
          );
    return new TransactionLifecycleServiceImpl(
      new PolledFromUmbraDb(connection, records),
      await Effect.runPromise(Scope.make()),
      // The SDK's class builds its indexer client from this whatever the poller uses.
      { indexerClientConnection: indexerPlaceholder },
      effectClockOf(clock),
    );
  };
