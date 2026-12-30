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
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { BlockHash } from '@midnightntwrk/wallet-sdk-indexer-client';
import { HttpQueryClient } from '@midnightntwrk/wallet-sdk-indexer-client/effect';
import { Effect, Either, Option, pipe } from 'effect';
import { LedgerParametersCodec } from '../codecs/index.js';
import { ledgerEpochsOf } from '../ledgerEpochs.js';
import { V10, V9 } from '../simulation/index.js';
import type { AnyLedgerParameters, BlockData } from './validationService.js';

export type BlockDataFetcher = () => Promise<BlockData<AnyLedgerParameters>>;

/**
 * The ledger parameters codecs validation reads blocks with, split where the chain hands over between ledger versions.
 *
 * @remarks
 *   A block's parameters are bytes of whichever ledger version produced the block, and the version the indexer reports
 *   the block under is what says which. Each epoch of the fork schedule reads them with its own ledger version's
 *   deserializer, so that the object handed to a validator is always one its own `LedgerState` accepts; an epoch the
 *   schedule leaves empty gets no codec.
 *
 *   Nothing in the resulting type distinguishes them: the ledger versions' `LedgerParameters` are structurally identical,
 *   and ledger-v9 and ledger-v10 even encode them identically, so {@link AnyLedgerParameters} is a statement of intent
 *   rather than something the compiler enforces. The distinction is nominal at run time — the classes differ, and each
 *   ledger's WASM boundary rejects the others' — which is why the routing has to be right rather than merely
 *   well-typed.
 * @example
 *   ```typescript
 *   const codecs = defaultLedgerParametersCodecs(configuration.forks);
 *   const blockData = blockDataFrom(codecs, block); // parameters of the ledger version the block was reported under
 *   ```;
 *
 * @param forks Where each ledger version begins on the chain.
 * @returns The registry blocks are read with.
 */
export const defaultLedgerParametersCodecs = (
  forks: ProtocolVersion.ForkSchedule,
): LedgerParametersCodec.LedgerParametersCodecs<AnyLedgerParameters> => {
  const epochs = ledgerEpochsOf(forks);
  const v8Codec = LedgerParametersCodec.fromDeserializer<AnyLedgerParameters>((bytes: Uint8Array) =>
    ledgerV8.LedgerParameters.deserialize(bytes),
  );
  const v9Codec = LedgerParametersCodec.fromDeserializer<AnyLedgerParameters>((bytes: Uint8Array) =>
    ledgerV9.LedgerParameters.deserialize(bytes),
  );
  const v10Codec = LedgerParametersCodec.fromDeserializer<AnyLedgerParameters>((bytes: Uint8Array) =>
    ledgerV10.LedgerParameters.deserialize(bytes),
  );
  return Either.getOrThrow(
    ProtocolVersion.makeRegistry([
      ...Option.toArray(Option.map(epochs.v8, (range) => ({ range, value: v8Codec }))),
      ...Option.toArray(Option.map(epochs.v9, (range) => ({ range, value: v9Codec }))),
      { range: epochs.v10, value: v10Codec },
    ]),
  );
};

export type DefaultBlockDataFetcherConfiguration = {
  indexerClientConnection: {
    indexerHttpUrl: string;
  };
  /** Where each ledger version begins on this chain — see {@link ProtocolVersion.ForkSchedule}. */
  forks: ProtocolVersion.ForkSchedule;
  /** The ledger parameters codecs blocks are read with; defaults to {@link defaultLedgerParametersCodecs}. */
  ledgerParametersCodecs?: LedgerParametersCodec.LedgerParametersCodecs<AnyLedgerParameters>;
};

/** The block as the indexer serves it: parameters still hex, and the version that says how to read them. */
export type WireBlock = Readonly<{
  hash: string;
  height: number;
  protocolVersion: number;
  ledgerParameters: string;
  timestamp: number;
}>;

/**
 * Reads an indexer block into {@link BlockData}, decoding its ledger parameters with whichever registered codec claims
 * the protocol version the block was reported under.
 *
 * @param codecs The ledger parameters codecs the caller is willing to read with.
 * @param block The block as the indexer served it.
 * @returns The block data, or the typed reason its parameters could not be read.
 */
export const blockDataFrom = (
  codecs: LedgerParametersCodec.LedgerParametersCodecs<AnyLedgerParameters>,
  block: WireBlock,
): Either.Either<BlockData<AnyLedgerParameters>, LedgerParametersCodec.LedgerParametersCodecError> =>
  pipe(
    LedgerParametersCodec.decode(
      codecs,
      ProtocolVersion.ProtocolVersion(BigInt(block.protocolVersion)),
      block.ledgerParameters,
    ),
    Either.map((ledgerParameters) => ({
      hash: block.hash,
      height: block.height,
      protocolVersion: block.protocolVersion,
      ledgerParameters,
      timestamp: new Date(block.timestamp),
    })),
  );

/**
 * Reads block data whose parameters arrived untyped back as one ledger version's.
 *
 * @remarks
 *   A wallet that priced a fee hands back the block it priced against with its parameters as `unknown`, because they are
 *   the pricing variant's own object and its API names no ledger version. Validation needs them typed, so this asks the
 *   object itself which ledger version made it; parameters of none of them are refused rather than passed on, and the
 *   caller validates against a block it fetches.
 * @example
 *   ```typescript
 *   const { blockData } = await dustWallet.balanceTransactions([transaction], ttl);
 *   // Some with the parameters typed as one ledger version's; none when they are no ledger version's.
 *   const priced = withLedgerParameters(blockData);
 *   ```;
 *
 * @param blockData The block data, with parameters of unknown type.
 * @returns The same block data with its parameters typed, or nothing when they are no ledger version's.
 */
export const withLedgerParameters = (blockData: BlockData<unknown>): Option.Option<BlockData<AnyLedgerParameters>> => {
  const { ledgerParameters } = blockData;
  return ledgerParameters instanceof ledgerV10.LedgerParameters ||
    ledgerParameters instanceof ledgerV9.LedgerParameters ||
    ledgerParameters instanceof ledgerV8.LedgerParameters
    ? Option.some({ ...blockData, ledgerParameters })
    : Option.none();
};

/**
 * Builds a `BlockDataFetcher` that queries the indexer over HTTP for the latest block.
 *
 * Each call opens a short-lived query client, runs the `BlockHash` query, and closes the client.
 */
export const makeDefaultBlockDataFetcher = (config: DefaultBlockDataFetcherConfiguration): BlockDataFetcher => {
  const url = config.indexerClientConnection.indexerHttpUrl;
  const codecs = config.ledgerParametersCodecs ?? defaultLedgerParametersCodecs(config.forks);
  return () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const query = yield* BlockHash;
        const result = yield* query({ offset: null });
        const block = result.block;
        if (!block) throw new Error('Unable to fetch latest block from indexer.');
        return yield* blockDataFrom(codecs, block);
      }).pipe(Effect.provide(HttpQueryClient.layer({ url })), Effect.scoped),
    );
};

/** The block data a simulator's latest state holds, whichever ledger version the simulator runs. */
const latestSimulatorBlockData = (
  lastBlock: Readonly<{ hash: string; number: bigint; protocolVersion: bigint }> | undefined,
  ledgerParameters: AnyLedgerParameters,
  currentTime: Date,
): BlockData<AnyLedgerParameters> => {
  if (!lastBlock) throw new Error('Simulator has not produced any block yet.');
  return {
    hash: lastBlock.hash,
    height: Number(lastBlock.number),
    protocolVersion: Number(lastBlock.protocolVersion),
    ledgerParameters,
    timestamp: currentTime,
  };
};

/**
 * Builds a `BlockDataFetcher` backed by a {@link V9.Simulator}. Returns the simulator's latest block, using its
 * `currentTime` for the timestamp (so fast-forwarded simulator clocks are respected).
 */
export const makeV9SimulatorBlockDataFetcher =
  (simulator: V9.Simulator): BlockDataFetcher =>
  () =>
    Effect.runPromise(
      Effect.map(simulator.getLatestState(), (state) =>
        latestSimulatorBlockData(V9.getLastBlock(state), state.ledger.parameters, state.currentTime),
      ),
    );

/**
 * Builds a `BlockDataFetcher` backed by a {@link V10.Simulator}: the ledger-v10 twin of
 * {@link makeV9SimulatorBlockDataFetcher}, handing validation ledger-v10's parameters.
 *
 * @example
 *   ```typescript
 *   const fetchBlockData = makeV10SimulatorBlockDataFetcher(simulator);
 *   const { ledgerParameters, protocolVersion } = await fetchBlockData();
 *   ```;
 *
 * @param simulator The ledger-v10 simulator whose latest block is read.
 * @returns A fetcher of the simulator's latest block, timestamped with its `currentTime`.
 */
export const makeV10SimulatorBlockDataFetcher =
  (simulator: V10.Simulator): BlockDataFetcher =>
  () =>
    Effect.runPromise(
      Effect.map(simulator.getLatestState(), (state) =>
        latestSimulatorBlockData(V10.getLastBlock(state), state.ledger.parameters, state.currentTime),
      ),
    );
