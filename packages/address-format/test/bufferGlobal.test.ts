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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../spec-reference/test-vectors/addresses.json' with { type: 'json' };

// Browsers have no `Buffer` global, and bundlers such as Vite do not add one.
describe('without a Buffer global', () => {
  const testnetVector = vectors.find((vector) => vector.networkId === 'testnet')!;

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('Buffer', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should parse, decode and encode a shielded address', async () => {
    const { MidnightBech32m, ShieldedAddress } = await import('../src/index.js');
    const { bech32m, hex } = testnetVector.shieldedAddress;

    const address = MidnightBech32m.parse(bech32m).decode(ShieldedAddress, 'testnet');

    expect(address.coinPublicKeyString() + address.encryptionPublicKeyString()).toBe(hex);
    expect(MidnightBech32m.encode('testnet', address).asString()).toBe(bech32m);
  });

  it('should read a coin public key from hex', async () => {
    const { ShieldedCoinPublicKey } = await import('../src/index.js');

    expect(ShieldedCoinPublicKey.fromHexString('ab'.repeat(32)).toHexString()).toBe('ab'.repeat(32));
  });

  it('should encode a SCALE compact value', async () => {
    const { ScaleBigInt } = await import('../src/index.js');

    expect(ScaleBigInt.encode(64n).toString('hex')).toBe('0101');
  });
});
