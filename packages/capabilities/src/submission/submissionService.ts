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
import { Cause, Data, Effect, Encoding, Exit, Fiber, pipe, Scope } from 'effect';
import {
  NodeClient,
  NodeClientError,
  PolkadotNodeClient,
  SubmissionEvent as SubmissionEventImported,
} from '@midnightntwrk/wallet-sdk-node-client/effect';
import type * as ledgerV10 from '@midnightntwrk/ledger-v10';
import type * as ledgerV8 from '@midnightntwrk/ledger-v8';
import type * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { SerializedTransaction } from '@midnightntwrk/wallet-sdk-abstractions';
import {
  type SimulatorState as V10SimulatorState,
  getLastBlock as getV10LastBlock,
} from '../simulation/v10/SimulatorState.js';
import {
  type SimulatorState as V9SimulatorState,
  getLastBlock as getV9LastBlock,
} from '../simulation/v9/SimulatorState.js';

export const SubmissionEvent = SubmissionEventImported;
export type SubmissionEvent = SubmissionEventImported.SubmissionEvent;
export declare namespace SubmissionEventCases {
  export type Finalized = SubmissionEventImported.Cases.Finalized;
  export type Submitted = SubmissionEventImported.Cases.Submitted;
  export type InBlock = SubmissionEventImported.Cases.InBlock;
}

export class SubmissionError extends Data.TaggedError('SubmissionError')<{
  message: string;
  cause?: unknown;
}> {}

export type SubmitTransactionMethod<TTransaction> = {
  (transaction: TTransaction, waitForStatus: 'Submitted'): Promise<SubmissionEventCases.Submitted>;
  (transaction: TTransaction, waitForStatus: 'InBlock'): Promise<SubmissionEventCases.InBlock>;
  (transaction: TTransaction, waitForStatus: 'Finalized'): Promise<SubmissionEventCases.Finalized>;
  (transaction: TTransaction): Promise<SubmissionEventCases.InBlock>;
  (transaction: TTransaction, waitForStatus?: 'Submitted' | 'InBlock' | 'Finalized'): Promise<SubmissionEvent>;
};

export type SubmitTransactionMethodEffect<TTransaction> = {
  (
    transaction: TTransaction,
    waitForStatus: 'Submitted',
  ): Effect.Effect<SubmissionEventCases.Submitted, SubmissionError>;
  (transaction: TTransaction, waitForStatus: 'InBlock'): Effect.Effect<SubmissionEventCases.InBlock, SubmissionError>;
  (
    transaction: TTransaction,
    waitForStatus: 'Finalized',
  ): Effect.Effect<SubmissionEventCases.Finalized, SubmissionError>;
  (transaction: TTransaction): Effect.Effect<SubmissionEventCases.InBlock, SubmissionError>;
  (
    transaction: TTransaction,
    waitForStatus?: 'Submitted' | 'InBlock' | 'Finalized',
  ): Effect.Effect<SubmissionEvent, SubmissionError>;
};

export interface SubmissionServiceEffect<TTransaction> {
  submitTransaction: SubmitTransactionMethodEffect<TTransaction>;
  close(): Effect.Effect<void>;
}

/**
 * Submits finalized transactions to a node and reports how far each got, as promises.
 *
 * @remarks
 *   A rejection decides whether the facade releases the coins and Dust the transaction booked, as
 *   `classifySubmissionFailure` reads it. They are released only when the rejection is a `SubmissionError` (recognised
 *   by its `_tag`, so a copy from another installed version counts), bare or as the `FiberFailure` `Effect.runPromise`
 *   rejects with, whose `cause` proves no block holds this send of the transaction: the node client's
 *   `TransactionUsurpedError`, `TransactionInvalidError` or `ConnectionError` (never sent), a node-client
 *   `SubmissionError` whose cause is a JSON-RPC answer with one of the author RPC's pool-refusal codes (polkadot-sdk
 *   `substrate/client/rpc-api/src/author/error.rs`), or the simulator's `LedgerError` discard. Any other rejection,
 *   `TransactionDroppedError` and an application's own error among them, keeps them booked until sync or the
 *   transaction's TTL settles them. A node refuses a transaction a block already holds the same way it refuses one it
 *   never saw, so even a proven exclusion releases only when no earlier send of the transaction may be in a block.
 */
export interface SubmissionService<TTransaction> {
  submitTransaction: SubmitTransactionMethod<TTransaction>;
  close(): Promise<void>;
}

export type DefaultSubmissionConfiguration = {
  relayURL: URL;
};

/** A transaction any ledger version has proved and bound, and so one a node will put in a block. */
export type AnyVersionFinalizedTransaction =
  ledgerV8.FinalizedTransaction | ledgerV9.FinalizedTransaction | ledgerV10.FinalizedTransaction;

/**
 * Submits transactions to a node through its relay.
 *
 * @remarks
 *   The node takes a transaction's bytes, whichever ledger version wrote them, so left unnamed the transaction type is
 *   either ledger version's finalized transaction: never one still to be proved or bound, which no block would take.
 * @example
 *   ```typescript
 *   const submission = makeDefaultSubmissionServiceEffect({ relayURL: new URL('ws://localhost:9944') });
 *   const inBlock = yield* submission.submitTransaction(finalizedTransaction, 'InBlock');
 *   yield* submission.close();
 *   ```;
 *
 * @param config The relay to submit through.
 * @returns A submission service that closes its connection on `close`.
 */
export const makeDefaultSubmissionServiceEffect = <
  TTransaction extends { serialize: () => Uint8Array; toString: () => string } = AnyVersionFinalizedTransaction,
>(
  config: DefaultSubmissionConfiguration,
): SubmissionServiceEffect<TTransaction> => {
  // The client is built in the background, so the service is usable at once, and in a scope the service owns. Closing
  // interrupts a build still waiting for the node, which stops its connection attempt, then releases a built client.
  const scope = Scope.make().pipe(Effect.runSync);
  const clientBuild = PolkadotNodeClient.make({ nodeURL: config.relayURL }).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.runFork,
  );

  // A build interrupted by `close` never produced a client, so a submission arriving after it fails instead of waiting.
  const client: Effect.Effect<NodeClient.Service, NodeClientError.NodeClientError> = pipe(
    Fiber.await(clientBuild),
    Effect.flatMap((exit) =>
      Exit.isFailure(exit) && Cause.isInterruptedOnly(exit.cause)
        ? Effect.fail(
            new NodeClientError.ConnectionError({
              message: `The submission service was closed before it connected to ${config.relayURL.toString()}`,
            }),
          )
        : exit,
    ),
  );

  const submit = (transaction: TTransaction, waitForStatus: SubmissionEvent['_tag'] = 'InBlock') => {
    return pipe(
      NodeClient.sendMidnightTransactionAndWait(SerializedTransaction.from(transaction), waitForStatus),
      Effect.provideServiceEffect(NodeClient.NodeClient, client),
      Effect.mapError((err) => new SubmissionError({ message: 'Transaction submission error', cause: err })),
    );
  };

  return {
    submitTransaction: submit as SubmitTransactionMethodEffect<TTransaction>,
    close(): Effect.Effect<void> {
      // Releasing the client is the last use of it, so a release that fails is logged rather than failing the caller.
      return pipe(Fiber.interrupt(clientBuild), Effect.zipRight(Scope.close(scope, Exit.void)), Effect.ignoreLogged);
    },
  };
};

/**
 * The promise-facing surface of {@link makeDefaultSubmissionServiceEffect}.
 *
 * @example
 *   ```typescript
 *   const submission = makeDefaultSubmissionService({ relayURL: new URL('ws://localhost:9944') });
 *   const inBlock = await submission.submitTransaction(finalizedTransaction, 'InBlock');
 *   await submission.close();
 *   ```;
 *
 * @param config The relay to submit through.
 * @returns A submission service that closes its connection on `close`.
 */
export const makeDefaultSubmissionService = <
  TTransaction extends { serialize: () => Uint8Array } = AnyVersionFinalizedTransaction,
>(
  config: DefaultSubmissionConfiguration,
): SubmissionService<TTransaction> => {
  const effectService = makeDefaultSubmissionServiceEffect<TTransaction>(config);

  const submit = (transaction: TTransaction, waitForStatus: SubmissionEvent['_tag'] = 'InBlock') =>
    effectService.submitTransaction(transaction, waitForStatus).pipe(Effect.runPromise);

  return {
    submitTransaction: submit as SubmitTransactionMethod<TTransaction>,
    close: () => effectService.close().pipe(Effect.runPromise),
  };
};

/** A simulator a submission service submits to and reads blocks from, whichever ledger version it runs. */
type SimulatorSubmissionConfiguration<TTransaction, TState> = {
  simulator: {
    submitTransaction: (transaction: TTransaction) => Effect.Effect<void, Error>;
    getLatestState: () => Effect.Effect<TState>;
  };
};

/** Submission to a simulator, written once over how its state names the latest block. */
const simulatorSubmissionService =
  <TState>(lastBlockOf: (state: TState) => Readonly<{ number: bigint; hash: string }> | undefined) =>
  <TTransaction extends { serialize: () => Uint8Array }>(waitForStatus: 'Submitted' | 'InBlock' | 'Finalized') =>
  (config: SimulatorSubmissionConfiguration<TTransaction, TState>): SubmissionServiceEffect<TTransaction> => {
    const submit = (transaction: TTransaction): Effect.Effect<SubmissionEvent, SubmissionError> => {
      return pipe(
        config.simulator.submitTransaction(transaction),
        // Wait for stream-based block production
        Effect.andThen(Effect.sleep('100 millis')),
        Effect.andThen(config.simulator.getLatestState()),
      ).pipe(
        Effect.map((state) => {
          const lastBlock = lastBlockOf(state);
          const blockNumber = lastBlock?.number ?? 0n;
          const blockHash = lastBlock?.hash ?? '';
          const serializedTransaction = SerializedTransaction.from(transaction);
          const fakeTxHash = Encoding.encodeHex(serializedTransaction).slice(0, 64);
          // Let's mimic node's client behavior here
          switch (waitForStatus) {
            case 'Submitted':
              return SubmissionEvent.Submitted({
                tx: serializedTransaction,
                txHash: fakeTxHash,
              });
            case 'InBlock':
              return SubmissionEvent.InBlock({
                tx: serializedTransaction,
                blockHash,
                blockHeight: blockNumber,
                txHash: fakeTxHash,
              });
            case 'Finalized':
              return SubmissionEvent.Finalized({
                tx: serializedTransaction,
                blockHash,
                blockHeight: blockNumber,
                txHash: fakeTxHash,
              });
          }
        }),
        Effect.mapError((err) => new SubmissionError({ message: 'Transaction submission error', cause: err })),
      );
    };

    return {
      submitTransaction: submit as SubmitTransactionMethodEffect<TTransaction>,
      close: (): Effect.Effect<void> => Effect.void,
    };
  };

/** The ledger-v9 simulator a {@link makeV9SimulatorSubmissionService} submits to and reads blocks from. */
export type V9SimulatorSubmissionConfiguration<TTransaction> = SimulatorSubmissionConfiguration<
  TTransaction,
  V9SimulatorState
>;

/**
 * Submits transactions to the in-memory ledger-v9 simulator, answering as a node would.
 *
 * @remarks
 *   The simulator has no relay to report progress, so every submission answers with the one status this service was built
 *   for, read off the simulator's latest block once the transaction is in.
 * @example
 *   ```typescript
 *   const submission = makeV9SimulatorSubmissionService<ledger.ProofErasedTransaction>('InBlock')({ simulator });
 *   const inBlock = yield* submission.submitTransaction(proofErasedTransaction);
 *   ```;
 *
 * @param waitForStatus The status every submission reports. Defaults to `InBlock`, as a node's does.
 * @returns A function from the simulator to the submission service over it.
 */
export const makeV9SimulatorSubmissionService = <TTransaction extends { serialize: () => Uint8Array }>(
  waitForStatus: 'Submitted' | 'InBlock' | 'Finalized' = 'InBlock',
): ((config: V9SimulatorSubmissionConfiguration<TTransaction>) => SubmissionServiceEffect<TTransaction>) =>
  simulatorSubmissionService(getV9LastBlock)<TTransaction>(waitForStatus);

/** The ledger-v10 simulator a {@link makeV10SimulatorSubmissionService} submits to and reads blocks from. */
export type V10SimulatorSubmissionConfiguration<TTransaction> = SimulatorSubmissionConfiguration<
  TTransaction,
  V10SimulatorState
>;

/**
 * Submits transactions to the in-memory ledger-v10 simulator, answering as a node would.
 *
 * @remarks
 *   The ledger-v10 twin of {@link makeV9SimulatorSubmissionService}: every submission answers with the one status this
 *   service was built for, read off the simulator's latest block once the transaction is in.
 * @example
 *   ```typescript
 *   const submission = makeV10SimulatorSubmissionService<ledger.ProofErasedTransaction>('InBlock')({ simulator });
 *   const inBlock = yield* submission.submitTransaction(proofErasedTransaction);
 *   ```;
 *
 * @param waitForStatus The status every submission reports. Defaults to `InBlock`, as a node's does.
 * @returns A function from the simulator to the submission service over it.
 */
export const makeV10SimulatorSubmissionService = <TTransaction extends { serialize: () => Uint8Array }>(
  waitForStatus: 'Submitted' | 'InBlock' | 'Finalized' = 'InBlock',
): ((config: V10SimulatorSubmissionConfiguration<TTransaction>) => SubmissionServiceEffect<TTransaction>) =>
  simulatorSubmissionService(getV10LastBlock)<TTransaction>(waitForStatus);
