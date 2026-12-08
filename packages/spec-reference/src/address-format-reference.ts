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
import { bech32m } from '@scure/base';
import * as crypto from 'node:crypto';
import { BLSScalar, JubJubScalar } from './field.js';

export const Bech32m: unique symbol = Symbol('Bech32m');

export type FormatContext = {
  networkId: string | null;
};

export class MidnightBech32m {
  public static readonly prefix = 'mn';

  static validateSegment(segmentName: string, segment: string): void {
    const result = /^[A-Za-z1-9-]+$/.test(segment);
    if (!result) {
      throw new Error(
        `Segment ${segmentName}: ${segment} contains disallowed characters. Allowed characters are only numbers, latin letters and a hyphen`,
      );
    }
  }

  static parse(bech32string: string): MidnightBech32m {
    // Midnight addresses exceed BIP-173's 90-character limit by design; each codec checks its own payload length.
    const bech32parsed = bech32m.decodeToBytes(bech32string, false);
    const [prefix, type, network = null] = bech32parsed.prefix.split('_');
    if (prefix != MidnightBech32m.prefix) {
      throw new Error(`Expected prefix ${MidnightBech32m.prefix}`);
    }
    if (type == undefined) {
      throw new Error(`Did not find address type information`);
    }
    MidnightBech32m.validateSegment('type', type);
    if (network != null) {
      MidnightBech32m.validateSegment('network', network);
    }

    return new MidnightBech32m(type, network, Buffer.from(bech32parsed.bytes));
  }

  public readonly type: string;
  public readonly network: string | null;
  public readonly data: Buffer;

  constructor(type: string, network: string | null, data: Buffer) {
    MidnightBech32m.validateSegment('type', type);
    if (network != null) {
      MidnightBech32m.validateSegment('network', network);
    }

    this.type = type;
    this.network = network;
    this.data = data;
  }

  toString(): string {
    const networkSegment = this.network == null ? '' : `_${this.network}`;
    return bech32m.encode(`${MidnightBech32m.prefix}_${this.type}${networkSegment}`, bech32m.toWords(this.data), false);
  }
}

export class Bech32mCodec<T> {
  public readonly type: string;
  public readonly dataToBytes: (data: T) => Buffer;
  public readonly dataFromBytes: (bytes: Buffer) => T;

  constructor(type: string, dataToBytes: (data: T) => Buffer, dataFromBytes: (bytes: Buffer) => T) {
    this.type = type;
    this.dataToBytes = dataToBytes;
    this.dataFromBytes = dataFromBytes;
  }

  encode(context: FormatContext, data: T): MidnightBech32m {
    return new MidnightBech32m(this.type, context.networkId, this.dataToBytes(data));
  }

  decode(context: FormatContext, repr: MidnightBech32m): T {
    if (repr.type != this.type) {
      throw new Error(`Expected type ${this.type}, got ${repr.type}`);
    }
    if (context.networkId != repr.network) {
      throw new Error(`Expected ${context.networkId ?? 'mainnet'} address, got ${repr.network ?? 'mainnet'} one`);
    }
    return this.dataFromBytes(repr.data);
  }
}

// The reference keeps its own copy of the SCALE compact codec rather than importing the SDK's, so the spec's vectors do
// not depend on SDK code.
//
// SCALE compact encoding: the low two bits of the first byte select the mode. Modes 0b00, 0b01 and 0b10 hold the value
// shifted left by two in 1, 2 and 4 little-endian bytes; mode 0b11 holds (number of value bytes - 4) in the upper six
// bits of the first byte, followed by the value's little-endian bytes, so it can carry at most 4 + 63 = 67 bytes.
const compactLimit = 2n ** 536n;

const toLittleEndian = (value: bigint): readonly number[] =>
  value === 0n ? [] : [Number(value & 0xffn), ...toLittleEndian(value >> 8n)];

const fromLittleEndian = (bytes: Uint8Array): bigint =>
  bytes.reduceRight((acc, byte) => (acc << 8n) | BigInt(byte), 0n);

const toFixedLittleEndian = (value: bigint, width: number): readonly number[] =>
  Array.from({ length: width }, (_, i) => Number((value >> BigInt(8 * i)) & 0xffn));

const compactBytes = (value: bigint): readonly number[] => {
  if (value < 2n ** 6n) return toFixedLittleEndian(value << 2n, 1);
  if (value < 2n ** 14n) return toFixedLittleEndian((value << 2n) | 0b01n, 2);
  if (value < 2n ** 30n) return toFixedLittleEndian((value << 2n) | 0b10n, 4);
  const valueBytes = toLittleEndian(value);
  return [((valueBytes.length - 4) << 2) | 0b11, ...valueBytes];
};

// Total encoded length announced by the first byte. No mode is checked for minimality, so a longer-than-necessary
// encoding decodes to its value.
const compactLength = (firstByte: number): number => {
  switch (firstByte & 0b11) {
    case 0b00:
      return 1;
    case 0b01:
      return 2;
    case 0b10:
      return 4;
    default:
      // One prefix byte, plus the value bytes: the upper six bits hold their number minus 4.
      return (firstByte >> 2) + 5;
  }
};

const ScaleBigInt = {
  encode: (data: bigint): Buffer => {
    if (data < 0n || data >= compactLimit) {
      throw new Error(`Value ${data} is outside the SCALE compact range 0 ..= 2^536 - 1`);
    }
    return Buffer.from(compactBytes(data));
  },
  decode: (repr: Uint8Array): bigint => {
    // An empty input has no first byte, so its mode cannot be read.
    if (repr.length === 0) {
      throw new Error('Unexpected EOF');
    }
    const length = compactLength(repr[0]);
    if (repr.length < length) {
      throw new Error('Unexpected EOF');
    }
    if (repr.length > length) {
      throw new Error('Unprocessed data left');
    }
    return (repr[0] & 0b11) === 0b11 ? fromLittleEndian(repr.subarray(1)) : fromLittleEndian(repr) >> 2n;
  },
};

export class UnshieldedAddress {
  static readonly length = 32;

  static readonly codec = new Bech32mCodec<UnshieldedAddress>(
    'addr',
    (addr) => addr.data,
    (repr) => new UnshieldedAddress(repr),
  );

  [Bech32m] = UnshieldedAddress.codec;

  public readonly data: Buffer;

  constructor(data: Buffer) {
    if (data.length != UnshieldedAddress.length) {
      throw new Error('Unshielded address needs to be 32 bytes long');
    }
    this.data = data;
  }

  static fromSchnorrPublicKey(xOnlyPublicKey: Buffer): UnshieldedAddress {
    return new UnshieldedAddress(crypto.hash('sha-256', xOnlyPublicKey, 'buffer'));
  }

  static fromEcdsaPublicKey(compressedPublicKey: Buffer): UnshieldedAddress {
    return new UnshieldedAddress(
      crypto.hash('sha-256', Buffer.concat([Buffer.from('midnight:ecdsa:', 'utf-8'), compressedPublicKey]), 'buffer'),
    );
  }
}

export class ShieldedEncryptionSecretKey {
  static readonly codec = new Bech32mCodec<ShieldedEncryptionSecretKey>(
    'shield-esk',
    (esk) => esk.serialize(),
    (repr) => ShieldedEncryptionSecretKey.deserialize(repr),
  );

  static deserialize(repr: Uint8Array): ShieldedEncryptionSecretKey {
    return new ShieldedEncryptionSecretKey(ScaleBigInt.decode(repr));
  }

  [Bech32m] = ShieldedEncryptionSecretKey.codec;

  private readonly wrapped: bigint;

  // There are some bits in serialization of field elements and elliptic curve points, that are hard to replicate
  // Thus using zswap implementation directly for serialization purposes
  constructor(toWrap: bigint) {
    if (toWrap >= JubJubScalar.modulus) {
      throw new Error('Encryption secret key is too large');
    }
    this.wrapped = toWrap;
  }

  serialize(): Buffer {
    return ScaleBigInt.encode(this.wrapped);
  }
}

export class ShieldedCoinPublicKey {
  static readonly length = 32;

  static readonly codec: Bech32mCodec<ShieldedCoinPublicKey> = new Bech32mCodec(
    'shield-cpk',
    (cpk) => cpk.data,
    (repr) => new ShieldedCoinPublicKey(repr),
  );

  [Bech32m] = ShieldedCoinPublicKey.codec;

  public readonly data: Buffer;

  constructor(data: Buffer) {
    if (data.length != ShieldedCoinPublicKey.length) {
      throw new Error('Coin public key needs to be 32 bytes long');
    }

    this.data = data;
  }
}

export class ShieldedAddress {
  static readonly length = ShieldedCoinPublicKey.length + 32;

  static readonly codec = new Bech32mCodec<ShieldedAddress>(
    'shield-addr',
    (addr) => Buffer.concat([addr.coinPublicKey.data, addr.encryptionPublicKey]),
    (bytes) => {
      if (bytes.length != ShieldedAddress.length) {
        throw new Error('Shielded address needs to be 64 bytes long');
      }
      const coinPublicKey = new ShieldedCoinPublicKey(bytes.subarray(0, ShieldedCoinPublicKey.length));
      const encryptionPublicKey = bytes.subarray(ShieldedCoinPublicKey.length);

      return new ShieldedAddress(coinPublicKey, encryptionPublicKey);
    },
  );

  [Bech32m] = ShieldedAddress.codec;

  public readonly coinPublicKey: ShieldedCoinPublicKey;
  public readonly encryptionPublicKey: Buffer;

  constructor(coinPublicKey: ShieldedCoinPublicKey, encryptionPublicKey: Buffer) {
    this.encryptionPublicKey = encryptionPublicKey;
    this.coinPublicKey = coinPublicKey;
  }
}

export class DustAddress {
  static readonly codec: Bech32mCodec<DustAddress> = new Bech32mCodec(
    'dust',
    (daddr) => daddr.serialize(),
    (repr) => new DustAddress(ScaleBigInt.decode(repr)),
  );

  [Bech32m] = DustAddress.codec;

  public readonly data: bigint;

  constructor(data: bigint) {
    if (data >= BLSScalar.modulus) {
      throw new Error('Dust address is too large');
    }
    this.data = data;
  }

  serialize(): Buffer {
    return ScaleBigInt.encode(this.data);
  }
}
