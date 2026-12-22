/**
 * The formats of `mod-shielded`'s files and records that a wallet and the server both read: pure functions of bytes.
 *
 * **An entry of `file/commitments`** is 36 bytes per shielded output, in tree order, so entry i is bytes [36 i, 36 i +
 * 36) and i is the output's tree position. It is the first 36 bytes of the output's 224-byte ciphertext: the sender's
 * point (32 bytes, compressed) and the first 4 bytes of element 0, which encrypts zero, so it equals the first pad
 * `Poseidon(k, 0)`. A wallet computes the pad from the point with its encryption secret and compares 4 bytes: a match is
 * a candidate, its own output or another's sharing the 4 bytes, settled by the output's record. An output with no
 * ciphertext (a contract owns it, or its sender left the ciphertext out) has an entry of 36 zero bytes, which matches no
 * key. `docs/private-sync/shielded/commitments-file.md` is the client document.
 *
 * **A read record** is 98 bytes per shielded output, record p for tree position p, read by PIR from the table of
 * `commitments`: the commitment's first 16 bytes, then elements 1 to 5 of the ciphertext shortened to 82 bytes (element
 * 1's low byte, element 2 whole, element 3's low byte, element 4 whole, element 5's low 16 bytes). Element i is
 * `Poseidon(k, i) + m_i` in the BLS12-381 scalar field, and a wallet computes every pad, so a message of b bytes needs
 * only its element's low b bytes; a message of 31 bytes plus its pad passes the prime about once in 200, so elements 2
 * and 4 are kept whole. An output with no ciphertext has the commitment's 16 bytes and 82 zero bytes. A wallet rebuilds
 * the five elements from its pads (`rebuildElements`), decrypts the coin, recomputes its commitment with its own key and
 * compares the 16 bytes. `docs/private-sync/shielded/read-record.md` is the client document.
 */

/** Bytes of a shielded output's ciphertext: the point, then six elements of 32 bytes. */
export const OUTPUT_CIPHERTEXT_BYTES = 224;

/** Bytes of the point at the start of a ciphertext and of an entry. */
export const COMMITMENT_POINT_BYTES = 32;

/** Bytes of element 0 an entry keeps after the point: the 4 bytes a wallet compares with its pad. */
export const COMMITMENT_TAG_BYTES = 4;

/** Bytes of one entry of `file/commitments`. */
export const COMMITMENT_ENTRY_BYTES = COMMITMENT_POINT_BYTES + COMMITMENT_TAG_BYTES;

/** The parts of an entry a wallet's scan takes. */
export interface CommitmentEntryParts {
  /** The ciphertext's point, its 32-byte compressed encoding. */
  readonly point: Uint8Array;
  /** The first 4 bytes of element 0 (little-endian, as the element is). */
  readonly tag: Uint8Array;
}

/**
 * The entry of an output in `file/commitments`: its ciphertext's first 36 bytes, or 36 zero bytes for an output with no
 * ciphertext (`null`). Throws for a ciphertext of another length than 224 bytes.
 */
export function commitmentEntry(ciphertext: Uint8Array | null): Uint8Array {
  const entry = new Uint8Array(COMMITMENT_ENTRY_BYTES);
  if (ciphertext === null) return entry;
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== OUTPUT_CIPHERTEXT_BYTES) {
    throw new RangeError(`a shielded output's ciphertext is ${OUTPUT_CIPHERTEXT_BYTES} bytes, got ${describe(ciphertext)}`);
  }
  entry.set(ciphertext.subarray(0, COMMITMENT_ENTRY_BYTES));
  return entry;
}

/**
 * The point and 4 bytes of an entry, as copies; `undefined` for an entry of 36 zero bytes (an output with no ciphertext,
 * which a scan skips). Throws for an entry of another length than 36 bytes.
 */
export function commitmentEntryParts(entry: Uint8Array): CommitmentEntryParts | undefined {
  if (!(entry instanceof Uint8Array) || entry.length !== COMMITMENT_ENTRY_BYTES) {
    throw new RangeError(`an entry of file/commitments is ${COMMITMENT_ENTRY_BYTES} bytes, got ${describe(entry)}`);
  }
  if (entry.every((byte) => byte === 0)) return undefined;
  return Object.freeze({ point: entry.slice(0, COMMITMENT_POINT_BYTES), tag: entry.slice(COMMITMENT_POINT_BYTES) });
}

const describe = (value: unknown): string => (value instanceof Uint8Array ? `${value.length}` : typeof value);

/** Bytes of a shielded output's commitment. */
export const OUTPUT_COMMITMENT_BYTES = 32;

/** Bytes of a ciphertext's element: a field element, little-endian. */
export const CIPHERTEXT_ELEMENT_BYTES = 32;

/** The BLS12-381 scalar field's prime, in which the ciphertext's elements and the pads live. */
export const SCALAR_FIELD_PRIME = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

/** Bytes of the commitment a read record keeps: its first 16. */
export const READ_RECORD_COMMITMENT_BYTES = 16;

/** Elements 1 to 5 as a read record keeps them, in order: the element and its low bytes kept. */
export const READ_RECORD_ELEMENTS: readonly (readonly [element: number, kept: number])[] = Object.freeze([
  Object.freeze([1, 1] as const),
  Object.freeze([2, 32] as const),
  Object.freeze([3, 1] as const),
  Object.freeze([4, 32] as const),
  Object.freeze([5, 16] as const),
]);

/** Bytes of the shortened elements 1 to 5. */
export const READ_RECORD_ELEMENT_BYTES = READ_RECORD_ELEMENTS.reduce((n, [, kept]) => n + kept, 0);

/** Bytes of one read record. */
export const READ_RECORD_BYTES = READ_RECORD_COMMITMENT_BYTES + READ_RECORD_ELEMENT_BYTES;

/** The parts of a read record a wallet takes. */
export interface ReadRecordParts {
  /** The output's commitment's first 16 bytes. */
  readonly commitment: Uint8Array;
  /** Elements 1 to 5 shortened, 82 bytes; absent for an output with no ciphertext (82 zero bytes). */
  readonly elements?: Uint8Array;
}

/**
 * The read record of an output: its commitment's first 16 bytes, then elements 1 to 5 of its ciphertext shortened, or
 * 82 zero bytes for an output with no ciphertext (`null`). Throws for a commitment of another length than 32 bytes or a
 * ciphertext of another length than 224.
 */
export function readRecord(commitment: Uint8Array, ciphertext: Uint8Array | null): Uint8Array {
  if (!(commitment instanceof Uint8Array) || commitment.length !== OUTPUT_COMMITMENT_BYTES) {
    throw new RangeError(`a shielded output's commitment is ${OUTPUT_COMMITMENT_BYTES} bytes, got ${describe(commitment)}`);
  }
  const record = new Uint8Array(READ_RECORD_BYTES);
  record.set(commitment.subarray(0, READ_RECORD_COMMITMENT_BYTES));
  if (ciphertext === null) return record;
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== OUTPUT_CIPHERTEXT_BYTES) {
    throw new RangeError(`a shielded output's ciphertext is ${OUTPUT_CIPHERTEXT_BYTES} bytes, got ${describe(ciphertext)}`);
  }
  let at = READ_RECORD_COMMITMENT_BYTES;
  for (const [element, kept] of READ_RECORD_ELEMENTS) {
    const from = COMMITMENT_POINT_BYTES + element * CIPHERTEXT_ELEMENT_BYTES;
    record.set(ciphertext.subarray(from, from + kept), at);
    at += kept;
  }
  return record;
}

/**
 * The commitment's 16 bytes and the shortened elements of a read record, as copies; no elements when they are 82 zero
 * bytes (an output with no ciphertext). Throws for a record of another length than 98 bytes.
 */
export function readRecordParts(record: Uint8Array): ReadRecordParts {
  if (!(record instanceof Uint8Array) || record.length !== READ_RECORD_BYTES) {
    throw new RangeError(`a read record is ${READ_RECORD_BYTES} bytes, got ${describe(record)}`);
  }
  const commitment = record.slice(0, READ_RECORD_COMMITMENT_BYTES);
  const elements = record.slice(READ_RECORD_COMMITMENT_BYTES);
  return Object.freeze(elements.every((byte) => byte === 0) ? { commitment } : { commitment, elements });
}

const littleEndian = (bytes: Uint8Array): bigint => {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
};

const littleEndianBytes = (value: bigint, length: number): Uint8Array => {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++, value >>= 8n) out[i] = Number(value & 0xffn);
  return out;
};

/**
 * Elements 1 to 5 whole, 5 × 32 bytes little-endian, from a read record's shortened elements and the ciphertext's six
 * pads (`pads`: 6 × 32 bytes, pad i = `Poseidon(k, i)` little-endian, as the wallet computes them from the point of its
 * commitments file entry). An element kept whole is copied; one kept to its low b bytes is `pad + m` in the field, where
 * `m = (low − pad) mod 2^(8b)`. Pads that are not the ciphertext's give other elements, not an error: the decryption
 * then fails, or the commitment check does. Throws for inputs of other lengths.
 */
export function rebuildElements(shortened: Uint8Array, pads: Uint8Array): Uint8Array {
  if (!(shortened instanceof Uint8Array) || shortened.length !== READ_RECORD_ELEMENT_BYTES) {
    throw new RangeError(`a read record's elements are ${READ_RECORD_ELEMENT_BYTES} bytes, got ${describe(shortened)}`);
  }
  if (!(pads instanceof Uint8Array) || pads.length !== 6 * CIPHERTEXT_ELEMENT_BYTES) {
    throw new RangeError(`a ciphertext's pads are ${6 * CIPHERTEXT_ELEMENT_BYTES} bytes, got ${describe(pads)}`);
  }
  const out = new Uint8Array(5 * CIPHERTEXT_ELEMENT_BYTES);
  let at = 0;
  for (const [element, kept] of READ_RECORD_ELEMENTS) {
    const low = shortened.subarray(at, at + kept);
    at += kept;
    const to = (element - 1) * CIPHERTEXT_ELEMENT_BYTES;
    if (kept === CIPHERTEXT_ELEMENT_BYTES) {
      out.set(low, to);
      continue;
    }
    const pad = littleEndian(pads.subarray(element * CIPHERTEXT_ELEMENT_BYTES, (element + 1) * CIPHERTEXT_ELEMENT_BYTES));
    const mask = (1n << BigInt(8 * kept)) - 1n;
    const message = (littleEndian(low) - (pad & mask)) & mask;
    out.set(littleEndianBytes((pad + message) % SCALAR_FIELD_PRIME, CIPHERTEXT_ELEMENT_BYTES), to);
  }
  return out;
}
