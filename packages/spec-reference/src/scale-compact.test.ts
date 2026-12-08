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
import { DustAddress, ShieldedEncryptionSecretKey } from './address-format-reference.js';
import { BLSScalar } from './field.js';

// The spec encodes a Dust address as its public key in SCALE compact form. The test vectors only reach the big-integer
// mode (keys of 30 to 32 bytes), so these cases pin every compact mode boundary below the BLS scalar modulus through
// the Dust address payload.
const bytes = (hex: string) => Buffer.from(hex, 'hex');
const payloadOf = (value: bigint) => new DustAddress(value).serialize().toString('hex');
const valueOf = (hex: string) => DustAddress.codec.dataFromBytes(bytes(hex)).data;

const canonical: ReadonlyArray<readonly [string, bigint, string]> = [
  ['zero', 0n, '00'],
  ['the largest single-byte value, 2^6 - 1', 63n, 'fc'],
  ['the smallest two-byte value, 2^6', 64n, '0101'],
  ['the largest two-byte value, 2^14 - 1', 16383n, 'fdff'],
  ['the smallest four-byte value, 2^14', 16384n, '02000100'],
  ['the largest four-byte value, 2^30 - 1', 2n ** 30n - 1n, 'feffffff'],
  ['the smallest big-integer value, 2^30', 2n ** 30n, '0300000040'],
  ['the smallest five-byte big integer, 2^32', 2n ** 32n, '070000000001'],
  ['2^64, the smallest nine-byte big integer', 2n ** 64n, '17000000000000000001'],
  ['a value above 2^64, 2^64 + 1', 2n ** 64n + 1n, '17010000000000000001'],
  [
    'the largest BLS scalar',
    BLSScalar.modulus - 1n,
    '7300000000fffffffffe5bfeff02a4bd5305d8a10908d83933487d9d2953a7ed73',
  ],
];

describe('Dust address payload (SCALE compact)', () => {
  it.each(canonical)('should encode %s in its canonical compact form', (_, value, expected) => {
    expect(payloadOf(value)).toBe(expected);
  });

  it.each(canonical)('should decode %s from its canonical compact form', (_, expected, encoded) => {
    expect(valueOf(encoded)).toBe(expected);
  });

  it.each([
    ['a single-byte value followed by a trailing byte', '00ff'],
    ['a big-integer value followed by a trailing byte', '030000004000'],
  ])('should reject %s, so one payload maps to one value', (_, encoded) => {
    expect(() => valueOf(encoded)).toThrow('Unprocessed data left');
  });

  it.each([
    ['empty input', ''],
    ['a two-byte mode with one byte', '01'],
    ['a four-byte mode with three bytes', '020000'],
    ['a four-byte big integer with three value bytes', '03000000'],
    ['a five-byte big integer with four value bytes', '0700000000'],
  ])('should reject %s, because the mode promises more bytes than are present', (_, encoded) => {
    expect(() => valueOf(encoded)).toThrow('Unexpected EOF');
  });

  it('should refuse to serialize a negative Dust public key, because compact encoding is unsigned', () => {
    expect(() => new DustAddress(-1n).serialize()).toThrow('outside the SCALE compact range');
  });

  // Longer-than-necessary encodings decode to their value rather than failing, matching the SDK's decoder.
  it.each([
    ['zero in the two-byte mode', '0100', 0n],
    ['zero in the four-byte mode', '02000000', 0n],
    ['one as a four-byte big integer', '0301000000', 1n],
    ['zero as a five-byte big integer with a zero top byte', '070000000000', 0n],
  ])(
    'should decode %s to its value, because decoding does not check that the length is minimal',
    (_, encoded, expected) => {
      expect(valueOf(encoded)).toBe(expected);
    },
  );
});

describe('Shielded encryption secret key payload (SCALE compact)', () => {
  const secretKeyCases: ReadonlyArray<readonly [string, bigint, string]> = [
    ['zero', 0n, '00'],
    ['the smallest two-byte value, 2^6', 64n, '0101'],
    ['the smallest big-integer value, 2^30', 2n ** 30n, '0300000040'],
  ];

  it.each(secretKeyCases)('should encode %s in its canonical compact form', (_, value, expected) => {
    expect(new ShieldedEncryptionSecretKey(value).serialize().toString('hex')).toBe(expected);
  });

  it.each(secretKeyCases)('should decode %s from its canonical compact form', (_, value, encoded) => {
    expect(ShieldedEncryptionSecretKey.deserialize(bytes(encoded))).toEqual(new ShieldedEncryptionSecretKey(value));
  });
});
