/**
 * A tree root as `core-ledger-state` stores it (the `root` of `core_ledger_state.zswap_tree`, `dust_commitment_tree`
 * and `dust_generation_tree`): the ledger's untagged serialization of the field element, a SCALE compact integer
 * (`ScaleBigInt`) of its little-endian bytes. The zero root is the one byte `00`; any other is a length byte (0x73 for
 * 32 bytes) and the bytes up to the last non-zero one.
 */

import { NODE_BYTES } from "./hash.js";

/** The root `stored` holds, as 32 little-endian bytes. Refuses an encoding that is not canonical or not one element. */
export function rootFromStored(stored: Uint8Array): Uint8Array {
  const first = stored[0];
  if (first === undefined) throw new RangeError("a stored root is empty");
  const root = new Uint8Array(NODE_BYTES);
  const mode = first & 3;
  if (mode !== 3) {
    // The one-, two- and four-byte forms hold values below 2^30.
    const length = mode === 0 ? 1 : mode === 1 ? 2 : 4;
    if (stored.length !== length) throw new RangeError(`a stored root of ${stored.length} bytes, where its form has ${length}`);
    let value = 0;
    for (let i = length - 1; i >= 0; i--) value = value * 256 + stored[i]!;
    value = Math.floor(value / 4);
    if ((mode === 1 && value < 2 ** 6) || (mode === 2 && value < 2 ** 14)) throw new RangeError("a stored root is not canonical");
    for (let i = 0; i < 4; i++) root[i] = Math.floor(value / 256 ** i) % 256;
    return root;
  }
  const length = (first >> 2) + 4;
  if (length > NODE_BYTES) throw new RangeError(`a stored root of ${length} value bytes`);
  if (stored.length !== 1 + length) throw new RangeError(`a stored root of ${stored.length} bytes, where its form has ${1 + length}`);
  if (stored[length] === 0 || (length === 4 && stored[4]! < 0x40)) throw new RangeError("a stored root is not canonical");
  root.set(stored.subarray(1));
  return root;
}
