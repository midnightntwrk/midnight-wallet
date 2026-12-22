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
import type { ZswapLocalState, ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import { buildShielded } from '../private/build.js';
import { createPrivateClient } from '../private/client.js';
import { openTreeHash } from '../private/kernel.js';
import type { FoundOutput, ShieldedPass, ShieldedSync } from '../private/types.js';
import type { TreeHash } from '../vendor/umbradb/private-sync/merkle/index.js';
import { PartPort } from './part-port.js';
import type { PortContext, ShieldedPort, ShieldedPortFactory } from './types.js';

class ShieldedPartPort extends PartPort<ShieldedPass, ShieldedSync> implements ShieldedPort {
  readonly #hash: TreeHash;

  constructor(context: PortContext, sync: ShieldedSync, hash: TreeHash) {
    super(context, sync, { area: 'shielded', autoReadAt: () => undefined });
    this.#hash = hash;
  }

  build(pass: ShieldedPass, keys: ZswapSecretKeys): ZswapLocalState {
    try {
      return buildShielded(this.#hash, pass, keys);
    } catch (error) {
      this.noteRefusal(error);
      throw error;
    }
  }

  found(outputs: readonly FoundOutput[]): void {
    // While a pass runs it may have them: what it leaves is due after it.
    if (!this.sync.addFound(outputs) || this.isPassing) return;
    this.due.matched('found output', this.next);
    this.changed();
  }

  protected override passEnded(settle: () => void): void {
    super.passEnded(settle);
    this.found([]);
  }
}

/** Opens the shielded part of one wallet. Its messages are heard from here on, before the first pass. */
export const openShieldedPort: ShieldedPortFactory = async (context, keys, saved) => {
  const hash = await openTreeHash(context.platform);
  return new ShieldedPartPort(context, await createPrivateClient().shielded(context, keys, saved), hash);
};
