/**
 * The IPIR+SP profile `ipir-sp-1` (the manifest's `profile.name`) as the wallet sees it: its constants, the shapes it
 * allows, and every byte length as a function of a table's shape. The same numbers as the Rust client crate's
 * `profile` module (`native/ipir-sp/client/`).
 *
 * | Bytes | Formula | 2,048 × 2,048 |
 * |---|---|---|
 * | one request | 36 + 27,648 + ⌈49 × rows / 8⌉ | 40,228 |
 * | one answer | 36 + 32 + ⌈22 × cols / 8⌉ | 5,700 |
 * | a table's published masks | 36 + ⌈58 × cols / 8⌉ | 14,884 |
 * | one decoded row | 2 × cols | 4,096 |
 *
 * A request does not depend on the column count: the setup is the one without the column count.
 */

/** The profile's name in the manifest. */
export const PROFILE_NAME = "ipir-sp-1";
/** Ring dimension: a column block is this many columns, and rows and columns are multiples of it. */
export const RING = 2048;
/** The most rows of a table. */
export const MAX_ROWS = 32_768;
/** The most cells of a table. */
export const MAX_CELLS = 2 ** 30;
/** The most columns of a table: `MAX_CELLS / RING`, at 2,048 rows. */
export const MAX_COLS = MAX_CELLS / RING;
/** Every request, answer and mask file starts with a 4-byte magic and the 32-byte setup identifier. */
export const HEADER_BYTES = 36;
/** Bytes of the evaluation key in each request: 2 × 2,048 coefficients of 54 bits. */
export const KEY_BYTES = 27_648;
/** Bits of each query coefficient, one a row. */
export const QUERY_BITS = 49;
/** Bits of each answer coefficient, one a column. */
export const RESPONSE_BITS = 22;
/** Bits of each published mask coefficient, two a column. */
export const MASK_BITS = 29;
/** Bytes of randomness a request draws. */
export const RANDOMNESS_BYTES = 32;

/** The row counts the profile allows: 2,048, 4,096, …, 32,768. */
export const ROW_COUNTS: readonly number[] = Array.from({ length: MAX_ROWS / RING }, (_, i) => (i + 1) * RING);

/** Whether `count` is a multiple of {@link RING} from `RING` to `max`. */
function isCount(count: number, max: number): boolean {
  return Number.isSafeInteger(count) && count >= RING && count <= max && count % RING === 0;
}

/** Why a row count is refused, or `undefined` when the profile allows it. */
export function rowsProblem(rows: number): string | undefined {
  return isCount(rows, MAX_ROWS)
    ? undefined
    : `a table's rows must be a multiple of ${RING} from ${RING} to ${MAX_ROWS}, got ${rows}`;
}

/** Why a column count is refused, or `undefined` when the profile allows it. */
export function colsProblem(cols: number): string | undefined {
  return isCount(cols, MAX_COLS)
    ? undefined
    : `a table's columns must be a multiple of ${RING} from ${RING} to ${MAX_COLS}, got ${cols}`;
}

/** Why a shape is refused, or `undefined` when the profile allows it. */
export function shapeProblem(rows: number, cols: number): string | undefined {
  const problem = rowsProblem(rows) ?? colsProblem(cols);
  if (problem !== undefined) return problem;
  return rows * cols > MAX_CELLS ? `a table holds at most 2^30 cells, ${rows} × ${cols} is more` : undefined;
}

/** Bytes of one request to a table of `rows` rows. */
export function requestBytes(rows: number): number {
  return HEADER_BYTES + KEY_BYTES + Math.ceil((QUERY_BITS * rows) / 8);
}

/** Bytes of one answer from a table of `cols` columns: header, the request's SHA-256, one coefficient a column. */
export function responseBytes(cols: number): number {
  return HEADER_BYTES + 32 + Math.ceil((RESPONSE_BITS * cols) / 8);
}

/** Bytes of the published masks of a table of `cols` columns. */
export function masksBytes(cols: number): number {
  return HEADER_BYTES + Math.ceil((2 * MASK_BITS * cols) / 8);
}
