/**
 * The shape of a ledger Merkle tree and the hash it is built with. The library takes the hash from its caller (a
 * {@link TreeHash}) and imports nothing to compute it, so the same code runs on the server, in a wallet and in tests
 * with a cheap stand-in.
 *
 * What the ledger does (`transient-crypto/src/merkle_tree.rs`), for the Zswap commitment tree, the Dust commitment
 * tree and the Dust generation tree alike:
 * - the tree has height 32, and leaves fill its positions in order from 0;
 * - a position holds a 32-byte value (a `HashOutput`); its leaf is that value's bytes 0 to 30 read as a field element
 *   (`degrade_to_transient`): {@link TreeHash.leaf};
 * - an inner node is Poseidon of its two children (`transient_hash(&[left, right])`): {@link TreeHash.node};
 * - a subtree that holds no filled position is 0 at every height and is never hashed; a node with one such child is
 *   hashed with 0 in its place; so a blank tree's root is 0.
 *
 * Every node, leaf and root is a field element as 32 bytes, little-endian.
 */

/** Bytes of a node, a leaf, a root and a stored value. */
export const NODE_BYTES = 32;
/** The height of every ledger tree: 2^32 positions. */
export const TREE_DEPTH = 32;
/** The levels inside a group: a group holds 2^8 positions. */
export const GROUP_DEPTH = 8;
/** Positions in a group. */
export const GROUP_SIZE = 2 ** GROUP_DEPTH;
/** The levels above a group's root, up to the tree's root. */
export const UPPER_DEPTH = TREE_DEPTH - GROUP_DEPTH;
/** Bytes of a group record: the 256 stored values of a group, zero where a position is not filled yet. */
export const GROUP_RECORD_BYTES = GROUP_SIZE * NODE_BYTES;
/** The positions a tree can hold. */
export const TREE_CAPACITY = 2 ** TREE_DEPTH;

/** The hash a tree is built with. Both functions take and give 32-byte little-endian field elements. */
export interface TreeHash {
  /** The leaf of a stored 32-byte value: in every ledger tree, its bytes 0 to 30 as a field element. */
  leaf(value: Uint8Array): Uint8Array;
  /** Poseidon of two field elements, `transient_hash(&[left, right])`. */
  node(left: Uint8Array, right: Uint8Array): Uint8Array;
}

/** A new zero node: the value of an empty subtree at every height. */
export function zeroNode(): Uint8Array {
  return new Uint8Array(NODE_BYTES);
}

/** The ledger's leaf rule without the ledger: a copy of `value` with its byte 31 cleared. */
export function degrade(value: Uint8Array): Uint8Array {
  if (value.length !== NODE_BYTES) throw new RangeError(`a stored value has ${NODE_BYTES} bytes, not ${value.length}`);
  const leaf = Uint8Array.from(value);
  leaf[NODE_BYTES - 1] = 0;
  return leaf;
}

/** Whether two byte strings are equal. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Checks `position` is a whole number in [0, `limit`). */
export function checkIndex(what: string, index: number, limit: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= limit) throw new RangeError(`${what} ${index} is outside 0 to ${limit - 1}`);
}

/** Checks `bytes` is one node: 32 bytes. */
export function checkNode(what: string, bytes: Uint8Array): void {
  if (bytes.length !== NODE_BYTES) throw new RangeError(`${what} has ${NODE_BYTES} bytes, not ${bytes.length}`);
}
