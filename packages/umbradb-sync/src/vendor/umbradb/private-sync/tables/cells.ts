/**
 * A record's bytes as a table's cells, and the cells a change writes. The server places records with it; a wallet
 * reads a record back from the cells of its answer's row with the inverse.
 *
 * - **Cells.** A record of B bytes is E = ⌈B / 2⌉ cells of 16 bits: cell j is byte 2j (its low 8 bits) and byte
 *   2j + 1 (its high 8 bits), little-endian; the last cell of an odd-length record has a zero high byte. Its E cells lie
 *   side by side in one row, from its first column (`placeRecord`).
 * - **Runs.** A change writes a run of cells along one row of one table, inside one column block: the run of a record
 *   appended (a nullifier's record among them, at its entry's position), of whole cells of a record rewritten in place,
 *   of a leaf of a group. A record wider than a block (a group's, two blocks under `ipir-sp-1`) gives one run a block.
 * - **A leaf of a group.** The leaf at tree position p is bytes 32 × (p mod 256) to 32 × (p mod 256) + 31 of its
 *   group's record, so its 16 cells start at cell 16 × (p mod 256) of the record: in the record's first block when
 *   p mod 256 < 128, in the second otherwise (under `ipir-sp-1`; a block holds `leavesPerBlock` leaves).
 * - **A rewrite covers whole cells**: its offset is even, and its length is even or reaches the record's end, so its
 *   cells are written without reading the record's other bytes.
 */

import { GROUP_LEAVES, GROUP_RECORD_BYTES, LEAF_BYTES, type Layout, placeRecord } from "./placement.js";
import { checkCount, type Profile } from "./profile.js";
import { recordGeometry } from "./shape.js";

/** A run of cells along one row of one table, inside one column block: cell i at column `col + i`. */
export interface CellRun {
  readonly table: number;
  /** The column block holding it. */
  readonly block: number;
  readonly row: number;
  /** The table's column of its first cell. */
  readonly col: number;
  readonly cells: Uint16Array;
}

/** The cells of `bytes`, little-endian (cell j is bytes 2j and 2j + 1), `cells` of them (zeros after the bytes). */
export function recordCells(bytes: Uint8Array, cells = Math.ceil(bytes.length / 2)): Uint16Array {
  checkCount(cells, "a record's cells");
  if (bytes.length > 2 * cells) throw new RangeError(`${bytes.length} bytes do not fit ${cells} cells`);
  const out = new Uint16Array(cells);
  const whole = bytes.length >> 1;
  for (let j = 0; j < whole; j++) out[j] = bytes[2 * j]! | (bytes[2 * j + 1]! << 8);
  if ((bytes.length & 1) === 1) out[whole] = bytes[bytes.length - 1]!;
  return out;
}

/** The first `length` bytes the cells hold, little-endian: the inverse of {@link recordCells}. */
export function bytesOfCells(cells: ArrayLike<number>, length = cells.length * 2): Uint8Array {
  checkCount(length, "a length");
  if (length > cells.length * 2) throw new RangeError(`${cells.length} cells hold no ${length} bytes`);
  const out = new Uint8Array(length);
  for (let b = 0; b < length; b++) {
    const cell = cells[b >> 1]!;
    out[b] = (b & 1) === 0 ? cell & 0xff : cell >>> 8;
  }
  return out;
}

/**
 * The record of `key` from the cells of its row as an answer gives them (`rowCells[c]` the cell at column c of the
 * table): its E cells from its first column, as bytes.
 */
export function recordOfRow(profile: Profile, recordBytes: number, layout: Layout, key: number, rowCells: ArrayLike<number>): Uint8Array {
  const g = recordGeometry(profile, recordBytes);
  const place = placeRecord(profile, recordBytes, layout, key);
  if (place.lastColumn >= rowCells.length) throw new RangeError(`the record of key ${key} lies past the ${rowCells.length} columns of the row given`);
  const cells = Array.from({ length: g.cellsPerRecord }, (_, j) => rowCells[place.firstColumn + j]!);
  return bytesOfCells(cells, recordBytes);
}

/** Cuts the run of `cells` from table column `col` of one row into one run a column block. */
function runsFrom(profile: Profile, table: number, row: number, col: number, cells: Uint16Array): CellRun[] {
  const runs: CellRun[] = [];
  let at = 0;
  while (at < cells.length) {
    const column = col + at;
    const block = Math.floor(column / profile.ring);
    const end = Math.min(cells.length, (block + 1) * profile.ring - col);
    runs.push({ table, block, row, col: column, cells: cells.subarray(at, end) });
    at = end;
  }
  return runs;
}

/** The runs that write the whole record of `key` (one a block it spans). */
export function recordRuns(profile: Profile, recordBytes: number, layout: Layout, key: number, bytes: Uint8Array): CellRun[] {
  if (bytes.length !== recordBytes) throw new RangeError(`a record is ${recordBytes} bytes, got ${bytes.length}`);
  const g = recordGeometry(profile, recordBytes);
  const place = placeRecord(profile, recordBytes, layout, key);
  return runsFrom(profile, place.table, place.row, place.firstColumn, recordCells(bytes, g.cellsPerRecord));
}

/** Checks that bytes [offset, offset + length) of a record of `recordBytes` bytes are whole cells. */
function checkWholeCells(recordBytes: number, offset: number, length: number): void {
  checkCount(offset, "an offset");
  if (length < 1 || offset + length > recordBytes) {
    throw new RangeError(`bytes ${offset} to ${offset + length - 1} are not inside a record of ${recordBytes} bytes`);
  }
  if (offset % 2 !== 0 || (length % 2 !== 0 && offset + length !== recordBytes)) {
    throw new RangeError(`a rewrite covers whole cells: bytes ${offset} to ${offset + length - 1} of a ${recordBytes}-byte record do not`);
  }
}

/**
 * The runs that write `bytes` over bytes [offset, offset + length) of the record of `key`, in place: whole cells (an
 * even offset, and an even length or one that reaches the record's end).
 */
export function rewriteRuns(profile: Profile, recordBytes: number, layout: Layout, key: number, offset: number, bytes: Uint8Array): CellRun[] {
  checkWholeCells(recordBytes, offset, bytes.length);
  const place = placeRecord(profile, recordBytes, layout, key);
  return runsFrom(profile, place.table, place.row, place.firstColumn + offset / 2, recordCells(bytes));
}

/**
 * The runs that write `bytes` over bytes [offset, offset + length) of the leaf at tree position `position` of a group
 * table (its 32 bytes, from `offset` 0, for a leaf appended): whole cells of the leaf, in the block of the record that
 * holds the leaf.
 */
export function leafRuns(profile: Profile, layout: Layout, position: number, bytes: Uint8Array, offset = 0): CellRun[] {
  checkCount(position, "a position");
  checkWholeCells(LEAF_BYTES, offset, bytes.length);
  const group = Math.floor(position / GROUP_LEAVES);
  const at = (position % GROUP_LEAVES) * LEAF_BYTES + offset;
  const place = placeRecord(profile, GROUP_RECORD_BYTES, layout, group);
  return runsFrom(profile, place.table, place.row, place.firstColumn + at / 2, recordCells(bytes));
}

/**
 * The runs joined where one continues the one before it along the same row of the same table and block, in their
 * order: a later run over the same cells still writes after an earlier one.
 */
export function joinedRuns(runs: readonly CellRun[]): CellRun[] {
  const out: CellRun[] = [];
  let pending: { table: number; block: number; row: number; col: number; parts: Uint16Array[]; length: number } | undefined;
  const flush = (): void => {
    if (pending === undefined) return;
    let cells = pending.parts[0]!;
    if (pending.parts.length > 1) {
      cells = new Uint16Array(pending.length);
      let at = 0;
      for (const part of pending.parts) {
        cells.set(part, at);
        at += part.length;
      }
    }
    out.push({ table: pending.table, block: pending.block, row: pending.row, col: pending.col, cells });
    pending = undefined;
  };
  for (const run of runs) {
    if (pending?.table === run.table && pending.block === run.block && pending.row === run.row && pending.col + pending.length === run.col) {
      pending.parts.push(run.cells);
      pending.length += run.cells.length;
      continue;
    }
    flush();
    pending = { table: run.table, block: run.block, row: run.row, col: run.col, parts: [run.cells], length: run.cells.length };
  }
  flush();
  return out;
}
