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
 * The services an SDK test drives a ledger-v10 simulator through: submission to it, and the block data validation reads
 * from it.
 */
import * as ledger from '@midnightntwrk/ledger-v10';
import { NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { makeV10SimulatorSubmissionService } from '../../../submission/index.js';
import { makeV10SimulatorBlockDataFetcher } from '../../../validation/index.js';
import { Simulator, genesisStrictness, getLastBlock, immediateBlockProducer } from '../index.js';

vi.setConfig({ testTimeout: 60_000 });

const V10_FORK = ProtocolVersion.ProtocolVersion(3_000_000n);

/** A shielded output nobody pays for: only a block producer with genesis strictness puts it in a block. */
const unbalancedTransaction = () => {
  const keys = ledger.ZswapSecretKeys.fromSeed(Buffer.alloc(32, 1));
  const tokenType = ledger.shieldedToken().raw;
  const coin = ledger.createShieldedCoinInfo(tokenType, 100n);
  const output = ledger.ZswapOutput.new(coin, 0, keys.coinPublicKey, keys.encryptionPublicKey);
  const offer = ledger.ZswapOffer.fromOutput<ledger.PreProof>(output, tokenType, 100n);
  return ledger.Transaction.fromParts(NetworkId.NetworkId.Undeployed, offer).eraseProofs();
};

describe('Submitting to the ledger-v10 simulator', () => {
  it('should report a ledger-v10 transaction in the block the simulator put it in, as a node does', () =>
    Effect.gen(function* () {
      const simulator = yield* Simulator.init({ blockProducer: immediateBlockProducer(undefined, genesisStrictness) });
      const submission = makeV10SimulatorSubmissionService<ledger.ProofErasedTransaction>('InBlock')({
        simulator: {
          submitTransaction: (transaction) => simulator.submitTransaction(transaction),
          getLatestState: () => simulator.getLatestState(),
        },
      });

      const event = yield* submission.submitTransaction(unbalancedTransaction());
      const block = getLastBlock(yield* simulator.getLatestState());

      expect(event).toMatchObject({ _tag: 'InBlock', blockHash: block.hash, blockHeight: block.number });
      expect(block.transactions).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe("Reading block data from the ledger-v10 simulator's latest block", () => {
  it("should hand validation ledger-v10's parameters, stamped with the block's protocol version", () =>
    Effect.gen(function* () {
      const simulator = yield* Simulator.init({ protocolVersion: V10_FORK });

      const blockData = yield* Effect.promise(makeV10SimulatorBlockDataFetcher(simulator));

      expect(blockData.ledgerParameters).toBeInstanceOf(ledger.LedgerParameters);
      expect(blockData.protocolVersion).toBe(Number(V10_FORK));
    }).pipe(Effect.scoped, Effect.runPromise));
});
