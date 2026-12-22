/**
 * Unsigned LEB128: seven bits a byte, low bits first, the high bit set on every byte but the last. Values up to
 * 2^64 − 1, read only in their shortest form, so every value has one encoding and two servers write the same bytes.
 */

/** The largest value: 2^64 − 1. */
export const LEB128_MAX = (1n << 64n) - 1n;

/** The most bytes a value up to {@link LEB128_MAX} takes. */
const MAX_BYTES = 10;

/** `value` as unsigned LEB128. */
export function encodeLeb128(value: number | bigint): Uint8Array {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new RangeError(`unsigned LEB128 writes a whole number, not ${value}`);
  let rest = BigInt(value);
  if (rest < 0n || rest > LEB128_MAX) throw new RangeError(`unsigned LEB128 writes a value from 0 to 2^64 − 1, not ${rest}`);
  const bytes: number[] = [];
  do {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest > 0n ? low | 0x80 : low);
  } while (rest > 0n);
  return Uint8Array.from(bytes);
}

/**
 * The value at `at` in `bytes` and where the next one starts. Refuses an encoding that ends with the bytes, one
 * longer than its value's shortest (a last byte of 0 after others), and a value past 2^64 − 1.
 */
export function decodeLeb128(bytes: Uint8Array, at: number): { value: bigint; next: number } {
  let value = 0n;
  for (let index = 0; ; index += 1) {
    if (at + index >= bytes.byteLength) throw new RangeError(`an unsigned LEB128 value at byte ${at} ends with the bytes`);
    if (index === MAX_BYTES) throw new RangeError(`an unsigned LEB128 value at byte ${at} is longer than ${MAX_BYTES} bytes`);
    const byte = bytes[at + index] as number;
    value |= BigInt(byte & 0x7f) << BigInt(7 * index);
    if ((byte & 0x80) === 0) {
      if (byte === 0 && index > 0) throw new RangeError(`an unsigned LEB128 value at byte ${at} is longer than its shortest form`);
      if (value > LEB128_MAX) throw new RangeError(`an unsigned LEB128 value at byte ${at} is past 2^64 − 1`);
      return { value, next: at + index + 1 };
    }
  }
}
