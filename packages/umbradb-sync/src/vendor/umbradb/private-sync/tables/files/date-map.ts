/**
 * The date map: `file/date-map` of a sync module, so a wallet that knows its date downloads each file from that date
 * on instead of from the start.
 *
 * | Bytes | Hold |
 * |---|---|
 * | 0 to 7 | T0, u64 little-endian, seconds since 1970-01-01 UTC, rounded down: the time of the block holding the files' first entry (genesis for `mod-shielded`, the era's first block for `mod-dust`) |
 * | Then, per day j = 0, 1, … | A pair of unsigned LEB128 integers, one per counter of the module: for day 0 the counters themselves, for each later day their growth since the day before |
 *
 * - **Pointer j** is the counters before the first block whose time is on or after T0 + 86,400 j: the first entry of
 *   that block in each file, the sum of pairs 0 to j. The day is the pair's index, so no pointer carries its date.
 * - **The counters** are the module's two files: `mod-shielded` the commitments (the output's tree position) and the
 *   nullifiers (the nullifiers before it), `mod-dust` the spends and the first coins. This code is the same for both.
 * - **The writer** is given each block in chain order, its time and the counters before it, and appends one pair when
 *   a block is the first on or after the next day's start; when a block comes after days with none, it appends a pair
 *   for each of those days too (zero growth), so the pair's index stays the day. The file is append-only.
 * - **A module's sequence at each block:** `step = writer.block(time, before)`, append `step.bytes` to the file at the
 *   block's height, then `step.commit()`. The writer moves on only at the commit, so a block whose append failed is
 *   given again to the same writer and gives the same bytes. At a start, or after a failed append once the file is
 *   opened again, a module may instead resume a writer from the file's bytes ({@link DateMapWriter.resume}) and give
 *   again every block after the file's height.
 * - **A wallet** with date D reads the whole file and takes pointer j = ⌊(D − T0) / 86,400⌋, kept within 0 and the
 *   days − 1 (`entries` in the manifest).
 *
 * A block's time is whole seconds since 1970-01-01 UTC, rounded down: a block time with a fraction of a second is given
 * without it. It follows from the chain alone, so every server writes the same bytes. The reader imports nothing of
 * Node.js and no package; this file imports only `checks.ts` and `leb128.ts` of its folder, which import nothing, so a
 * Web wallet copies the three files as they are.
 */

import { checkWhole } from "./checks.js";
import { decodeLeb128, encodeLeb128 } from "./leb128.js";

/** Seconds in a day of the date map. */
export const DAY_SECONDS = 86_400;

/** The bytes of T0, at the start of the file. */
export const DATE_MAP_T0_BYTES = 8;

/** A pointer, or a block's counters: one count per file of the module. */
export type DateMapCounters = readonly [number, number];

/** A date map, decoded. */
export interface DateMap {
  /** Seconds since 1970-01-01 UTC. */
  readonly t0: number;
  /** Pointer j of each day j: the counters before the first block of the day. */
  readonly pointers: readonly DateMapCounters[];
}

function checkCounters(counters: DateMapCounters): DateMapCounters {
  if (!Array.isArray(counters) || counters.length !== 2) throw new TypeError("a block's counters are two counts, one per file of the module");
  return [checkWhole(counters[0], "a counter"), checkWhole(counters[1], "a counter")];
}

const pairOf = (growth: DateMapCounters): Uint8Array[] => [encodeLeb128(growth[0]), encodeLeb128(growth[1])];

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return bytes;
}

/** A block's bytes for the date map, and the step that moves the writer past the block. */
export interface DateMapStep {
  /** The bytes to append for the block: none for most blocks. */
  readonly bytes: Uint8Array;
  /**
   * Moves the writer past the block: called once its bytes are appended. Refused for a step made before the writer
   * last moved (committed already, or another step committed since).
   */
  commit(): void;
}

/** What the writer holds after a block. */
interface WriterState {
  readonly t0: number;
  readonly days: number;
  /** The last pointer written. */
  readonly pointer: DateMapCounters;
  /** The counters of the last block committed, which a later block's never go below. */
  readonly seen: DateMapCounters;
}

/**
 * Writes a date map block by block: each block gives the bytes to append to the file, and moves the writer on only
 * when its step is committed, after the append.
 */
export class DateMapWriter {
  /** Undefined before the first block. */
  #state: WriterState | undefined;
  /** Counts the commits, so a step made before one is refused. */
  #moves = 0;

  /**
   * A writer that continues the date map `bytes` (none for a new one): the file's bytes as a start found them. A
   * module then gives again every block after the file's height, each step committed after its append.
   */
  static resume(bytes: Uint8Array): DateMapWriter {
    const writer = new DateMapWriter();
    if (bytes.byteLength === 0) return writer;
    const map = decodeDateMap(bytes);
    const last = map.pointers.at(-1) as DateMapCounters;
    writer.#state = { t0: map.t0, days: map.pointers.length, pointer: last, seen: last };
    return writer;
  }

  /** T0; undefined before the first block. */
  get t0(): number | undefined {
    return this.#state?.t0;
  }

  /** The days written: the manifest's `entries`. */
  get days(): number {
    return this.#state?.days ?? 0;
  }

  /**
   * The step of the next block in chain order: its time (whole seconds since 1970-01-01 UTC, rounded down) and the
   * counters before it.
   * The first block writes T0 and day 0; a later one a pair for each day whose start it is the first block on or after;
   * most blocks write nothing. The writer is not changed until the step is committed, so a block given again before
   * that gives the same bytes.
   */
  block(time: number, before: DateMapCounters): DateMapStep {
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time < 0) {
      throw new RangeError(`a block's time is whole seconds since 1970-01-01 UTC, rounded down, not ${String(time)}`);
    }
    const counters = checkCounters(before);
    const state = this.#state;
    const seen = state?.seen ?? [0, 0];
    if (counters[0] < seen[0] || counters[1] < seen[1]) {
      throw new RangeError(`a block's counters (${counters.join(", ")}) are below the last block's (${seen.join(", ")})`);
    }
    let bytes: Uint8Array;
    let next: WriterState;
    if (state === undefined) {
      const t0 = new Uint8Array(DATE_MAP_T0_BYTES);
      new DataView(t0.buffer).setBigUint64(0, BigInt(time), true);
      bytes = concat([t0, ...pairOf(counters)]);
      next = { t0: time, days: 1, pointer: counters, seen: counters };
    } else {
      const parts: Uint8Array[] = [];
      let { days, pointer } = state;
      while (time >= state.t0 + DAY_SECONDS * days) {
        parts.push(...pairOf([counters[0] - pointer[0], counters[1] - pointer[1]]));
        pointer = counters;
        days += 1;
      }
      bytes = concat(parts);
      next = { t0: state.t0, days, pointer, seen: counters };
    }
    const moves = this.#moves;
    return Object.freeze({
      bytes,
      commit: (): void => {
        if (this.#moves !== moves) throw new Error("this block's step was made before the writer moved: give the block again");
        this.#state = next;
        this.#moves += 1;
      },
    });
  }
}

/** The date map `bytes`, decoded. Refuses a file shorter than T0 and one pair, a pair cut short, and a sum past 2^53. */
export function decodeDateMap(bytes: Uint8Array): DateMap {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("a date map is a Uint8Array");
  if (bytes.byteLength <= DATE_MAP_T0_BYTES) throw new RangeError(`a date map holds T0 and at least one day, not ${bytes.byteLength} bytes`);
  const t0 = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
  if (t0 > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("a date map's T0 is past 2^53 seconds");
  const pointers: DateMapCounters[] = [];
  let sums: [bigint, bigint] = [0n, 0n];
  for (let at = DATE_MAP_T0_BYTES; at < bytes.byteLength; ) {
    const first = decodeLeb128(bytes, at);
    const second = decodeLeb128(bytes, first.next);
    sums = [sums[0] + first.value, sums[1] + second.value];
    if (sums[0] > BigInt(Number.MAX_SAFE_INTEGER) || sums[1] > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`a date map's pointer ${pointers.length} is past 2^53`);
    pointers.push([Number(sums[0]), Number(sums[1])]);
    at = second.next;
  }
  return { t0: Number(t0), pointers };
}

/** The day of `date` (seconds since 1970-01-01 UTC) in `map`: ⌊(date − T0) / 86,400⌋, kept within 0 and the last day. */
export function dateMapDay(map: DateMap, date: number): number {
  if (typeof date !== "number" || !Number.isSafeInteger(date)) throw new RangeError(`a date is whole seconds, not ${date}`);
  const day = Math.floor((date - map.t0) / DAY_SECONDS);
  return Math.min(Math.max(day, 0), map.pointers.length - 1);
}

/**
 * The pointer for `date`, stepped back `stepBackDays` days: where a wallet of that date starts each file. The day is
 * {@link dateMapDay}'s, less the step back, never below 0. The step back is a whole number from 0 (none by default),
 * which a wallet draws afresh at each first sync, so the first byte it reads of a file does not give the server its
 * date; this function draws nothing.
 */
export function dateMapPointer(map: DateMap, date: number, stepBackDays = 0): DateMapCounters {
  checkWhole(stepBackDays, "a step back in days");
  return map.pointers[Math.max(0, dateMapDay(map, date) - stepBackDays)] as DateMapCounters;
}
