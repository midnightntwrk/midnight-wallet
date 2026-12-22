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
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EnvelopeChain,
  EnvelopeError,
  type EnvelopeRefusal,
  openEnvelope,
  sealEnvelope,
  type WalletParts,
  WRITTEN_BY,
} from '../../../src/wiring/save/envelope.js';
import { failureOf } from '../../umbradb/setup.js';
import { startWorld, stopAll } from '../support/world.js';
import { wholeWallet } from '../support/whole.js';

afterEach(stopAll);

const partsOf = async (): Promise<{ readonly parts: WalletParts; readonly chain: EnvelopeChain }> => {
  const { sources, world } = await wholeWallet(await startWorld());
  return {
    chain: world.connection,
    parts: {
      snapshots: {
        shielded: await sources.shielded.snapshot(),
        unshielded: await sources.unshielded.snapshot(),
        dust: await sources.dust.snapshot(),
      },
      lifecycle: await sources.lifecycle(),
      history: await sources.history(),
      shielded: await sources.shielded.save([]),
      dust: await sources.dust.save([]),
    },
  };
};

const reasonOf = async (opening: Promise<unknown>): Promise<EnvelopeRefusal> => {
  const error = await failureOf(opening);
  if (error instanceof EnvelopeError) return error.reason;
  throw error;
};

/** The value with its header changed, and the header's digest made right again. */
const withHeader = (bytes: Uint8Array, change: (header: Record<string, unknown>) => object): Uint8Array => {
  const whole = Buffer.from(bytes);
  const end = 48 + whole.readUInt32LE(12);
  // Type cast required because: the header is the JSON object the envelope wrote.
  const header = JSON.parse(whole.subarray(48, end).toString()) as Record<string, unknown>;
  const head = Buffer.from(JSON.stringify(change(header)));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(head.length);
  const digest = createHash('sha256').update(head).digest();
  return new Uint8Array(Buffer.concat([whole.subarray(0, 12), length, digest, head, whole.subarray(end)]));
};

describe('a saved wallet', () => {
  it('should open to the parts it was made of', async () => {
    const { parts, chain } = await partsOf();
    const opened = await openEnvelope(await sealEnvelope(parts, chain), chain);
    expect(opened).toEqual(parts);
  });

  it('should open from the middle of a larger buffer', async () => {
    const { parts, chain } = await partsOf();
    const bytes = await sealEnvelope(parts, chain);
    const larger = new Uint8Array(bytes.length + 20);
    larger.set(bytes, 7);
    expect(await openEnvelope(larger.subarray(7, 7 + bytes.length), chain)).toEqual(parts);
  });

  it('should name this package and its version', () => {
    const { name, version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      readonly name: string;
      readonly version: string;
    };
    expect(WRITTEN_BY).toBe(`${name}@${version}`);
  });

  it('should be refused as no envelope when it is a snapshot of an SDK wallet, or nothing', async () => {
    const { parts, chain } = await partsOf();
    const { shielded, dust } = parts.snapshots;
    for (const snapshot of [shielded, dust, '']) {
      expect(await reasonOf(openEnvelope(new TextEncoder().encode(snapshot), chain))).toBe('not an envelope');
    }
  });

  it('should be refused when it is of a newer format', async () => {
    const { parts, chain } = await partsOf();
    const bytes = await sealEnvelope(parts, chain);
    bytes[8] = 2;
    expect(await reasonOf(openEnvelope(bytes, chain))).toBe('newer format');
  });

  it('should be refused as damaged wherever it is cut, and when something follows it', async () => {
    const { parts, chain } = await partsOf();
    const bytes = await sealEnvelope(parts, chain);
    const cuts = Array.from({ length: 60 }, (_, index) => 8 + Math.floor(((bytes.length - 8) * index) / 60));
    for (const cut of [...cuts, bytes.length - 1]) {
      expect(await reasonOf(openEnvelope(bytes.slice(0, cut), chain))).toBe('damaged');
    }
    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    expect(await reasonOf(openEnvelope(longer, chain))).toBe('damaged');
  });

  it('should be refused when any of its bytes changed', async () => {
    const { parts, chain } = await partsOf();
    const bytes = await sealEnvelope(parts, chain);
    const places = Array.from({ length: 200 }, (_, index) => Math.floor((bytes.length * index) / 200));
    for (const place of [...places, 8, 9, 12, 15, 16, 47, 48, bytes.length - 1]) {
      const altered = bytes.slice();
      altered[place] = (altered[place] ?? 0) ^ 1;
      expect(['damaged', 'newer format', 'not an envelope']).toContain(await reasonOf(openEnvelope(altered, chain)));
    }
  });

  it('should be refused on another network, chain or Dust era', async () => {
    const { parts, chain } = await partsOf();
    const bytes = await sealEnvelope(parts, chain);
    const { genesis, eraFirstHeight, options } = chain;
    const others: Readonly<Partial<Record<EnvelopeRefusal, EnvelopeChain>>> = {
      'other network': { genesis, eraFirstHeight, options: { networkId: 'preview' } },
      'other genesis': { genesis: 'ab'.repeat(32), eraFirstHeight, options },
      'other era': { genesis, eraFirstHeight: eraFirstHeight + 1, options },
    };
    for (const [reason, other] of Object.entries(others)) {
      expect(await reasonOf(openEnvelope(bytes, other))).toBe(reason);
    }
  });

  it('should not be made of parts of different heights, nor opened with others than it names', async () => {
    const { parts, chain } = await partsOf();
    const { dust, shielded } = parts;
    const olderDust = { ...parts, dust: { ...dust, area: { ...dust.area, height: dust.area.height - 1 } } };
    const newerShielded = {
      ...parts,
      shielded: { ...shielded, area: { ...shielded.area, height: shielded.area.height + 1 } },
    };
    expect(await reasonOf(sealEnvelope(olderDust, chain))).toBe('different heights');
    expect(await reasonOf(sealEnvelope(newerShielded, chain))).toBe('different heights');

    const bytes = await sealEnvelope(parts, chain);
    expect(
      await openEnvelope(
        withHeader(bytes, (header) => header),
        chain,
      ),
    ).toEqual(parts);
    const heights = { shielded: 1, unshielded: 1, dust: 1 };
    expect(
      await reasonOf(
        openEnvelope(
          withHeader(bytes, (header) => ({ ...header, heights })),
          chain,
        ),
      ),
    ).toBe('different heights');
  });
});
