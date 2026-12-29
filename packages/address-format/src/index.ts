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
import { type DustPublicKey, EncryptionSecretKey, type UserAddress } from '@midnightntwrk/ledger-v9';
import { bech32m } from '@scure/base';

export const mainnet: unique symbol = Symbol('Mainnet');
type NetworkId = string | typeof mainnet;
const NetworkId = {
  toString: (networkId: NetworkId): string => {
    return networkId === mainnet ? 'mainnet' : networkId;
  },
};

export type FormatContext = {
  networkId: NetworkId;
};

export type Field = {
  bytes: number;
  modulus: bigint;
};

export const BLSScalar: Field = {
  bytes: 32,
  modulus: BigInt('0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001'),
};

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

/**
 * SCALE compact encoding of a non-negative `bigint`, as used for the Dust address payload and the indexer's Merkle-tree
 * root encoding.
 */
export const ScaleBigInt = {
  /**
   * Encodes a value in its canonical (shortest) SCALE compact form.
   *
   * @example
   *   const payload = ScaleBigInt.encode(64n); // <Buffer 01 01>
   *
   * @param data - The value to encode, in the range 0 ..= 2^536 - 1.
   * @returns The compact encoding.
   * @throws Error when `data` is negative or 2^536 or above, which compact encoding cannot hold.
   */
  encode: (data: bigint): Buffer => {
    if (data < 0n || data >= compactLimit) {
      throw new Error(`Value ${data} is outside the SCALE compact range 0 ..= 2^536 - 1`);
    }
    return Buffer.from(compactBytes(data));
  },
  /**
   * Decodes a SCALE compact value that must span the whole input. Longer-than-necessary encodings are accepted and
   * decode to their value.
   *
   * @example
   *   const value = ScaleBigInt.decode(Buffer.from('0101', 'hex')); // 64n
   *
   * @param repr - The encoded bytes.
   * @returns The decoded value.
   * @throws Error `Unexpected EOF` when the input is empty or shorter than its mode announces.
   * @throws Error `Unprocessed data left` when bytes remain after the value.
   */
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

export const Bech32mSymbol: unique symbol = Symbol('MidnightBech32m');
export type HasCodec<T> = { [Bech32mSymbol]: Bech32mCodec<T> };
export type CodecTarget<T> = T extends HasCodec<infer U> ? U : never;

export class MidnightBech32m {
  public static readonly prefix = 'mn';

  static encode<T extends HasCodec<T>>(networkId: NetworkId, item: T): MidnightBech32m {
    return item[Bech32mSymbol].encode(networkId, item);
  }

  static validateSegment(segmentName: string, segment: string): void {
    const result = /^[A-Za-z1-9-]+$/.test(segment);
    if (!result) {
      throw new Error(
        `Segment ${segmentName}: ${segment} contains disallowed characters. Allowed characters are only numbers, latin letters and a hyphen`,
      );
    }
  }

  /**
   * Parses any `mn_`-prefixed Bech32m string, whatever its length, into its credential type, network and payload.
   *
   * Midnight addresses exceed BIP-173's 90-character limit by design (a shielded address is 124 characters on mainnet,
   * and the network identifier is unbounded), so no overall length is enforced here: each credential type's codec
   * checks its own payload size when the result is decoded.
   *
   * @example
   *   const parsed = MidnightBech32m.parse(encoded);
   *   // Equivalent to ShieldedAddress.codec.decode('testnet', parsed)
   *   const address = parsed.decode(ShieldedAddress, 'testnet');
   *
   * @param bech32string - The Bech32m string to parse, such as `mn_shield-addr_testnet1…`.
   * @returns The credential type, network (`mainnet` when the string has no network segment) and raw payload.
   * @throws Error if the checksum or characters are invalid, the prefix is not `mn`, or the type or network segment
   *   contains a disallowed character.
   */
  static parse(bech32string: string): MidnightBech32m {
    const bech32parsed = bech32m.decodeToBytes(bech32string, false);
    const [prefix, type, network = mainnet] = bech32parsed.prefix.split('_');
    if (prefix != MidnightBech32m.prefix) {
      throw new Error(`Expected prefix ${MidnightBech32m.prefix}`);
    }
    MidnightBech32m.validateSegment('type', type);
    if (network != mainnet) {
      MidnightBech32m.validateSegment('network', network);
    }

    return new MidnightBech32m(type, network, Buffer.from(bech32parsed.bytes));
  }

  public readonly type: string;
  public readonly network: NetworkId;
  public readonly data: Buffer;

  constructor(type: string, network: NetworkId, data: Buffer) {
    this.data = data;
    this.network = network;
    this.type = type;
    MidnightBech32m.validateSegment('type', type);
    if (network != mainnet) {
      MidnightBech32m.validateSegment('network', network);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  decode<TClass extends HasCodec<any>>(tclass: TClass, networkId: NetworkId): CodecTarget<TClass> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return tclass[Bech32mSymbol].decode(networkId, this);
  }

  asString(): string {
    const networkSegment = this.network == mainnet ? '' : `_${this.network}`;
    return bech32m.encode(`${MidnightBech32m.prefix}_${this.type}${networkSegment}`, bech32m.toWords(this.data), false);
  }

  toString(): string {
    return this.asString();
  }
}

export class Bech32mCodec<T> {
  public readonly type: string;
  public readonly dataToBytes: (data: T) => Buffer;
  public readonly dataFromBytes: (bytes: Buffer) => T;

  constructor(type: string, dataToBytes: (data: T) => Buffer, dataFromBytes: (bytes: Buffer) => T) {
    this.dataFromBytes = dataFromBytes;
    this.dataToBytes = dataToBytes;
    this.type = type;
  }

  encode(networkId: NetworkId, data: T): MidnightBech32m {
    const context = Bech32mCodec.createContext(networkId);
    return new MidnightBech32m(this.type, context.networkId, this.dataToBytes(data));
  }

  decode(networkId: NetworkId, repr: MidnightBech32m): T {
    const context = Bech32mCodec.createContext(networkId);
    if (repr.type != this.type) {
      throw new Error(`Expected type ${this.type}, got ${repr.type}`);
    }
    if (context.networkId != repr.network) {
      throw new Error(
        `Expected ${NetworkId.toString(context.networkId)} address, got ${NetworkId.toString(repr.network)} one`,
      );
    }
    return this.dataFromBytes(repr.data);
  }

  static createContext(networkId: NetworkId): FormatContext {
    if (networkId === 'mainnet') {
      return { networkId: mainnet };
    } else {
      return { networkId };
    }
  }
}

export class ShieldedAddress {
  static readonly codec = new Bech32mCodec<ShieldedAddress>(
    'shield-addr',
    (addr) => Buffer.concat([addr.coinPublicKey.data, addr.encryptionPublicKey.data]),
    (bytes) => {
      if (bytes.length != ShieldedCoinPublicKey.keyLength + ShieldedEncryptionPublicKey.keyLength) {
        throw new Error('Shielded address needs to be 64 bytes long');
      }
      // On Hermes, `subarray` gives back a plain Uint8Array, which would print each key as decimal numbers, not hex.
      const coinPublicKey = new ShieldedCoinPublicKey(Buffer.from(bytes.subarray(0, ShieldedCoinPublicKey.keyLength)));
      const encryptionPublicKey = new ShieldedEncryptionPublicKey(
        Buffer.from(bytes.subarray(ShieldedCoinPublicKey.keyLength)),
      );
      return new ShieldedAddress(coinPublicKey, encryptionPublicKey);
    },
  );

  static readonly [Bech32mSymbol]: Bech32mCodec<ShieldedAddress> = ShieldedAddress.codec;
  readonly [Bech32mSymbol]: Bech32mCodec<ShieldedAddress> = ShieldedAddress.codec;

  public readonly coinPublicKey: ShieldedCoinPublicKey;
  public readonly encryptionPublicKey: ShieldedEncryptionPublicKey;

  constructor(coinPublicKey: ShieldedCoinPublicKey, encryptionPublicKey: ShieldedEncryptionPublicKey) {
    this.encryptionPublicKey = encryptionPublicKey;
    this.coinPublicKey = coinPublicKey;
  }

  coinPublicKeyString(): string {
    return this.coinPublicKey.data.toString('hex');
  }

  encryptionPublicKeyString(): string {
    return this.encryptionPublicKey.data.toString('hex');
  }

  equals(other: ShieldedAddress): boolean {
    return this.coinPublicKey.equals(other.coinPublicKey) && this.encryptionPublicKey.equals(other.encryptionPublicKey);
  }
}

export class ShieldedEncryptionSecretKey {
  static readonly codec = new Bech32mCodec<ShieldedEncryptionSecretKey>(
    'shield-esk',
    (esk) => Buffer.from(esk.zswap.yesIKnowTheSecurityImplicationsOfThis_serialize()),
    (repr) => new ShieldedEncryptionSecretKey(EncryptionSecretKey.deserialize(repr)),
  );

  // There are some bits in serialization of field elements and elliptic curve points, that are hard to replicate
  // Thus using zswap implementation directly for serialization purposes
  public readonly zswap: EncryptionSecretKey;

  constructor(zswap: EncryptionSecretKey) {
    this.zswap = zswap;
  }
}

export class ShieldedCoinPublicKey {
  static readonly keyLength = 32;

  static readonly codec: Bech32mCodec<ShieldedCoinPublicKey> = new Bech32mCodec(
    'shield-cpk',
    (cpk) => cpk.data,
    (repr) => new ShieldedCoinPublicKey(repr),
  );

  static fromHexString(hexString: string): ShieldedCoinPublicKey {
    return new ShieldedCoinPublicKey(Buffer.from(hexString, 'hex'));
  }

  public readonly data: Buffer;

  constructor(data: Buffer) {
    this.data = data;
    if (data.length != ShieldedCoinPublicKey.keyLength) {
      throw new Error('Coin public key needs to be 32 bytes long');
    }
  }
  toHexString(): string {
    return this.data.toString('hex');
  }

  equals(other: string): boolean;
  equals(other: ShieldedCoinPublicKey): boolean;
  equals(other: string | ShieldedCoinPublicKey): boolean {
    const otherKey = typeof other === 'string' ? ShieldedCoinPublicKey.fromHexString(other) : other;
    return otherKey.data.equals(this.data);
  }
}

export class ShieldedEncryptionPublicKey {
  static readonly keyLength = 32;

  static readonly codec: Bech32mCodec<ShieldedEncryptionPublicKey> = new Bech32mCodec(
    'shield-epk',
    (cpk) => cpk.data,
    (repr) => new ShieldedEncryptionPublicKey(repr),
  );

  static fromHexString(hexString: string): ShieldedEncryptionPublicKey {
    return new ShieldedEncryptionPublicKey(Buffer.from(hexString, 'hex'));
  }

  public readonly data: Buffer;

  constructor(data: Buffer) {
    this.data = data;
    if (data.length != ShieldedEncryptionPublicKey.keyLength) {
      throw new Error('Encryption public key needs to be 32 bytes long');
    }
  }

  toHexString(): string {
    return this.data.toString('hex');
  }

  equals(other: string): boolean;
  equals(other: ShieldedEncryptionPublicKey): boolean;
  equals(other: string | ShieldedEncryptionPublicKey): boolean {
    const otherKey = typeof other === 'string' ? ShieldedEncryptionPublicKey.fromHexString(other) : other;
    return otherKey.data.equals(this.data);
  }
}

export class UnshieldedAddress {
  readonly data: Buffer;
  static readonly keyLength = 32;
  static readonly codec: Bech32mCodec<UnshieldedAddress> = new Bech32mCodec(
    'addr',
    (addr) => addr.data,
    (repr) => new UnshieldedAddress(repr),
  );

  static readonly [Bech32mSymbol]: Bech32mCodec<UnshieldedAddress> = UnshieldedAddress.codec;
  readonly [Bech32mSymbol]: Bech32mCodec<UnshieldedAddress> = UnshieldedAddress.codec;

  constructor(data: Buffer) {
    if (data.length != UnshieldedAddress.keyLength) {
      throw new Error('Unshielded address needs to be 32 bytes long');
    }

    this.data = data;
  }

  get hexString(): UserAddress {
    return this.data.toString('hex');
  }

  equals(other: string): boolean;
  equals(other: UnshieldedAddress): boolean;
  equals(other: string | UnshieldedAddress): boolean {
    const otherAddress = typeof other === 'string' ? new UnshieldedAddress(Buffer.from(other, 'hex')) : other;
    return otherAddress.data.equals(this.data);
  }
}

export class DustAddress {
  readonly data: bigint;

  static readonly codec: Bech32mCodec<DustAddress> = new Bech32mCodec(
    'dust',
    (daddr) => daddr.serialize(),
    (repr) => new DustAddress(ScaleBigInt.decode(repr)),
  );

  static readonly [Bech32mSymbol]: Bech32mCodec<DustAddress> = DustAddress.codec;
  readonly [Bech32mSymbol]: Bech32mCodec<DustAddress> = DustAddress.codec;

  static readonly encodePublicKey = (networkId: string, publicKey: DustPublicKey): string => {
    return DustAddress.codec.encode(networkId, new DustAddress(publicKey)).asString();
  };

  constructor(data: bigint) {
    if (data >= BLSScalar.modulus) {
      throw new Error('Dust address is too large');
    }
    this.data = data;
  }

  serialize(): Buffer {
    return ScaleBigInt.encode(this.data);
  }

  get hexString(): string {
    return this.serialize().toString('hex');
  }

  equals(other: bigint): boolean;
  equals(other: DustAddress): boolean;
  equals(other: bigint | DustAddress): boolean {
    const otherAddress = typeof other === 'bigint' ? other : other.data;
    return otherAddress === this.data;
  }
}
