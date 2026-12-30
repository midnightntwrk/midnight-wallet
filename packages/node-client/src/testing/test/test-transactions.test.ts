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
import { NodeFileSystem } from '@effect/platform-node';
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import { ProverClient } from '@midnightntwrk/wallet-sdk-prover-client/effect';
import { Effect, Exit } from 'effect';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as TestTransactions from '../test-transactions.js';

const notCalled = (name: string) => (): never => {
  throw new Error(`${name} must not be called`);
};

/** A proving provider for a transaction with nothing to prove: ledger-v10 asks it nothing. */
const nothingToProve: ledgerV10.ProvingProvider = {
  check: notCalled('check'),
  prove: notCalled('prove'),
  lookupKey: () => Promise.resolve(undefined),
};

/** A finalized ledger-v10 transaction, hex-encoded: an intent with no offers, so building it needs no proof server. */
const finalizedV10TransactionHex = async (): Promise<string> => {
  const intent = ledgerV10.Intent.new(new Date(Date.now() + 3_600_000));
  const unproven = ledgerV10.Transaction.fromParts('undeployed', undefined, undefined, intent);
  const proven = await unproven.prove(nothingToProve, ledgerV10.CostModel.initialCostModel());
  return Buffer.from(proven.bind().serialize()).toString('hex');
};

describe('TestTransactions', () => {
  it('should read test transactions a ledger-v10 chain produced, because the generator and the node it runs against are on ledger-v10', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'test-txs-'));
    const file = path.join(directory, 'test-txs.json');
    const transaction = await finalizedV10TransactionHex();
    await writeFile(
      file,
      JSON.stringify({ initial_tx: transaction, unbalanced_tx: transaction, batches: [transaction] }),
    );

    const exit = await TestTransactions.load(file).pipe(Effect.provide(NodeFileSystem.layer), Effect.runPromiseExit);
    await rm(directory, { recursive: true, force: true });

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.initial_tx).toBeInstanceOf(ledgerV10.Transaction);
      expect(exit.value.unbalanced_tx).toBeInstanceOf(ledgerV10.Transaction);
    }
  });

  it('should prove the unbalanced transaction through the client’s ledger-v10 provider, because the proof server it runs against proves only ledger-v10', async () => {
    const asked: string[] = [];
    const client: ProverClient.ProverClient.Service = {
      proveTransaction: () => Effect.die(new Error('ledger-v9 proving must not be called')),
      asProvingProvider: notCalled('asProvingProvider'),
      asV9ProvingProvider: notCalled('asV9ProvingProvider'),
      asV8ProvingProvider: notCalled('asV8ProvingProvider'),
      asV10ProvingProvider: () => ({
        check: () => {
          asked.push('check');
          return Promise.resolve([]);
        },
        prove: () => {
          asked.push('prove');
          return Promise.reject(new Error('proof server unavailable'));
        },
        lookupKey: () => Promise.resolve(undefined),
      }),
    };

    const exit = await TestTransactions.genUnbalancedTx().pipe(
      Effect.provideService(ProverClient.ProverClient, client),
      Effect.runPromiseExit,
    );

    expect(asked).toContain('prove');
    expect(Exit.isFailure(exit)).toBe(true);
  });
});
