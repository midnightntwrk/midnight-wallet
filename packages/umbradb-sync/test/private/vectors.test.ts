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
import { describe, expect, it } from 'vitest';
import { nodePlatform } from '../../src/platform/node.js';
import { fromHex, toHex } from '../../src/private/bytes.js';
import { openKernel } from '../../src/private/kernel.js';
import { setupIdentifier } from '../../src/private/masks.js';
import { openRecord } from '../../src/private/read-record.js';
import { fileTag } from '../../src/private/reads.js';
import { nullifierEntry, nullifierRecord } from '../../src/vendor/umbradb/private-sync/tables/index.js';
import { etagOf } from '../standin/private/layout.js';
import { setupOf } from '../standin/private/private-reads.js';
import etags from '../standin/private/vectors/file-etag/etags.json' with { type: 'json' };
import nullifiers from '../standin/private/vectors/nullifier-file/entries.json' with { type: 'json' };
import decrypted from '../standin/private/vectors/read-record/decrypt.json' with { type: 'json' };
import identifiers from '../standin/private/vectors/setup-identifier/identifiers.json' with { type: 'json' };

/** What UmbraDB's recorded vectors say, of the client and of the stand-in server the other tests run against. */
describe("UmbraDB's vectors", () => {
  it.each(etags.rows)('give the tag of a file: $label', async ({ module, name, genesis, era, bytes, etag }) => {
    // Type cast required because: a JSON file gives a string where the vectors only hold the two module names.
    const manifest = { module: module as 'mod-shielded' | 'mod-dust', genesis, eraFirstHeight: Number(era) };
    expect(await fileTag(manifest, name, fromHex(bytes))).toBe(etag);
    expect(etagOf({ module, name, genesis, era: Number(era) }, fromHex(bytes))).toBe(etag);
  });

  it('give the setup identifier of every table size', async () => {
    for (const { rows, setupId } of identifiers.setups) {
      expect(toHex(await setupIdentifier(Number(rows)))).toBe(setupId);
      expect(toHex(setupOf(Number(rows)))).toBe(setupId);
    }
  });

  it.each(decrypted.wallets)('open the read records of wallet $name, and none of the other', async (wallet) => {
    const kernel = await openKernel(nodePlatform);
    const open = (output: { readonly entry: string; readonly record: string }): ReturnType<typeof openRecord> =>
      openRecord(kernel, fromHex(wallet.secret), wallet.coinPublicKey, fromHex(output.entry), fromHex(output.record));
    for (const { coin, commitment, ...output } of wallet.outputs) {
      expect(open(output)).toEqual({ coin: { ...coin, value: BigInt(coin.value) }, commitment });
    }
    for (const output of wallet.others) expect(open(output)).toBeUndefined();
  });

  it('give the entry and the record of a nullifier', () => {
    for (const { nullifier, height, transactionIndex, entry, record } of nullifiers.spent) {
      expect(toHex(nullifierEntry(fromHex(nullifier)))).toBe(entry);
      expect(toHex(nullifierRecord(fromHex(nullifier), Number(height), Number(transactionIndex)))).toBe(record);
    }
  });
});
