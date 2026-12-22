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
import type { DustSecretKey } from '@midnightntwrk/ledger-v9';
import { buildDust } from '../private/build.js';
import { createPrivateClient } from '../private/client.js';
import { openTreeHash } from '../private/kernel.js';
import { savedManifest } from '../private/saved.js';
import type { DustPass, DustSync, SavedArea } from '../private/types.js';
import type { TreeHash } from '../vendor/umbradb/private-sync/merkle/index.js';
import { PartPort } from './part-port.js';
import type { BuiltDust, DustPort, DustPortFactory, PortContext, ReservedDust } from './types.js';

/** A transaction's fee is dated at the state's block, and the transaction may take an hour to a block. */
const TRANSACTION_MS = 3_600_000;
/** Time for the pass itself, its retries, and clocks that differ. */
const MARGIN_MS = 900_000;

/** When a state as of a block stops covering a new transaction, or undefined where no state ever covers one. */
const coversUntil = (blockTimeMs: number, graceSeconds: number): number | undefined => {
  const covered = graceSeconds * 1000 - TRANSACTION_MS - MARGIN_MS;
  return covered > 0 ? blockTimeMs + covered : undefined;
};

const savedCoversUntil = (saved: SavedArea | undefined): number | undefined => {
  const manifest = saved && savedManifest(saved);
  return manifest && coversUntil(Date.parse(manifest.blockTime), Number(manifest.parameters?.dustGracePeriodSeconds));
};

class DustPartPort extends PartPort<DustPass, DustSync> implements DustPort {
  readonly #hash: TreeHash;

  constructor(context: PortContext, sync: DustSync, hash: TreeHash, saved: SavedArea | undefined) {
    const { dustAutoRead, platform } = context;
    super(context, sync, {
      area: 'dust',
      autoReadAt: ({ blockTimeMs, parameters }) => {
        const until = coversUntil(blockTimeMs, Number(parameters.dustGracePeriodSeconds));
        // A server far behind the clock gives no state that covers one: it is not asked at every block.
        return dustAutoRead && until !== undefined ? Math.max(until, platform.now() + MARGIN_MS) : undefined;
      },
      savedAutoReadAt: dustAutoRead ? savedCoversUntil(saved) : undefined,
    });
    this.#hash = hash;
  }

  build(pass: DustPass, key: DustSecretKey, reserved: readonly ReservedDust[]): BuiltDust {
    try {
      return buildDust(this.#hash, pass, key, reserved);
    } catch (error) {
      this.noteRefusal(error);
      throw error;
    }
  }
}

/** Opens the Dust part of one wallet. Its messages are heard from here on, before the first pass. */
export const openDustPort: DustPortFactory = async (context, key, saved) => {
  const hash = await openTreeHash(context.platform);
  return new DustPartPort(context, await createPrivateClient().dust(context, key, saved), hash, saved);
};
