/**
 * The formats of `mod-dust`'s first coins that a wallet and the server both read: pure functions of bytes.
 * `docs/private-sync/dust/first-coins.md` is the client document.
 *
 * **First coins.** Each Night output registered for Dust gives one first coin (its first Dust coin) and one generation
 * record (its Night record). Index i is the i-th first coin of the ledger era, which is also generation index i.
 *
 * **An entry of `file/first-coins`**, the map: 4 bytes per first coin, entry i for index i, append-only: bytes 0 to 3
 * of its owner's Dust public key as 32 bytes little-endian (the field element's low bytes). A wallet compares each
 * entry with each of its keys and collects every match ({@link firstCoinMatches}): a match is a candidate, its own
 * first coin or another's sharing the 4 bytes (about once in 2^32 an entry and key), settled by the record's
 * commitment, which the wallet computes with its own key.
 *
 * **A first-coin record**, 64 bytes, record i for index i, read by PIR from the table `first-coins`:
 *
 * | Bytes | Field |
 * |---|---|
 * | 0 to 31 | The Night output's initial nonce (the coin's `backing_night`, the generation record's nonce) |
 * | 32 to 43 | The coin's initial value, u96 specks |
 * | 44 to 47 | The coin's creation time, u32 seconds since 2000-01-01 |
 * | 48 to 51 | The coin's position in the Dust commitment tree, u32 |
 * | 52 to 59 | The Night's value, u64 stars |
 * | 60 to 63 | The time the Night was spent, u32 seconds since 2000-01-01; all ones while unspent |
 *
 * Integers little-endian. Bytes 60 to 63 change in place when the Night is spent ({@link FIRST_COIN_SPENT_OFFSET}).
 * The coin's nonce, owner and commitment are not in it: a wallet computes them with its own key.
 *
 * **An entry of `file/first-coins-changes`**, the change log: 8 bytes per record changed in place, in chain order,
 * append-only: the record's index (u32) and its new spent time (u32 seconds since 2000-01-01), little-endian.
 *
 * **Times.** The stored rows and the ledger count seconds from 1970-01-01; the record and the change log from
 * 2000-01-01 (946,684,800 seconds later). {@link dustTime} and {@link unixTime} are that one conversion, each way.
 * A time the record cannot hold (before 2000-01-01, or past 2^32 − 2 seconds after it, all ones being the unspent
 * mark), and a value past its field, are refused: no wrong record is written.
 */

/** Bytes of a Dust public key: a field element, little-endian. */
export const DUST_KEY_BYTES = 32;

/** Bytes of an entry of `file/first-coins`: the low 4 bytes of the owner's key. */
export const FIRST_COIN_MAP_ENTRY_BYTES = 4;

/** Bytes of a first-coin record. */
export const FIRST_COIN_RECORD_BYTES = 64;

/** Where a record's spent time lies: bytes 60 to 63, rewritten in place when the Night is spent. */
export const FIRST_COIN_SPENT_OFFSET = 60;

/** Bytes of an entry of `file/first-coins-changes`. */
export const FIRST_COIN_CHANGE_BYTES = 8;

/** 2000-01-01T00:00:00Z in seconds since 1970-01-01: the epoch of the record's and the change log's times. */
export const DUST_EPOCH_UNIX_SECONDS = 946_684_800;

/** A record's spent time while its Night is unspent: all ones. */
export const UNSPENT_TIME = 0xffff_ffff;

/** The largest time the record holds, in seconds since 2000-01-01 (all ones is the unspent mark). */
export const MAX_DUST_TIME = UNSPENT_TIME - 1;

const U32 = 2n ** 32n;
const U64 = 2n ** 64n;
const U96 = 2n ** 96n;

/** A first coin's values, as the stored rows hold them (times in seconds since 1970). */
export interface FirstCoinValues {
  /** The Night output's initial nonce, 32 bytes. */
  readonly initialNonce: Uint8Array;
  /** The coin's initial value, in specks: below 2^96. */
  readonly initialValue: bigint;
  /** The coin's creation time, seconds since 1970. */
  readonly creationTime: bigint;
  /** The coin's position in the Dust commitment tree: below 2^32. */
  readonly position: bigint;
  /** The Night's value, in stars: below 2^64. */
  readonly nightValue: bigint;
  /** The time the Night was spent, seconds since 1970; null while unspent. */
  readonly spentTime: bigint | null;
}

/** A record's fields, read back: the same values, the times in seconds since 1970. */
export type FirstCoinRecordParts = FirstCoinValues;

/** One entry of the change log. */
export interface FirstCoinChange {
  /** The record's index. */
  readonly index: number;
  /** Its new spent time, seconds since 1970. */
  readonly spentTime: bigint;
}

/** A value the record or a file entry cannot hold. */
export class FirstCoinRangeError extends RangeError {
  override readonly name = "FirstCoinRangeError";
}

/**
 * A time in seconds since 1970 as the record's u32 since 2000-01-01. Throws a {@link FirstCoinRangeError} naming
 * `what` for a time before 2000-01-01 or past {@link MAX_DUST_TIME} seconds after it.
 */
export function dustTime(unixSeconds: bigint, what = "a time"): number {
  if (typeof unixSeconds !== "bigint") throw new TypeError(`${what} is a bigint of seconds since 1970, got ${typeof unixSeconds}`);
  const since = unixSeconds - BigInt(DUST_EPOCH_UNIX_SECONDS);
  if (since < 0n || since > BigInt(MAX_DUST_TIME)) {
    throw new FirstCoinRangeError(`${what}, ${unixSeconds} seconds since 1970, is outside 2000-01-01 to ${MAX_DUST_TIME} seconds after it`);
  }
  return Number(since);
}

/** A record's u32 time since 2000-01-01 as seconds since 1970; null for {@link UNSPENT_TIME}. */
export function unixTime(dust: number): bigint | null {
  if (!Number.isSafeInteger(dust) || dust < 0 || dust > UNSPENT_TIME) throw new RangeError(`a record's time is a u32, got ${dust}`);
  return dust === UNSPENT_TIME ? null : BigInt(dust) + BigInt(DUST_EPOCH_UNIX_SECONDS);
}

function bound(value: bigint, limit: bigint, what: string): bigint {
  if (typeof value !== "bigint") throw new TypeError(`${what} is a bigint, got ${typeof value}`);
  if (value < 0n || value >= limit) throw new FirstCoinRangeError(`${what}, ${value}, is outside 0 to ${limit - 1n}`);
  return value;
}

function bytes32(value: Uint8Array, what: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== 32) {
    throw new RangeError(`${what} is 32 bytes, got ${value instanceof Uint8Array ? value.length : typeof value}`);
  }
  return value;
}

function putUint(out: Uint8Array, at: number, bytes: number, value: bigint): void {
  for (let i = 0; i < bytes; i++) out[at + i] = Number((value >> BigInt(8 * i)) & 0xffn);
}

function getUint(from: Uint8Array, at: number, bytes: number): bigint {
  let value = 0n;
  for (let i = bytes - 1; i >= 0; i--) value = (value << 8n) | BigInt(from[at + i]!);
  return value;
}

/** The 4 bytes a record's spent time takes at {@link FIRST_COIN_SPENT_OFFSET}: all ones for null (unspent). */
export function spentTimeBytes(spentTime: bigint | null): Uint8Array {
  const out = new Uint8Array(4);
  putUint(out, 0, 4, BigInt(spentTime === null ? UNSPENT_TIME : dustTime(spentTime, "the Night's spent time")));
  return out;
}

/** A first coin's 64-byte record (see the module comment). Throws for a value the record cannot hold. */
export function firstCoinRecord(values: FirstCoinValues): Uint8Array {
  const out = new Uint8Array(FIRST_COIN_RECORD_BYTES);
  out.set(bytes32(values.initialNonce, "the initial nonce"), 0);
  putUint(out, 32, 12, bound(values.initialValue, U96, "the initial value"));
  putUint(out, 44, 4, BigInt(dustTime(values.creationTime, "the creation time")));
  putUint(out, 48, 4, bound(values.position, U32, "the commitment position"));
  putUint(out, 52, 8, bound(values.nightValue, U64, "the Night value"));
  out.set(spentTimeBytes(values.spentTime), FIRST_COIN_SPENT_OFFSET);
  return out;
}

/** A record's fields (see the module comment). Throws for a record of another length than 64 bytes. */
export function firstCoinRecordParts(record: Uint8Array): FirstCoinRecordParts {
  if (!(record instanceof Uint8Array) || record.length !== FIRST_COIN_RECORD_BYTES) {
    throw new RangeError(`a first-coin record is ${FIRST_COIN_RECORD_BYTES} bytes, got ${record instanceof Uint8Array ? record.length : typeof record}`);
  }
  return Object.freeze({
    initialNonce: record.slice(0, 32),
    initialValue: getUint(record, 32, 12),
    creationTime: getUint(record, 44, 4) + BigInt(DUST_EPOCH_UNIX_SECONDS),
    position: getUint(record, 48, 4),
    nightValue: getUint(record, 52, 8),
    spentTime: unixTime(Number(getUint(record, FIRST_COIN_SPENT_OFFSET, 4))),
  });
}

/** A Dust public key as the 32 bytes the map takes its entry from: the field element, little-endian. */
export function dustKeyBytes(key: bigint): Uint8Array {
  const out = new Uint8Array(DUST_KEY_BYTES);
  putUint(out, 0, DUST_KEY_BYTES, bound(key, 2n ** 256n, "a Dust public key"));
  return out;
}

/** The map's entry of a first coin: bytes 0 to 3 of its owner's key, 32 bytes little-endian. */
export function firstCoinMapEntry(owner: Uint8Array): Uint8Array {
  return bytes32(owner, "a Dust public key").slice(0, FIRST_COIN_MAP_ENTRY_BYTES);
}

/** One entry of the map that matches a key. */
export interface FirstCoinMatch {
  /** The entry's index: the first coin's and its record's. */
  readonly index: number;
  /** Which of the keys it matches (its position in the list given). */
  readonly key: number;
}

/**
 * Every entry of `map` (a range of `file/first-coins` whose first entry is index `first`) equal to a key's entry, in
 * index order: never only the first. Each is a candidate the record settles. Throws for a range that is not whole
 * entries.
 */
export function firstCoinMatches(map: Uint8Array, keys: readonly Uint8Array[], first = 0): FirstCoinMatch[] {
  if (map.length % FIRST_COIN_MAP_ENTRY_BYTES !== 0) throw new RangeError(`a range of file/first-coins is whole entries of ${FIRST_COIN_MAP_ENTRY_BYTES} bytes, got ${map.length}`);
  const wanted = new Map<number, number[]>();
  keys.forEach((key, k) => {
    const entry = firstCoinMapEntry(key);
    const word = entry[0]! | (entry[1]! << 8) | (entry[2]! << 16) | (entry[3]! << 24);
    (wanted.get(word) ?? wanted.set(word, []).get(word)!).push(k);
  });
  const matches: FirstCoinMatch[] = [];
  for (let at = 0; at < map.length; at += FIRST_COIN_MAP_ENTRY_BYTES) {
    const word = map[at]! | (map[at + 1]! << 8) | (map[at + 2]! << 16) | (map[at + 3]! << 24);
    for (const key of wanted.get(word) ?? []) matches.push(Object.freeze({ index: first + at / FIRST_COIN_MAP_ENTRY_BYTES, key }));
  }
  return matches;
}

/** The change log's entry of record `index` spent at `spentTime` (seconds since 1970). */
export function firstCoinChange(index: number, spentTime: bigint): Uint8Array {
  if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** 32) throw new FirstCoinRangeError(`a record's index is a u32, got ${index}`);
  const out = new Uint8Array(FIRST_COIN_CHANGE_BYTES);
  putUint(out, 0, 4, BigInt(index));
  putUint(out, 4, 4, BigInt(dustTime(spentTime, "the Night's spent time")));
  return out;
}

/** The entries of a range of the change log, in chain order. Throws for a range that is not whole entries. */
export function firstCoinChanges(range: Uint8Array): FirstCoinChange[] {
  if (range.length % FIRST_COIN_CHANGE_BYTES !== 0) {
    throw new RangeError(`a range of file/first-coins-changes is whole entries of ${FIRST_COIN_CHANGE_BYTES} bytes, got ${range.length}`);
  }
  const changes: FirstCoinChange[] = [];
  for (let at = 0; at < range.length; at += FIRST_COIN_CHANGE_BYTES) {
    const time = unixTime(Number(getUint(range, at + 4, 4)));
    if (time === null) throw new RangeError(`the change log's entry ${at / FIRST_COIN_CHANGE_BYTES} of the range holds the unspent mark`);
    changes.push(Object.freeze({ index: Number(getUint(range, at, 4)), spentTime: time }));
  }
  return changes;
}

/**
 * A wallet's reading of a range of the change log (the entries since the count it held): the entries of its own
 * `indexes`, in chain order. Each sets the spent time of that record; the last one of an index is its current one.
 */
export function firstCoinChangesOf(range: Uint8Array, indexes: Iterable<number>): FirstCoinChange[] {
  const own = new Set(indexes);
  return firstCoinChanges(range).filter((change) => own.has(change.index));
}

/** `record` with its spent time set to `spentTime` (seconds since 1970; null for unspent): a copy. */
export function withSpentTime(record: Uint8Array, spentTime: bigint | null): Uint8Array {
  firstCoinRecordParts(record);
  const out = Uint8Array.from(record);
  out.set(spentTimeBytes(spentTime), FIRST_COIN_SPENT_OFFSET);
  return out;
}
