/**
 * The Dust spend file's format, which a wallet and the server both read: pure functions of bytes.
 *
 * **An entry** is one Dust spend of the ledger era, in chain order: the first 4 bytes of the spent coin's nullifier
 * (its 32-byte little-endian encoding), and the three values a wallet derives the next coin from: the time the spend
 * declared (seconds since 1970-01-01), the fee it paid (specks, below 2^128) and the position of the new coin's
 * commitment in the Dust commitment tree. Positions rise from entry to entry.
 *
 * **A chunk** holds up to 4,096 entries (`SPEND_CHUNK_ENTRIES`): chunk k of `file/spends` holds entries 4,096 k to
 * 4,096 (k + 1) − 1. Integers are unsigned LEB128 in their shortest form unless said otherwise:
 *
 * | Part | Holds |
 * |---|---|
 * | Magic | `PSSDUST1`, 8 bytes |
 * | Header | the first entry's number in the file, the entry count, the prefix width (one byte, 4), the first entry's block height, declared time and position |
 * | Prefixes | count × 4 bytes, so a wallet searches them without decoding the rest |
 * | Fee list | its length, then the fees that occur more than once in the chunk, most frequent first, ties by the smaller fee |
 * | Times | its byte length, then per entry the difference from the entry before, zigzag (0 for the first) |
 * | Fees | its byte length, then per entry its place in the fee list plus one, or 0 followed by the fee in full |
 * | Positions | its byte length, then per entry the difference from the entry before minus one (0 for the first) |
 *
 * A chunk is a function of its entries, its first entry's number and its first entry's height alone, so a full chunk
 * never changes once the file has grown past it. The decoder refuses bytes that are not exactly one chunk; the decoder
 * of chunks one after another ({@link decodeSpendChunks}) refuses a chunk of fewer than 4,096 entries followed by
 * another, and, for a range of the file read from chunk k, a first chunk that does not begin at entry 4,096 k.
 *
 * **A prefix match is a candidate.** Nothing in an entry proves it is a coin's spend: another nullifier can share the
 * 4 bytes. A wallet collects every entry that matches its coin's prefix ({@link findSpendPrefix}), derives the next
 * coin from each, and keeps the one whose chain the Dust commitment check confirms.
 *
 * **The index** `file/spends-chunks` is 8 bytes a chunk, the byte where it starts in `file/spends`, little-endian.
 * {@link spendIndexStarts} reads it whole, or from entry k as a returning wallet reads it.
 *
 * `docs/private-sync/dust/spend-file.md` is the client document. The bytes are the proof of concept's
 * (`shared/dust-file.ts`) for the prefix width 4.
 */

import { SPEND_INDEX_ENTRY_BYTES } from "./derive.js";
import { SPEND_CHUNK_ENTRIES } from "./manifest.js";

/** The first 8 bytes of every chunk. */
export const SPEND_MAGIC = "PSSDUST1";

/** Bytes of a nullifier an entry keeps: its first 4, little-endian. */
export const SPEND_PREFIX_BYTES = 4;

/** Bytes of a Dust nullifier: the field element, little-endian. */
export const DUST_NULLIFIER_BYTES = 32;

/** The largest fee an entry holds: 2^128 − 1 specks. */
export const SPEND_MAX_FEE = (1n << 128n) - 1n;

const MAGIC = Uint8Array.from(SPEND_MAGIC, (c) => c.charCodeAt(0));
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** One entry of the spend file. */
export interface SpendFileEntry {
  /** The first 4 bytes of the spent coin's nullifier, its 32-byte little-endian encoding. */
  readonly prefix: Uint8Array;
  /** The time the spend declared, whole seconds since 1970-01-01T00:00:00Z. */
  readonly declaredTime: number;
  /** The fee it paid, in specks. */
  readonly fee: bigint;
  /** The new coin's position in the Dust commitment tree. */
  readonly position: number;
}

/** A decoded chunk, one column per value. */
export interface SpendChunk {
  /** The number of its first entry in the file (0 for the file's first). */
  readonly first: number;
  readonly count: number;
  /** The block height of its first entry. */
  readonly firstHeight: number;
  /** `count` × 4 bytes. */
  readonly prefixes: Uint8Array;
  readonly declaredTimes: readonly number[];
  readonly fees: readonly bigint[];
  readonly positions: readonly number[];
}

/** How many bytes each part of an encoded chunk takes (a column with its length in front). */
export interface SpendChunkLayout {
  readonly magicAndHeader: number;
  readonly prefixes: number;
  readonly feeList: number;
  readonly times: number;
  readonly fees: number;
  readonly positions: number;
  readonly total: number;
  /** Fees the fee list holds. */
  readonly listedFees: number;
  /** Entries whose fee is given by its place in the list. */
  readonly feesByPlace: number;
}

/** The first 4 bytes of a Dust nullifier given as its 32-byte little-endian encoding. */
export function spendPrefixOf(nullifier: Uint8Array): Uint8Array {
  if (!(nullifier instanceof Uint8Array) || nullifier.length !== DUST_NULLIFIER_BYTES) {
    throw new RangeError(`a Dust nullifier is ${DUST_NULLIFIER_BYTES} bytes, got ${describe(nullifier)}`);
  }
  return Uint8Array.from(nullifier.subarray(0, SPEND_PREFIX_BYTES));
}

/** The first 4 bytes of a Dust nullifier given as its field element (the ledger package's `dustNullifier`). */
export function spendPrefixOfElement(nullifier: bigint): Uint8Array {
  if (typeof nullifier !== "bigint" || nullifier < 0n) throw new RangeError(`a Dust nullifier is a field element, got ${String(nullifier)}`);
  const prefix = new Uint8Array(SPEND_PREFIX_BYTES);
  let rest = nullifier;
  for (let i = 0; i < SPEND_PREFIX_BYTES; i++, rest >>= 8n) prefix[i] = Number(rest & 0xffn);
  return prefix;
}

/**
 * The entry of a spend from its stored values: the nullifier (32 bytes, little-endian), the declared time (whole
 * seconds), the fee (specks) and the new coin's position. Throws for a value outside its range.
 */
export function spendEntryOf(nullifier: Uint8Array, declaredTime: number | bigint, fee: bigint, position: number | bigint): SpendFileEntry {
  const entry: SpendFileEntry = {
    prefix: spendPrefixOf(nullifier),
    declaredTime: whole(declaredTime, "a declared time"),
    fee: checkFee(fee),
    position: whole(position, "a position"),
  };
  return Object.freeze(entry);
}

/**
 * Encodes the chunk of `entries`, the first of which is entry `first` of the file, in the block at `firstHeight`.
 * Throws for no entry, a prefix of another width, a position that does not rise, and a time or fee outside its range.
 */
export function encodeSpendChunk(first: number, firstHeight: number, entries: readonly SpendFileEntry[]): Uint8Array {
  whole(first, "a chunk's first entry");
  whole(firstHeight, "a chunk's first height");
  const count = entries.length;
  if (count < 1) throw new RangeError("a spend chunk holds at least one entry");
  if (count > SPEND_CHUNK_ENTRIES) throw new RangeError(`a spend chunk holds at most ${SPEND_CHUNK_ENTRIES} entries, got ${count}`);
  const prefixes = new Uint8Array(count * SPEND_PREFIX_BYTES);
  const seen = new Map<bigint, number>();
  entries.forEach((entry, i) => {
    const prefix = entry.prefix;
    if (!(prefix instanceof Uint8Array) || prefix.length !== SPEND_PREFIX_BYTES) {
      throw new RangeError(`entry ${first + i}: a prefix is ${SPEND_PREFIX_BYTES} bytes, got ${describe(prefix)}`);
    }
    prefixes.set(prefix, i * SPEND_PREFIX_BYTES);
    whole(entry.declaredTime, `entry ${first + i}'s declared time`);
    whole(entry.position, `entry ${first + i}'s position`);
    if (i > 0 && entry.position <= entries[i - 1]!.position) {
      throw new RangeError(`entry ${first + i}: its position ${entry.position} does not rise above ${entries[i - 1]!.position}`);
    }
    const fee = checkFee(entry.fee);
    seen.set(fee, (seen.get(fee) ?? 0) + 1);
  });
  // The fees that occur more than once, most frequent first, then the smaller first: a function of the entries alone.
  const listed = [...seen]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([fee]) => fee);
  const place = new Map(listed.map((fee, i) => [fee, i + 1]));

  const times = new Writer();
  const fees = new Writer();
  const positions = new Writer();
  entries.forEach((entry, i) => {
    if (i === 0) {
      times.uint(0);
      positions.uint(0);
    } else {
      const before = entries[i - 1]!;
      times.signed(entry.declaredTime - before.declaredTime);
      positions.uint(entry.position - before.position - 1);
    }
    const at = place.get(entry.fee);
    if (at === undefined) {
      fees.uint(0);
      fees.big(entry.fee);
    } else {
      fees.uint(at);
    }
  });

  const out = new Writer();
  out.bytes(MAGIC);
  out.uint(first);
  out.uint(count);
  out.byte(SPEND_PREFIX_BYTES);
  out.uint(firstHeight);
  out.uint(entries[0]!.declaredTime);
  out.uint(entries[0]!.position);
  out.bytes(prefixes);
  out.uint(listed.length);
  for (const fee of listed) out.big(fee);
  for (const column of [times, fees, positions]) {
    const bytes = column.done();
    out.uint(bytes.length);
    out.bytes(bytes);
  }
  return out.done();
}

/** Decodes one chunk. Throws for bytes that are not exactly one chunk (see {@link parse}). */
export function decodeSpendChunk(bytes: Uint8Array): SpendChunk {
  return parse(bytes).chunk;
}

/** The bytes each part of an encoded chunk takes. */
export function spendChunkLayout(bytes: Uint8Array): SpendChunkLayout {
  return parse(bytes).layout;
}

/**
 * Where the chunk that starts at byte `at` of `bytes` ends, with its header, without decoding its columns: a chunk
 * gives its own length. Throws when the bytes from `at` do not hold a whole chunk's header, prefixes, fee list and
 * columns' lengths, or are not a chunk.
 */
export function spendChunkEnd(bytes: Uint8Array, at: number): { readonly first: number; readonly count: number; readonly firstHeight: number; readonly end: number } {
  const r = new Reader(bytes, at);
  const header = readHeader(r);
  r.take(header.count * SPEND_PREFIX_BYTES);
  const listed = r.uint();
  for (let i = 0; i < listed; i++) r.big();
  for (let i = 0; i < 3; i++) r.take(r.uint());
  return { first: header.first, count: header.count, firstHeight: header.firstHeight, end: r.at };
}

/**
 * Decodes chunks written one after another: each chunk's first entry follows the one before it, every chunk but the
 * last holds 4,096 entries, and the positions keep rising. With `chunk` k the bytes are a range of `file/spends` read
 * from chunk k's start (its entry in `spends-chunks`), and the first chunk must begin at entry 4,096 k: bytes that do
 * not are not the file the index was read for. Without it (a `generations` message's chunks), the first chunk may begin
 * at any entry. Throws for bytes that are not whole chunks.
 */
export function decodeSpendChunks(bytes: Uint8Array, chunk?: number): SpendChunk[] {
  if (chunk !== undefined) whole(chunk, "the chunk a range begins at");
  const chunks: SpendChunk[] = [];
  for (let at = 0; at < bytes.length; ) {
    const { end } = spendChunkEnd(bytes, at);
    const decoded = decodeSpendChunk(bytes.subarray(at, end));
    const before = chunks.at(-1);
    if (before === undefined) {
      if (chunk !== undefined && decoded.first !== chunk * SPEND_CHUNK_ENTRIES) {
        throw new RangeError(`the range read from chunk ${chunk} begins at entry ${decoded.first}, not ${chunk * SPEND_CHUNK_ENTRIES}`);
      }
    } else {
      if (before.count !== SPEND_CHUNK_ENTRIES) {
        throw new RangeError(`the spend chunk at entry ${before.first} holds ${before.count} entries, not ${SPEND_CHUNK_ENTRIES}, and another follows it`);
      }
      if (decoded.first !== before.first + before.count) throw new RangeError(`a spend chunk begins at entry ${decoded.first}, after a chunk that ends at ${before.first + before.count}`);
      if (decoded.positions[0]! <= before.positions[before.count - 1]!) throw new RangeError(`the spend chunk at entry ${decoded.first} does not continue the positions`);
    }
    chunks.push(decoded);
    at = end;
  }
  return chunks;
}

/** Entry `i` of a chunk (0 is its first). */
export function spendChunkEntry(chunk: SpendChunk, i: number): SpendFileEntry {
  if (!Number.isSafeInteger(i) || i < 0 || i >= chunk.count) throw new RangeError(`a spend chunk of ${chunk.count} entries has no entry ${i}`);
  return Object.freeze({
    prefix: chunk.prefixes.slice(i * SPEND_PREFIX_BYTES, (i + 1) * SPEND_PREFIX_BYTES),
    declaredTime: chunk.declaredTimes[i]!,
    fee: chunk.fees[i]!,
    position: chunk.positions[i]!,
  });
}

/**
 * Every entry of `chunk` at or after its entry `from` whose prefix is `prefix`, as indexes in the chunk (add
 * `chunk.first` for the entry's number in the file). Each is a candidate: a wallet derives the next coin from every
 * one and keeps the one the check confirms, never the first alone. Compares the fixed-width prefixes only.
 */
export function findSpendPrefix(chunk: SpendChunk, prefix: Uint8Array, from = 0): number[] {
  if (!(prefix instanceof Uint8Array) || prefix.length !== SPEND_PREFIX_BYTES) {
    throw new RangeError(`a searched prefix is ${SPEND_PREFIX_BYTES} bytes, got ${describe(prefix)}`);
  }
  const found: number[] = [];
  const all = chunk.prefixes;
  const [a, b, c, d] = [prefix[0], prefix[1], prefix[2], prefix[3]];
  for (let i = Math.max(0, from), at = i * SPEND_PREFIX_BYTES; i < chunk.count; i++, at += SPEND_PREFIX_BYTES) {
    if (all[at] === a && all[at + 1] === b && all[at + 2] === c && all[at + 3] === d) found.push(i);
  }
  return found;
}

/** An entry of `file/spends-chunks`: where a chunk starts in `file/spends`, a little-endian u64. */
export function spendIndexEntry(start: number): Uint8Array {
  whole(start, "a chunk's start");
  const entry = new Uint8Array(SPEND_INDEX_ENTRY_BYTES);
  new DataView(entry.buffer).setBigUint64(0, BigInt(start), true);
  return entry;
}

/**
 * The chunk starts `file/spends-chunks` holds, from its entry `firstChunk`: the whole index with 0, or the part a
 * returning wallet reads from entry k (bytes 8 k on) with k, as {@link decodeSpendChunks} takes a range of the file.
 * Chunk 0 starts at 0 and every other chunk after the one before it, so a part from k > 0 begins above 0. Throws for
 * bytes that are not whole entries, or starts that do not rise.
 */
export function spendIndexStarts(bytes: Uint8Array, firstChunk = 0): number[] {
  whole(firstChunk, "the chunk the index's bytes begin at");
  if (bytes.length % SPEND_INDEX_ENTRY_BYTES !== 0) throw new RangeError(`file/spends-chunks holds whole entries of ${SPEND_INDEX_ENTRY_BYTES} bytes, got ${bytes.length}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const starts: number[] = [];
  for (let at = 0; at < bytes.length; at += SPEND_INDEX_ENTRY_BYTES) {
    const start = view.getBigUint64(at, true);
    if (start > MAX_SAFE) throw new RangeError(`file/spends-chunks gives a start beyond 2^53: ${start}`);
    const value = Number(start);
    const chunk = firstChunk + starts.length;
    const follows = starts.length > 0 ? value > starts.at(-1)! : chunk === 0 ? value === 0 : value > 0;
    if (!follows) {
      const before = starts.length > 0 ? String(starts.at(-1)) : chunk === 0 ? "the file's start" : `chunk ${chunk - 1}'s start`;
      throw new RangeError(`file/spends-chunks gives chunk ${chunk} the start ${value}, which does not follow ${before}`);
    }
    starts.push(value);
  }
  return starts;
}

// ── the bytes ─────────────────────────────────────────────────────────────────────────────────────────────────────

function readHeader(r: Reader): { first: number; count: number; firstHeight: number; declaredTime: number; position: number } {
  const magic = r.take(MAGIC.length);
  if (magic.some((byte, i) => byte !== MAGIC[i])) throw new RangeError(`not a spend chunk: its first bytes are not ${SPEND_MAGIC}`);
  const first = r.uint();
  const count = r.uint();
  const width = r.byte();
  if (width !== SPEND_PREFIX_BYTES) throw new RangeError(`a spend chunk's prefixes are ${SPEND_PREFIX_BYTES} bytes, not ${width}`);
  const firstHeight = r.uint();
  const declaredTime = r.uint();
  const position = r.uint();
  if (count < 1) throw new RangeError("a spend chunk holds at least one entry");
  if (count > SPEND_CHUNK_ENTRIES) throw new RangeError(`a spend chunk holds at most ${SPEND_CHUNK_ENTRIES} entries, not ${count}`);
  return { first, count, firstHeight, declaredTime, position };
}

/** Decodes exactly one chunk: its magic, header, prefixes, fee list and three columns, nothing after them. */
function parse(bytes: Uint8Array): { chunk: SpendChunk; layout: SpendChunkLayout } {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("a spend chunk is a Uint8Array");
  const r = new Reader(bytes, 0);
  const { first, count, firstHeight, declaredTime, position } = readHeader(r);
  const header = r.at;
  const prefixes = r.take(count * SPEND_PREFIX_BYTES).slice();
  const afterPrefixes = r.at;
  const listed = r.uint();
  if (listed > count / 2) throw new RangeError(`a spend chunk of ${count} entries lists ${listed} repeated fees`);
  const list: bigint[] = [];
  for (let i = 0; i < listed; i++) list.push(r.big());
  const afterList = r.at;
  const column = (): { reader: Reader; bytes: number } => {
    const start = r.at;
    const length = r.uint();
    return { reader: new Reader(r.take(length), 0), bytes: r.at - start };
  };
  const timeColumn = column();
  const feeColumn = column();
  const positionColumn = column();
  if (r.at !== bytes.length) throw new RangeError(`a spend chunk has ${bytes.length - r.at} bytes after its last column`);

  const declaredTimes: number[] = [];
  const positions: number[] = [];
  const fees: bigint[] = [];
  let feesByPlace = 0;
  for (let i = 0; i < count; i++) {
    const step = timeColumn.reader.signed();
    const gap = positionColumn.reader.uint();
    if (i === 0) {
      if (step !== 0 || gap !== 0) throw new RangeError("a spend chunk's first entry carries a difference");
      declaredTimes.push(declaredTime);
      positions.push(position);
    } else {
      declaredTimes.push(whole(declaredTimes[i - 1]! + step, "a declared time"));
      positions.push(whole(positions[i - 1]! + gap + 1, "a position"));
    }
    const code = feeColumn.reader.uint();
    if (code === 0) {
      fees.push(feeColumn.reader.big());
    } else {
      const fee = list[code - 1];
      if (fee === undefined) throw new RangeError(`a spend chunk names fee ${code} of a list of ${list.length}`);
      fees.push(fee);
      feesByPlace++;
    }
  }
  for (const [name, c] of [["time", timeColumn], ["fee", feeColumn], ["position", positionColumn]] as const) {
    if (c.reader.at !== c.reader.length) throw new RangeError(`a spend chunk's ${name} column has bytes after its last entry`);
  }
  return {
    chunk: Object.freeze({ first, count, firstHeight, prefixes, declaredTimes, fees, positions }),
    layout: Object.freeze({
      magicAndHeader: header,
      prefixes: afterPrefixes - header,
      feeList: afterList - afterPrefixes,
      times: timeColumn.bytes,
      fees: feeColumn.bytes,
      positions: positionColumn.bytes,
      total: bytes.length,
      listedFees: list.length,
      feesByPlace,
    }),
  };
}

/** A whole number from 0 to 2^53 − 1. */
function whole(value: number | bigint, what: string): number {
  if (typeof value === "bigint") {
    if (value < 0n || value > MAX_SAFE) throw new RangeError(`${what} is a whole number from 0 to 2^53 − 1, got ${value}`);
    return Number(value);
  }
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${what} is a whole number from 0 to 2^53 − 1, got ${String(value)}`);
  return value;
}

function checkFee(fee: bigint): bigint {
  if (typeof fee !== "bigint" || fee < 0n || fee > SPEND_MAX_FEE) throw new RangeError(`a fee is a bigint from 0 to 2^128 − 1, got ${String(fee)}`);
  return fee;
}

const describe = (value: unknown): string => (value instanceof Uint8Array ? `${value.length} bytes` : typeof value);

/** Unsigned LEB128 of up to 128 bits, zigzag for a signed difference, into one growing buffer. */
class Writer {
  #bytes = new Uint8Array(256);
  #length = 0;

  #room(more: number): void {
    if (this.#length + more <= this.#bytes.length) return;
    let size = this.#bytes.length * 2;
    while (size < this.#length + more) size *= 2;
    const grown = new Uint8Array(size);
    grown.set(this.#bytes.subarray(0, this.#length));
    this.#bytes = grown;
  }

  byte(value: number): void {
    this.#room(1);
    this.#bytes[this.#length++] = value;
  }

  bytes(value: Uint8Array): void {
    this.#room(value.length);
    this.#bytes.set(value, this.#length);
    this.#length += value.length;
  }

  uint(value: number): void {
    whole(value, "an integer");
    this.#room(8);
    let rest = value;
    while (rest >= 0x80) {
      this.#bytes[this.#length++] = (rest % 0x80) | 0x80;
      rest = Math.floor(rest / 0x80);
    }
    this.#bytes[this.#length++] = rest;
  }

  /** Zigzag: 0, −1, 1, −2, 2 become 0, 1, 2, 3, 4. */
  signed(value: number): void {
    if (!Number.isSafeInteger(value)) throw new RangeError(`a difference is a whole number, got ${value}`);
    this.big(value >= 0 ? 2n * BigInt(value) : -2n * BigInt(value) - 1n);
  }

  big(value: bigint): void {
    if (value < 0n) throw new RangeError("an unsigned integer is not negative");
    this.#room(19);
    let rest = value;
    do {
      const low = Number(rest & 0x7fn);
      rest >>= 7n;
      this.#bytes[this.#length++] = rest > 0n ? low | 0x80 : low;
    } while (rest > 0n);
  }

  done(): Uint8Array {
    return this.#bytes.slice(0, this.#length);
  }
}

class Reader {
  readonly #bytes: Uint8Array;
  at: number;

  constructor(bytes: Uint8Array, at: number) {
    this.#bytes = bytes;
    this.at = at;
  }

  get length(): number {
    return this.#bytes.length;
  }

  take(length: number): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || this.at + length > this.#bytes.length) throw new RangeError("a spend chunk ends before its last part");
    const out = this.#bytes.subarray(this.at, this.at + length);
    this.at += length;
    return out;
  }

  byte(): number {
    return this.take(1)[0]!;
  }

  /** An unsigned LEB128 integer of at most 128 bits, in its shortest form. */
  big(): bigint {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (shift > 126n) throw new RangeError("a spend chunk holds an integer wider than 128 bits");
      const byte = this.byte();
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        if (byte === 0 && shift > 0n) throw new RangeError("a spend chunk holds an integer with a padding byte");
        if (value > SPEND_MAX_FEE) throw new RangeError("a spend chunk holds an integer wider than 128 bits");
        return value;
      }
    }
  }

  uint(): number {
    const value = this.big();
    if (value > MAX_SAFE) throw new RangeError("a spend chunk holds a number beyond 2^53");
    return Number(value);
  }

  signed(): number {
    const value = this.big();
    const out = (value & 1n) === 0n ? value / 2n : -(value + 1n) / 2n;
    if (out > MAX_SAFE || out < -MAX_SAFE) throw new RangeError("a spend chunk holds a difference beyond 2^53");
    return Number(out);
  }
}
