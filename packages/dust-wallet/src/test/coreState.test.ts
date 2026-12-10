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
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import {
  InMemoryTransactionHistoryStorage,
  NetworkId,
  ProtocolVersion,
  type VariantState,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { type Equal, type Expect } from '@midnightntwrk/wallet-sdk-utilities/types';
import { Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { asV8DustParameters, asV9DustParameters, DustWallet } from '../DustWallet.js';
import { DustWalletState } from '../DustWalletAPI.js';
import { CoreWallet as V1CoreWallet, coreStateOf as v1CoreStateOf, V1Tag } from '../v1/index.js';
import { TransactionHistory, CoreWallet as V2CoreWallet, coreStateOf as v2CoreStateOf, V2Tag } from '../v2/index.js';

const networkId = NetworkId.NetworkId.Undeployed;
const v9 = ProtocolVersion.ProtocolVersion(7n);
const rates = ledgerV9.LedgerParameters.initialParameters().dust;
const seed = Buffer.alloc(32, 1);

/** The variants a default dust wallet registers, each standing in as the capabilities that read its own state. */
const variants = DustWallet({
  networkId,
  indexerClientConnection: { indexerHttpUrl: 'http://localhost:8088/api/v4/graphql' },
  txHistoryStorage: new InMemoryTransactionHistoryStorage(TransactionHistory.DustTransactionHistoryEntrySchema),
  costParameters: { feeBlocksMargin: 0 },
  forks: { v9 },
}).allVariantsRecord();

const v1Core = V1CoreWallet.initEmpty(asV8DustParameters(rates), ledgerV8.DustSecretKey.fromSeed(seed), networkId);
const v2Core = V2CoreWallet.initEmpty(asV9DustParameters(rates), ledgerV9.DustSecretKey.fromSeed(seed), networkId);

/** The wallet state a dust wallet emits for each variant, built where the producing variant is known. */
const fromV1 = DustWalletState.fromVariant(variants[V1Tag].variant, {
  version: ProtocolVersion.ProtocolVersion(5n),
  variantTag: V1Tag,
  state: v1Core,
});
const fromV2 = DustWalletState.fromVariant(variants[V2Tag].variant, { version: v9, variantTag: V2Tag, state: v2Core });

describe('the core state a dust wallet state carries', () => {
  it("names no ledger version, being sealed rather than typed as either variant's", () => {
    type _1 = Expect<Equal<DustWalletState['state'], VariantState>>;
  });

  it('is handed to the V2 variant when the V2 variant produced it', () => {
    expect(Option.getOrUndefined(v2CoreStateOf(fromV2))).toBe(v2Core);
  });

  it('is handed to the V1 variant when the V1 variant produced it', () => {
    expect(Option.getOrUndefined(v1CoreStateOf(fromV1))).toBe(v1Core);
  });

  it('is not handed to a variant that did not produce it, whose ledger version could not read it', () => {
    expect(v1CoreStateOf(fromV2)).toStrictEqual(Option.none());
    expect(v2CoreStateOf(fromV1)).toStrictEqual(Option.none());
  });

  it('still reports the progress of whichever variant produced it', () => {
    expect(fromV1.progress).toBe(v1Core.progress);
    expect(fromV2.progress).toBe(v2Core.progress);
  });
});

describe('the history backlog a dust wallet state reports', () => {
  const owed = [
    { hash: 'aa'.repeat(32), protocolVersion: 8, section: { receivedUtxos: [], spentUtxos: [] } },
    { hash: 'bb'.repeat(32), protocolVersion: 9, section: { receivedUtxos: [], spentUtxos: [] } },
  ];

  it('lists the applied changes whose history entries are still owed, from whichever variant produced it', () => {
    const owingV1 = DustWalletState.fromVariant(variants[V1Tag].variant, {
      version: ProtocolVersion.ProtocolVersion(5n),
      variantTag: V1Tag,
      state: { ...v1Core, historyBacklog: owed },
    });
    const owingV2 = DustWalletState.fromVariant(variants[V2Tag].variant, {
      version: v9,
      variantTag: V2Tag,
      state: { ...v2Core, historyBacklog: owed },
    });

    expect(owingV1.historyBacklog).toEqual(owed);
    expect(owingV2.historyBacklog).toEqual(owed);
  });

  it('is empty when nothing is owed, which is how an app knows the history has caught up', () => {
    expect(fromV1.historyBacklog).toEqual([]);
    expect(fromV2.historyBacklog).toEqual([]);
  });
});
