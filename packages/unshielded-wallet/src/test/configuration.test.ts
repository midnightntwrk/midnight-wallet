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
import { type NetworkId, type ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type ChainVersionProbe } from '@midnightntwrk/wallet-sdk-capabilities/chainVersion';
import { type CanAssign, type Equal, type Expect } from '@midnightntwrk/wallet-sdk-utilities/types';
import { describe, it } from 'vitest';
import { type DefaultUnshieldedConfiguration } from '../UnshieldedWalletAPI.js';
import { type DefaultV1Configuration } from '../v1/index.js';
import {
  type DefaultV2Configuration,
  type Sync as V2Sync,
  type TransactionHistory as V2TransactionHistory,
} from '../v2/index.js';
import { type DefaultV3Configuration } from '../v3/index.js';

describe('DefaultUnshieldedConfiguration', () => {
  it('is a configuration the package declares itself, not the head variant s', () => {
    type _1 = Expect<
      Equal<
        DefaultUnshieldedConfiguration,
        {
          networkId: NetworkId.NetworkId;
          indexerClientConnection: V2Sync.IndexerClientConnection;
          txHistoryStorage: V2TransactionHistory.UnshieldedHistoryStorage;
          forks: ProtocolVersion.ForkSchedule;
          chainVersionProbe?: ChainVersionProbe;
        } & Pick<
          V2Sync.DefaultSyncConfiguration,
          'clock' | 'nodeClientConnection' | 'livenessConfiguration' | 'livenessPollInterval' | 'relayURL'
        >
      >
    >;
  });

  it('builds every variant, being a superset of what each is built from', () => {
    // One direction only, and deliberately so. The wallet's configuration says something no single variant does —
    // where the forks between them lie — so it is strictly larger than any variant's. What must keep holding is that it
    // can still build each: a variant asking for something this type does not carry would be a wallet that cannot be
    // built for one of its own variants.
    type _1 = Expect<CanAssign<DefaultUnshieldedConfiguration, DefaultV2Configuration>>;
    // The variants ask for exactly the same things, which is what lets one configuration serve them all — asserted
    // here so a divergence shows up as a compile error rather than as a wallet that cannot be built for one of them.
    type _2 = Expect<CanAssign<DefaultUnshieldedConfiguration, DefaultV1Configuration>>;
    type _3 = Expect<CanAssign<DefaultUnshieldedConfiguration, DefaultV3Configuration>>;

    // `forks` is the wallet layer's alone: no variant knows there is another one.
    type _4 = Expect<Equal<'forks' extends keyof DefaultV1Configuration ? true : false, false>>;
    type _5 = Expect<Equal<'forks' extends keyof DefaultV2Configuration ? true : false, false>>;
    type _6 = Expect<Equal<'forks' extends keyof DefaultV3Configuration ? true : false, false>>;

    // And so is the question of where to start, for the same reason: a variant that does not know there is another
    // one has no use for the answer.
    type _7 = Expect<Equal<'chainVersionProbe' extends keyof DefaultV1Configuration ? true : false, false>>;
    type _8 = Expect<Equal<'chainVersionProbe' extends keyof DefaultV2Configuration ? true : false, false>>;
    type _9 = Expect<Equal<'chainVersionProbe' extends keyof DefaultV3Configuration ? true : false, false>>;
  });
});
