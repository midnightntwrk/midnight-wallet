/**
 * The wallet's half: a position's Merkle path, from what layout C′ serves, with no hash but the one given.
 *
 * A path is the leaf and 32 siblings, each with a direction bit: the sibling at level l is the root of the 2^l
 * positions next to the path's node there (the neighbouring leaf at level 0), and `goesLeft[l]` says the path's node is
 * the left child (bit l of the position is 0). Hashing the leaf up through the siblings gives the root.
 *
 * Where each part comes from:
 * - the lower 8 siblings, from the position's group record (256 values, zero where a position is not filled), hashed
 *   with the tree's size, which says which positions are filled;
 * - the upper 24, from the groups' roots: the full groups' roots (the public file), the open group's root (`openRoot`)
 *   where the open group is, and 0 for an empty subtree;
 * - the root, which the wallet checks against the root the server published for that height.
 *
 * In the two commitment trees a sibling to the left of the path is a subtree of full groups, whose root never changes:
 * {@link UpperMemo} keeps those between calls, so a wallet that refreshes a path hashes again only what lies to its
 * right. A memo belongs to one such tree of one chain and era, named when it is made; a call names its tree
 * ({@link TreeId}) and is refused when the memo is another tree's. In the generation tree a full group's root changes
 * when one of its leaves is rewritten, so every upper sibling, left or right, can change: that tree takes no memo, and
 * its paths are computed from the roots given. A memo keeps only the nodes of a path (or root) that led to the expected
 * root; a call with no expected root reads it and adds nothing.
 */

import {
  checkIndex,
  checkNode,
  equalBytes,
  GROUP_DEPTH,
  GROUP_RECORD_BYTES,
  GROUP_SIZE,
  NODE_BYTES,
  TREE_CAPACITY,
  TREE_DEPTH,
  type TreeHash,
  UPPER_DEPTH,
  zeroNode,
} from "./hash.js";

/** What the server publishes for a height, besides a group's record. */
export interface GroupRoots {
  /** The tree's size: its first free position. */
  readonly size: number;
  /** The full groups' roots, 32 bytes each: at least ⌊size / 256⌋ of them (more are not read). */
  readonly closedRoots: Uint8Array;
  /** The root of the group still filling, group ⌊size / 256⌋ (zero when the size is a multiple of 256). */
  readonly openRoot: Uint8Array;
}

/** A position's path. */
export interface MerklePath {
  readonly position: number;
  /** The position's leaf (the leaf of its stored value). */
  readonly leaf: Uint8Array;
  /** The 32 siblings, from the leaf's level up. */
  readonly siblings: readonly Uint8Array[];
  /** `goesLeft[l]`: the path's node at level l is a left child (bit l of the position is 0). */
  readonly goesLeft: readonly boolean[];
  /** The root the path leads to. */
  readonly root: Uint8Array;
}

/** The tree a call is for, as a wallet tells its trees apart. */
export interface TreeId {
  /** A name for the tree, its chain and its era (for example `preprod/era-3348434/dust-commitments`), compared as given. */
  readonly name: string;
  /** The tree's leaves are rewritten in place (the generation tree), so its full groups' roots change: it takes no memo. */
  readonly inPlace?: boolean;
}

/** What a call of the wallet's half takes besides the roots. */
export interface PathOptions {
  /** The root the path, the siblings or the groups' roots must lead to: the root published for the height. */
  readonly expectedRoot?: Uint8Array;
  /** Nodes kept from earlier calls for this tree; needs {@link PathOptions.tree}. */
  readonly memo?: UpperMemo;
  /** The tree this call is for: needed with a memo, which must be this tree's. */
  readonly tree?: TreeId;
}

/** The nodes of each memo, by `level:index`: reached only from this file. */
const KEPT = new WeakMap<UpperMemo, Map<string, Uint8Array>>();

/**
 * Roots of subtrees of full groups of one append-only tree (the Zswap or the Dust commitment tree) of one chain and era,
 * by level and index, kept between calls: they never change there. Made for its tree, and refused by a call for any
 * other; it cannot be made for a tree whose leaves change in place. It keeps only nodes of a path that led to the
 * expected root.
 */
export class UpperMemo {
  /** The name of the tree it belongs to. */
  readonly tree: string;

  constructor(tree: TreeId) {
    if (typeof tree.name !== "string" || tree.name === "") throw new TypeError("a memo's tree needs a name");
    if (tree.inPlace === true) {
      throw new Error(`the tree ${tree.name} changes its leaves in place, so its full groups' roots change: it takes no memo`);
    }
    this.tree = tree.name;
    KEPT.set(this, new Map());
  }

  /** How many nodes it keeps. */
  get size(): number {
    return KEPT.get(this)!.size;
  }

  /** The subtrees it keeps, as `level:index` (level 1 is two groups). */
  keys(): IterableIterator<string> {
    return KEPT.get(this)!.keys();
  }
}

/** A memo's nodes, read by a call, and what the call hashed that a memo keeps, added once the call is checked. */
interface Kept {
  readonly read: Map<string, Uint8Array>;
  readonly added: Map<string, Uint8Array>;
}

/** The memo's nodes for this call, after checking the memo belongs to the call's tree; undefined with no memo. */
function keptFor(options: PathOptions): Kept | undefined {
  const { memo, tree } = options;
  if (memo === undefined) return undefined;
  const read = memo instanceof UpperMemo ? KEPT.get(memo) : undefined;
  if (read === undefined) throw new TypeError("a memo is made by new UpperMemo(tree)");
  if (tree === undefined) throw new Error(`a memo is used with the tree it belongs to: name the tree (this memo is ${memo.tree}'s)`);
  if (tree.inPlace === true) {
    throw new Error(`the tree ${tree.name} changes its leaves in place, so its full groups' roots change: it takes no memo`);
  }
  if (tree.name !== memo.tree) throw new Error(`this memo belongs to the tree ${memo.tree}, not ${tree.name}`);
  return { read, added: new Map() };
}

/** Adds what the call hashed to its memo, once the call led to the expected root; nothing without one. */
function keep(kept: Kept | undefined, options: PathOptions): void {
  if (kept === undefined || options.expectedRoot === undefined) return;
  for (const [key, node] of kept.added) kept.read.set(key, node);
}

const ZERO: Uint8Array = new Uint8Array(NODE_BYTES);

/** The direction bits of `position`: true where the path's node is a left child. */
export function directions(position: number): boolean[] {
  checkIndex("position", position, TREE_CAPACITY);
  return Array.from({ length: TREE_DEPTH }, (_, l) => Math.floor(position / 2 ** l) % 2 === 0);
}

/** The root `leaf` at `position` leads to through `siblings` (32 of them, leaf level first). */
export function rootFromPath(hash: TreeHash, leaf: Uint8Array, position: number, siblings: readonly Uint8Array[]): Uint8Array {
  checkNode("a leaf", leaf);
  if (siblings.length !== TREE_DEPTH) throw new RangeError(`a path has ${TREE_DEPTH} siblings, not ${siblings.length}`);
  const left = directions(position);
  let node = leaf;
  for (let l = 0; l < TREE_DEPTH; l++) {
    const sibling = siblings[l]!;
    checkNode(`sibling ${l}`, sibling);
    node = left[l] ? hash.node(node, sibling) : hash.node(sibling, node);
  }
  return node;
}

/**
 * The levels of a group from its record, `filled` of its positions filled: level 0 its 256 leaves (zero where not
 * filled), level 8 its root. `filled` leaves and at most 255 node hashes; {@link siblingsInGroup} reads any slot's lower
 * siblings from them. Every node is a new array.
 */
export function groupLevels(hash: TreeHash, record: Uint8Array, filled: number): Uint8Array[][] {
  if (record.length !== GROUP_RECORD_BYTES) throw new RangeError(`a group record has ${GROUP_RECORD_BYTES} bytes, not ${record.length}`);
  if (!Number.isSafeInteger(filled) || filled < 0 || filled > GROUP_SIZE) throw new RangeError(`a group holds 0 to ${GROUP_SIZE} positions, not ${filled}`);
  const levels: Uint8Array[][] = [
    Array.from({ length: GROUP_SIZE }, (_, s) => (s < filled ? hash.leaf(record.subarray(s * NODE_BYTES, (s + 1) * NODE_BYTES)) : zeroNode())),
  ];
  for (let l = 1; l <= GROUP_DEPTH; l++) {
    const below = levels[l - 1]!;
    const width = 2 ** l;
    levels.push(Array.from({ length: below.length / 2 }, (_, j) => (j * width >= filled ? zeroNode() : hash.node(below[2 * j]!, below[2 * j + 1]!))));
  }
  return levels;
}

/** The root of a group from its record, `filled` of its positions filled (an empty group's root is zero). */
export function groupRootOf(hash: TreeHash, record: Uint8Array, filled: number): Uint8Array {
  return groupLevels(hash, record, filled)[GROUP_DEPTH]![0]!;
}

/** The lower 8 siblings of slot `slot`, from its group's levels ({@link groupLevels}). */
export function siblingsInGroup(levels: readonly (readonly Uint8Array[])[], slot: number): Uint8Array[] {
  checkIndex("slot", slot, GROUP_SIZE);
  if (levels.length !== GROUP_DEPTH + 1) throw new RangeError(`a group has ${GROUP_DEPTH + 1} levels, not ${levels.length}`);
  return Array.from({ length: GROUP_DEPTH }, (_, l) => levels[l]![(slot >> l) ^ 1]!);
}

/** The lower 8 siblings of slot `slot` of a group from its record, `filled` of its positions filled, and its root. */
export function lowerSiblings(hash: TreeHash, record: Uint8Array, slot: number, filled: number): { siblings: Uint8Array[]; root: Uint8Array } {
  checkIndex("slot", slot, GROUP_SIZE);
  const levels = groupLevels(hash, record, filled);
  return { siblings: siblingsInGroup(levels, slot), root: levels[GROUP_DEPTH]![0]! };
}

/**
 * Group `g`'s root in `roots`: a full group's from the file, or the open root. Every caller's `g` holds a filled
 * position, or is group 0 of an empty tree, whose open root is zero.
 */
function groupRootAt(roots: GroupRoots, g: number): Uint8Array {
  return g < Math.floor(roots.size / GROUP_SIZE) ? roots.closedRoots.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES) : roots.openRoot;
}

/** Checks `roots` holds what a path at its size reads. */
function checkRoots(roots: GroupRoots): void {
  const { size } = roots;
  if (!Number.isSafeInteger(size) || size < 0 || size > TREE_CAPACITY) throw new RangeError(`a tree's size ${size} is out of range`);
  const full = Math.floor(size / GROUP_SIZE);
  if (roots.closedRoots.length % NODE_BYTES !== 0 || roots.closedRoots.length < full * NODE_BYTES) {
    throw new RangeError(`a tree of ${size} positions needs ${full} full groups' roots; ${roots.closedRoots.length} bytes were given`);
  }
  checkNode("the open root", roots.openRoot);
  if (size % GROUP_SIZE === 0 && !equalBytes(roots.openRoot, ZERO)) throw new Error("a tree with no open group has a non-zero open root");
}

/**
 * The root of the subtree at upper level `u`, index `s` (groups s·2^u to (s + 1)·2^u − 1). A subtree of full groups
 * only is read from the memo's nodes, or hashed and set aside for it.
 */
function upperNode(hash: TreeHash, roots: GroupRoots, u: number, s: number, kept: Kept | undefined): Uint8Array {
  const first = s * 2 ** u;
  if (first * GROUP_SIZE >= roots.size) return ZERO;
  if (u === 0) return groupRootAt(roots, s);
  const closed = (first + 2 ** u) * GROUP_SIZE <= roots.size;
  const key = `${u}:${s}`;
  if (closed) {
    const node = kept?.read.get(key);
    if (node !== undefined) return node;
  }
  const node = hash.node(upperNode(hash, roots, u - 1, 2 * s, kept), upperNode(hash, roots, u - 1, 2 * s + 1, kept));
  if (closed) kept?.added.set(key, node);
  return node;
}

/** The upper 24 siblings of `group`, as kept or computed (not copies). */
function upperOf(hash: TreeHash, roots: GroupRoots, group: number, kept: Kept | undefined): Uint8Array[] {
  return Array.from({ length: UPPER_DEPTH }, (_, u) => upperNode(hash, roots, u, Math.floor(group / 2 ** u) ^ 1, kept));
}

/**
 * The upper 24 siblings of group `group` (levels 8 to 31 of its positions' paths), from the groups' roots. With
 * `expectedRoot`, the group's root hashed up through them must lead to it. Copies.
 */
export function upperSiblings(hash: TreeHash, roots: GroupRoots, group: number, options: PathOptions = {}): Uint8Array[] {
  checkRoots(roots);
  checkIndex("group", group, Math.max(1, Math.ceil(roots.size / GROUP_SIZE)));
  const kept = keptFor(options);
  const siblings = upperOf(hash, roots, group, kept);
  if (options.expectedRoot !== undefined) {
    // An empty tree's root is zero; any other is the group's root hashed up through its siblings.
    let node = groupRootAt(roots, group);
    for (let u = 0; u < UPPER_DEPTH && roots.size > 0; u++) {
      node = Math.floor(group / 2 ** u) % 2 === 0 ? hash.node(node, siblings[u]!) : hash.node(siblings[u]!, node);
    }
    if (!equalBytes(node, options.expectedRoot)) throw new Error(`group ${group}'s upper siblings do not lead to the expected root`);
  }
  keep(kept, options);
  return siblings.map((sibling) => Uint8Array.from(sibling));
}

/** The tree's root from the groups' roots alone (zero for an empty tree), checked against `expectedRoot` if given. A copy. */
export function rootFromGroups(hash: TreeHash, roots: GroupRoots, options: PathOptions = {}): Uint8Array {
  checkRoots(roots);
  const kept = keptFor(options);
  const root = upperNode(hash, roots, UPPER_DEPTH, 0, kept);
  if (options.expectedRoot !== undefined && !equalBytes(root, options.expectedRoot)) {
    throw new Error("the groups' roots do not lead to the expected root");
  }
  keep(kept, options);
  return Uint8Array.from(root);
}

/**
 * The path of `position`, from its group's record and the groups' roots. Refuses a record that does not hash to its
 * group's published root, and, when `expectedRoot` is given, a path that does not lead to it.
 */
export function merklePath(hash: TreeHash, roots: GroupRoots, position: number, record: Uint8Array, options: PathOptions = {}): MerklePath {
  checkRoots(roots);
  checkIndex("position", position, roots.size);
  const kept = keptFor(options);
  const group = Math.floor(position / GROUP_SIZE);
  const slot = position % GROUP_SIZE;
  const filled = Math.min(GROUP_SIZE, roots.size - group * GROUP_SIZE);
  const lower = lowerSiblings(hash, record, slot, filled);
  if (!equalBytes(lower.root, groupRootAt(roots, group))) {
    throw new Error(`group ${group}'s record does not hash to its published root`);
  }
  const siblings = [...lower.siblings, ...upperOf(hash, roots, group, kept).map((sibling) => Uint8Array.from(sibling))];
  const leaf = hash.leaf(record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES));
  const root = rootFromPath(hash, leaf, position, siblings);
  if (options.expectedRoot !== undefined && !equalBytes(root, options.expectedRoot)) {
    throw new Error(`the path of position ${position} does not lead to the expected root`);
  }
  keep(kept, options);
  return { position, leaf, siblings, goesLeft: directions(position), root };
}
