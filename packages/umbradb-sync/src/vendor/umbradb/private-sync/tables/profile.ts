/**
 * The IPIR+SP profile a table layout is computed for, and every byte length that follows from a table's shape. Pure
 * functions of plain values: the server and a wallet run the same ones.
 *
 * A profile is named in the manifest (`profile.name`) with the five values the layout rules use: `ring`, the ring
 * dimension of IPIR+SP (rows and columns are multiples of it, and a column block is one ring wide), `cellBytes`,
 * `maxRows`, `maxCells` and `callRequests`. The name also fixes the wire sizes, which the manifest does not repeat.
 * `ipir-sp-1` is the upstream crates' deployed two-mask profile: ring 2,048, modulus 2^54, 16-bit cells, key digits
 * of base 2^19 × 2, two masks of 29 bits, queries of 49 bits a row and answers of 22 bits a column. Its rows stop at
 * 32,768, where upstream's correctness certificate for 49-bit queries ends, and its cells at 2^30, the most its
 * two-byte storage admits.
 *
 * | Bytes | Formula | At 2,048 × 2,048 |
 * |---|---|---|
 * | one request | 36 + 27,648 + ⌈49 · rows / 8⌉ | 40,228 |
 * | one answer | 36 + 32 + ⌈22 · cols / 8⌉ | 5,700 |
 * | one column block's masks | 58 · 2,048 / 8 | 14,848 |
 * | the cells | 2 · rows · cols | 8,388,608 |
 * | the packing of one column block | 33.6 MB | 33,600,000 |
 *
 * The header of a request or an answer is a 4-byte magic and the 32-byte setup identifier; an answer then carries
 * the SHA-256 of its request. The packing size is the one the design's sizes are computed with; the native build
 * allocates 33,587,200 bytes a block, 0.04 % less.
 */

/** An IPIR+SP profile: the manifest's values and the wire sizes its name fixes. */
export interface Profile {
  /** The manifest's `profile.name`. A client built for another profile refuses it. */
  readonly name: string;
  /** The ring dimension: rows and columns are multiples of it; a column block is `ring` columns. */
  readonly ring: number;
  /** Bytes of one cell. */
  readonly cellBytes: number;
  /** Most rows of one table. */
  readonly maxRows: number;
  /** Most cells of one table. */
  readonly maxCells: number;
  /** Requests in every call. */
  readonly callRequests: number;
  /** The magic and setup identifier every request, answer and mask file starts with. */
  readonly headerBytes: number;
  /** The evaluation key every request carries. */
  readonly keyBytes: number;
  /** Bits of a request's coefficient for each row. */
  readonly queryBits: number;
  /** Bits of an answer's coefficient for each column. */
  readonly answerBits: number;
  /** The digest of its request an answer carries. */
  readonly answerDigestBytes: number;
  /** Bits of one column's masks (two masks). */
  readonly maskBits: number;
  /** The server's compiled packing matrix of one column block. */
  readonly packingBytes: number;
}

/** The profile every table of this design uses. */
export const IPIR_SP_1: Profile = Object.freeze({
  name: "ipir-sp-1",
  ring: 2048,
  cellBytes: 2,
  maxRows: 32768,
  maxCells: 2 ** 30,
  callRequests: 32,
  headerBytes: 36,
  keyBytes: 27_648,
  queryBits: 49,
  answerBits: 22,
  answerDigestBytes: 32,
  maskBits: 58,
  packingBytes: 33_600_000,
});

/** A table's shape: `rows × cols` cells. */
export interface Shape {
  readonly rows: number;
  readonly cols: number;
}

/** Throws unless `value` is a safe integer of at least `min`. */
export function checkCount(value: number, what: string, min = 0): void {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${what} must be an integer of at least ${min}, got ${value}`);
}

const multipleOfRing = (profile: Profile, n: number): boolean => Number.isSafeInteger(n) && n > 0 && n % profile.ring === 0;

function shapeProblem(profile: Profile, shape: Shape): string | undefined {
  const { rows, cols } = shape;
  if (!multipleOfRing(profile, rows) || !multipleOfRing(profile, cols)) {
    return `rows and columns must be non-zero multiples of ${profile.ring}, got ${rows} × ${cols}`;
  }
  if (rows > profile.maxRows) return `a table has at most ${profile.maxRows} rows, got ${rows}`;
  if (rows * cols > profile.maxCells) return `a table has at most ${profile.maxCells} cells, ${rows} × ${cols} is more`;
  return undefined;
}

/** Whether the profile admits a table of `shape`. */
export function isShape(profile: Profile, shape: Shape): boolean {
  return shapeProblem(profile, shape) === undefined;
}

/** Throws a `RangeError` unless the profile admits a table of `shape`. */
export function checkShape(profile: Profile, shape: Shape): void {
  const problem = shapeProblem(profile, shape);
  if (problem !== undefined) throw new RangeError(problem);
}

function checkSide(profile: Profile, n: number, what: string): void {
  if (!multipleOfRing(profile, n)) throw new RangeError(`${what} must be a non-zero multiple of ${profile.ring}, got ${n}`);
}

/** Bytes of one request to a table of `rows` rows (it does not depend on the columns). */
export function requestBytes(profile: Profile, rows: number): number {
  checkSide(profile, rows, "rows");
  if (rows > profile.maxRows) throw new RangeError(`a table has at most ${profile.maxRows} rows, got ${rows}`);
  return profile.headerBytes + profile.keyBytes + Math.ceil((profile.queryBits * rows) / 8);
}

/** Bytes of one answer from a table of `cols` columns. */
export function answerBytes(profile: Profile, cols: number): number {
  checkSide(profile, cols, "columns");
  return profile.headerBytes + profile.answerDigestBytes + Math.ceil((profile.answerBits * cols) / 8);
}

/** One request and its answer: what the shape rule makes fewest. */
export function exchangeBytes(profile: Profile, shape: Shape): number {
  return requestBytes(profile, shape.rows) + answerBytes(profile, shape.cols);
}

/** The column blocks of `cols` columns. */
export function columnBlocks(profile: Profile, cols: number): number {
  checkSide(profile, cols, "columns");
  return cols / profile.ring;
}

/** Bytes of one column block's masks, which a wallet downloads per table state. */
export function blockMasksBytes(profile: Profile): number {
  return (profile.maskBits * profile.ring) / 8;
}

/** Bytes of the masks of every column block of `cols` columns. */
export function masksBytes(profile: Profile, cols: number): number {
  return columnBlocks(profile, cols) * blockMasksBytes(profile);
}

/** Bytes of a table's cells. */
export function cellsBytes(profile: Profile, shape: Shape): number {
  checkShape(profile, shape);
  return shape.rows * shape.cols * profile.cellBytes;
}

/** A server's memory for `tables` tables of `shape`: the cells and the packing of each column block. */
export function memoryBytes(profile: Profile, shape: Shape, tables = 1): number {
  checkCount(tables, "tables", 1);
  return tables * (cellsBytes(profile, shape) + columnBlocks(profile, shape.cols) * profile.packingBytes);
}

/** A call to a name of `tables` tables of `shape`: ⌈`callRequests` / N⌉ requests to each, and its bytes each way. */
export interface CallSize {
  /** Requests in all: N × ⌈`callRequests` / N⌉. */
  readonly requests: number;
  /** Bytes the wallet sends. */
  readonly up: number;
  /** Bytes the server answers. */
  readonly down: number;
}

/** The size of one padded call to a name of `tables` tables of `shape`. */
export function callSize(profile: Profile, shape: Shape, tables = 1): CallSize {
  checkCount(tables, "tables", 1);
  const requests = tables * Math.ceil(profile.callRequests / tables);
  return { requests, up: requests * requestBytes(profile, shape.rows), down: requests * answerBytes(profile, shape.cols) };
}
