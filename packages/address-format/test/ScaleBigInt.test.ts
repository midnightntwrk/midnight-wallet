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
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BLSScalar, ScaleBigInt } from '../src/index.js';

const bytes = (hex: string) => Buffer.from(hex, 'hex');
const hex = (data: Uint8Array) => Buffer.from(data).toString('hex');

// SCALE compact encoding: the low two bits of the first byte select the mode.
//   0b00 - single byte, values 0 ..= 2^6 - 1
//   0b01 - two bytes, values 2^6 ..= 2^14 - 1
//   0b10 - four bytes, values 2^14 ..= 2^30 - 1
//   0b11 - big integer: the upper six bits hold (number of value bytes - 4), followed by the little-endian bytes
// Every encoding here is the canonical one: the shortest mode that fits the value.
const canonical: ReadonlyArray<readonly [string, bigint, string]> = [
  ['zero', 0n, '00'],
  ['one', 1n, '04'],
  ['the largest single-byte value, 2^6 - 1', 63n, 'fc'],
  ['the smallest two-byte value, 2^6', 64n, '0101'],
  ['the largest two-byte value, 2^14 - 1', 16383n, 'fdff'],
  ['the smallest four-byte value, 2^14', 16384n, '02000100'],
  ['the largest four-byte value, 2^30 - 1', 2n ** 30n - 1n, 'feffffff'],
  ['the smallest big-integer value, 2^30', 2n ** 30n, '0300000040'],
  ['the largest four-byte big integer, 2^32 - 1', 2n ** 32n - 1n, '03ffffffff'],
  ['the smallest five-byte big integer, 2^32', 2n ** 32n, '070000000001'],
  ['2^64, the smallest nine-byte big integer', 2n ** 64n, '17000000000000000001'],
  ['a value above 2^64, 2^64 + 1', 2n ** 64n + 1n, '17010000000000000001'],
  [
    'the largest BLS scalar, a full-width Dust public key',
    BLSScalar.modulus - 1n,
    '7300000000fffffffffe5bfeff02a4bd5305d8a10908d83933487d9d2953a7ed73',
  ],
  ['the largest compact value, 2^536 - 1', 2n ** 536n - 1n, 'ff' + 'ff'.repeat(67)],
];

describe('ScaleBigInt', () => {
  describe('encode', () => {
    it.each(canonical)('should encode %s in its canonical compact form', (_, value, expected) => {
      expect(hex(ScaleBigInt.encode(value))).toBe(expected);
    });

    it('should return a Buffer, so callers can use Buffer methods on the result', () => {
      expect(Buffer.isBuffer(ScaleBigInt.encode(0n))).toBe(true);
    });

    it('should reject a negative value, because compact encoding is unsigned', () => {
      expect(() => ScaleBigInt.encode(-1n)).toThrow('outside the SCALE compact range');
    });

    it('should reject 2^536, because the big-integer mode holds at most 67 bytes', () => {
      expect(() => ScaleBigInt.encode(2n ** 536n)).toThrow('outside the SCALE compact range');
    });
  });

  describe('decode', () => {
    it.each(canonical)('should decode %s from its canonical compact form', (_, expected, encoded) => {
      expect(ScaleBigInt.decode(bytes(encoded))).toBe(expected);
    });

    it('should round-trip every value the compact encoding can hold, so decode inverts encode', () => {
      fc.assert(
        fc.property(fc.bigInt({ min: 0n, max: 2n ** 536n - 1n }), (value) => {
          expect(ScaleBigInt.decode(ScaleBigInt.encode(value))).toBe(value);
        }),
      );
    });

    // A uniform draw over the whole range almost never lands below 2^30, so each mode's range is drawn on its own.
    const valueInEachMode = fc.oneof(
      fc.bigInt({ min: 0n, max: 2n ** 6n - 1n }),
      fc.bigInt({ min: 2n ** 6n, max: 2n ** 14n - 1n }),
      fc.bigInt({ min: 2n ** 14n, max: 2n ** 30n - 1n }),
      fc.bigInt({ min: 2n ** 30n, max: 2n ** 32n }),
    );

    it('should round-trip values drawn from every mode, so each mode decodes what it encodes', () => {
      fc.assert(
        fc.property(valueInEachMode, (value) => {
          expect(ScaleBigInt.decode(ScaleBigInt.encode(value))).toBe(value);
        }),
      );
    });

    it.each([
      ['a single-byte value', '00ff'],
      ['a two-byte value', '010100'],
      ['a four-byte value', '0200010000'],
      ['a big-integer value', '030000004000'],
    ])('should reject %s followed by trailing bytes, so one payload maps to one value', (_, encoded) => {
      expect(() => ScaleBigInt.decode(bytes(encoded))).toThrow('Unprocessed data left');
    });

    it.each([
      ['empty input', ''],
      ['a two-byte mode with one byte', '01'],
      ['a four-byte mode with three bytes', '020000'],
      ['a four-byte big integer with three value bytes', '03000000'],
      ['a five-byte big integer with four value bytes', '0700000000'],
    ])('should reject %s, because the mode promises more bytes than are present', (_, encoded) => {
      expect(() => ScaleBigInt.decode(bytes(encoded))).toThrow('Unexpected EOF');
    });

    // Longer-than-necessary encodings decode to their value: decoding does not check that the length is minimal.
    it.each([
      ['zero in the two-byte mode', '0100', 0n],
      ['zero in the four-byte mode', '02000000', 0n],
      ['zero as a four-byte big integer', '0300000000', 0n],
      ['one as a four-byte big integer', '0301000000', 1n],
      ['zero as a five-byte big integer with a zero top byte', '070000000000', 0n],
      ['2^14 - 1 in the four-byte mode', 'feff0000', 16383n],
      ['zero as a 67-byte big integer', 'ff' + '00'.repeat(67), 0n],
    ])(
      'should decode %s to its value, because decoding does not check that the length is minimal',
      (_, encoded, expected) => {
        expect(ScaleBigInt.decode(bytes(encoded))).toBe(expected);
      },
    );
  });
});
