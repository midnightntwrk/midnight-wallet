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
import { messageOf, redact } from '../../src/umbradb/redact.js';

describe('the redaction rule', () => {
  it.each([
    ['a key in hex', `scalar ${'0a'.repeat(32)} refused`, 'scalar <hex> refused'],
    ['the first bytes of a nullifier', 'prefix 0x00112233445566aa', 'prefix <hex>'],
    ['bytes written out', `[${Array.from({ length: 32 }, (_, at) => at).join(', ')}]`, '[<bytes>]'],
    ['a viewing key', `mn_shield-esk_preprod1${'q'.repeat(60)}.`, 'mn_shield-esk_preprod1<…>.'],
    ['an address', `for mn_addr_preprod1${'z'.repeat(50)}`, 'for mn_addr_preprod1<…>'],
    ['a mnemonic', `seed: ${'abandon '.repeat(23)}diesel`, 'seed: <words>'],
    ['a tree position', 'the path at position 1234 is wrong', 'the path at position <n> is wrong'],
  ])('leaves out %s', (_what, text, safe) => {
    expect(redact(text)).toBe(safe);
  });

  it('keeps routes, heights and statuses', () => {
    const text = 'UmbraDB answered /shielded/3605000/file/commitments with 503 (not-ready)';
    expect(redact(text)).toBe(text);
  });

  it('gives the message of an error, never its cause', () => {
    const error = new Error('the pass failed', { cause: new Error('secret') });
    expect(messageOf(error)).toBe('the pass failed');
    expect(messageOf({ secret: 1 })).toBe('an unknown failure');
  });
});
