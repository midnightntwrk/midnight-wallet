/**
 * The server's half: a ledger tree kept as groups of 256 positions, as the paths are served (layout C′). It takes the
 * values a block appends, and, for the generation tree, values rewritten in place, and gives at any moment:
 * - each group's record: its 256 stored values, 8,192 bytes, zero where a position is not filled yet (what the PIR
 *   table of groups holds);
 * - the roots of the full groups (the public file, 32 bytes a group) and the root of the group still filling (the
 *   manifest's `openRoot`; zero when the size is a multiple of 256, as an empty group's root is);
 * - the tree's size (its first free position) and its root.
 *
 * **What a block costs.** Changes are hashed when a root is next read, or at {@link GroupedTree.commit}: only the nodes
 * above a changed position, each once, inside its group (at most 255 for a group recomputed whole, 8 for one leaf) and
 * above the groups (at most 24 a changed group; changed groups share the nodes above them).
 *
 * **Groups kept.** Every group keeps its record (8 KB), unless the tree is made with `dropFullRecords`. A group's inner
 * nodes (511 of them, 16 KB) are kept for the open group and, in a tree whose leaves change in place (`inPlace`, the
 * generation tree), for every group changed since the tree was made; a full group of an append-only tree keeps only
 * its root and its record.
 *
 * **Dropping the full groups' records.** An append-only tree made with `dropFullRecords` drops a group's record once
 * the group is full and hashed: it then holds the full groups' roots (32 bytes a group) and the open group's record
 * only, whatever its size. For a server whose records are kept elsewhere (a table's source reads them from the stored
 * rows): without it a tree that grows while the process runs keeps 8 KB for every group it fills. A full group's
 * record, its values and a state with records are refused by such a tree, and so are records given to its restore
 * or loaded later.
 *
 * **Restoring without rehashing.** {@link GroupedTree.restore} takes the full groups' roots and the open group's
 * values ({@link GroupedTree.state} gives them). It hashes only the open group: at most 255 hashes plus the nodes above
 * the groups (one a group). The full groups' records are optional: without them a full group's record cannot be read
 * and, in an `inPlace` tree, its leaves cannot be changed, until {@link GroupedTree.loadRecord} gives it (checked against
 * the group's root). A full group of an `inPlace` tree restored with its record hashes it whole the first time one of
 * its leaves changes.
 *
 * **Records given to a restore** are taken as they are by default: nothing is rehashed, so a record that does not match
 * its group's root (a damaged file, records and roots written at different heights) is served as given, and found only
 * by the wallets that refuse it. `checkRecords` hashes each one (255 hashes a full group) and refuses the restore on the
 * first that does not hash to its root; an `inPlace` tree keeps the nodes the check made.
 */

import {
  checkIndex,
  checkNode,
  GROUP_DEPTH,
  GROUP_RECORD_BYTES,
  GROUP_SIZE,
  NODE_BYTES,
  TREE_CAPACITY,
  type TreeHash,
  UPPER_DEPTH,
} from "./hash.js";

/** How a tree is kept. */
export interface GroupedTreeOptions {
  /** Leaves are rewritten in place (the generation tree): every changed group keeps its inner nodes. */
  readonly inPlace?: boolean;
  /**
   * A full group's record is dropped once the group is hashed, so the tree holds the full groups' roots and the open
   * group's record only. For an append-only tree; refused with `inPlace`.
   */
  readonly dropFullRecords?: boolean;
}

/** How a tree is restored. */
export interface RestoreOptions extends GroupedTreeOptions {
  /**
   * Hash each full group's record given in `closedRecords` and refuse the restore when one does not hash to its group's
   * root. Off by default: the records are trusted to match the roots.
   */
  readonly checkRecords?: boolean;
}

/** What a tree is restored from ({@link GroupedTree.state} gives it). */
export interface GroupedTreeState {
  /** The tree's size: its first free position. */
  readonly size: number;
  /** The roots of the full groups, 32 bytes each: ⌊size / 256⌋ of them. */
  readonly closedRoots: Uint8Array;
  /** The values of the open group, 32 bytes each: size mod 256 of them. */
  readonly openValues: Uint8Array;
  /** The records of the full groups, 8,192 bytes each, ⌊size / 256⌋ of them; optional. */
  readonly closedRecords?: Uint8Array;
}

/** What changed since the last {@link GroupedTree.commit}. */
export interface CommitResult {
  /** The groups whose record or root changed, in order. */
  readonly groups: readonly number[];
  /** The hashes made since the last commit. */
  readonly hashes: number;
}

/** A group: its record, its root, and its inner nodes when kept. */
interface Group {
  /** The record, or null for a full group restored without it. */
  values: Uint8Array | null;
  /** Its nodes as a heap: node i has children 2i and 2i + 1, the root at 1, the leaves at 256 to 511. */
  nodes: Uint8Array | null;
  root: Uint8Array;
  /** Slots changed since the group was last hashed; null when none. */
  dirty: Set<number> | null;
}

const HEAP_NODES = 2 * GROUP_SIZE;
const ZERO: Uint8Array = new Uint8Array(NODE_BYTES);

/** The node at heap index `i` of `nodes`. */
const heapNode = (nodes: Uint8Array, i: number): Uint8Array => nodes.subarray(i * NODE_BYTES, (i + 1) * NODE_BYTES);

export class GroupedTree {
  readonly #hash: TreeHash;
  readonly #inPlace: boolean;
  readonly #dropFullRecords: boolean;
  readonly #groups: Group[] = [];
  /** `#upper[u][j]`: the node at level u above the groups (level 0 the groups' roots) covering groups j·2^u … */
  readonly #upper: Uint8Array[][] = Array.from({ length: UPPER_DEPTH + 1 }, () => []);
  /** Groups whose root is not hashed yet, and groups changed since the last commit. */
  readonly #pending = new Set<number>();
  readonly #changed = new Set<number>();
  #size = 0;
  #hashes = 0;

  constructor(hash: TreeHash, options: GroupedTreeOptions = {}) {
    this.#hash = hash;
    this.#inPlace = options.inPlace ?? false;
    this.#dropFullRecords = options.dropFullRecords ?? false;
    if (this.#inPlace && this.#dropFullRecords) throw new RangeError("a tree whose leaves change in place keeps its full groups' records");
  }

  /**
   * A tree with the size, full groups' roots and open group's values of `state`, hashing only the open group (and, with
   * `checkRecords`, each full group's record given).
   */
  static restore(hash: TreeHash, state: GroupedTreeState, options: RestoreOptions = {}): GroupedTree {
    const tree = new GroupedTree(hash, options);
    const { size } = state;
    if (!Number.isSafeInteger(size) || size < 0 || size > TREE_CAPACITY) throw new RangeError(`a tree's size ${size} is out of range`);
    const full = Math.floor(size / GROUP_SIZE);
    const open = size % GROUP_SIZE;
    if (state.closedRoots.length !== full * NODE_BYTES) {
      throw new RangeError(`a tree of ${size} positions has ${full} full groups' roots, not ${state.closedRoots.length / NODE_BYTES}`);
    }
    if (state.openValues.length !== open * NODE_BYTES) {
      throw new RangeError(`a tree of ${size} positions has ${open} open values, not ${state.openValues.length / NODE_BYTES}`);
    }
    const records = state.closedRecords;
    if (records !== undefined && tree.#dropFullRecords) throw new Error("a tree that keeps no full group's record is restored without records");
    if (records !== undefined && records.length !== full * GROUP_RECORD_BYTES) {
      throw new RangeError(`a tree of ${size} positions has ${full} full groups' records, not ${records.length / GROUP_RECORD_BYTES}`);
    }
    tree.#size = size;
    for (let g = 0; g < full; g++) {
      tree.#groups.push({
        values: records === undefined ? null : Uint8Array.from(records.subarray(g * GROUP_RECORD_BYTES, (g + 1) * GROUP_RECORD_BYTES)),
        nodes: null,
        root: Uint8Array.from(state.closedRoots.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES)),
        dirty: null,
      });
      tree.#pending.add(g);
    }
    if (options.checkRecords === true && records !== undefined) {
      for (let g = 0; g < full; g++) {
        const group = tree.#groups[g]!;
        group.nodes = tree.#checked(g, group.values!, group.root).nodes;
      }
    }
    if (open > 0) {
      const values = new Uint8Array(GROUP_RECORD_BYTES);
      values.set(state.openValues);
      tree.#groups.push({ values, nodes: null, root: ZERO, dirty: new Set(Array.from({ length: open }, (_, s) => s)) });
      tree.#pending.add(full);
    }
    // Restoring is not a change: nothing is reported by the first commit.
    tree.#settle();
    tree.#changed.clear();
    tree.#hashes = 0;
    return tree;
  }

  /** The tree's size: its first free position. */
  get size(): number {
    return this.#size;
  }

  /** Groups holding at least one position: ⌈size / 256⌉. */
  get groups(): number {
    return Math.ceil(this.#size / GROUP_SIZE);
  }

  /** Full groups: ⌊size / 256⌋. */
  get fullGroups(): number {
    return Math.floor(this.#size / GROUP_SIZE);
  }

  /** Whether leaves can be rewritten in place. */
  get inPlace(): boolean {
    return this.#inPlace;
  }

  /** Appends `value` at the first free position and returns that position. */
  append(value: Uint8Array): number {
    checkNode("a stored value", value);
    if (this.#size === TREE_CAPACITY) throw new RangeError("the tree is full");
    const position = this.#size;
    const g = Math.floor(position / GROUP_SIZE);
    const slot = position % GROUP_SIZE;
    if (slot === 0) this.#groups.push({ values: new Uint8Array(GROUP_RECORD_BYTES), nodes: null, root: ZERO, dirty: null });
    const group = this.#groups[g]!;
    group.values!.set(value, slot * NODE_BYTES);
    this.#size = position + 1;
    this.#touch(g, group, slot);
    return position;
  }

  /** Rewrites the value at `position` (filled already) in a tree made `inPlace`. */
  set(position: number, value: Uint8Array): void {
    if (!this.#inPlace) throw new Error("this tree's leaves cannot change in place");
    checkIndex("position", position, this.#size);
    checkNode("a stored value", value);
    const g = Math.floor(position / GROUP_SIZE);
    const slot = position % GROUP_SIZE;
    const group = this.#groups[g]!;
    if (group.values === null) throw new Error(`group ${g}'s record was not restored, so its leaves cannot change`);
    const at = slot * NODE_BYTES;
    // The value it holds already: nothing changes, and the group is not reported.
    if (value.every((b, i) => b === group.values![at + i])) return;
    group.values.set(value, at);
    this.#touch(g, group, slot);
  }

  /**
   * Gives a full group restored without its record that record, after checking it hashes to the group's root (255
   * hashes): a server restored from roots alone loads a group's record when it is first needed, as an `inPlace` tree's
   * group is before one of its leaves changes.
   */
  loadRecord(group: number, record: Uint8Array): void {
    if (this.#dropFullRecords) throw new Error("this tree keeps no full group's record");
    checkIndex("full group", group, this.fullGroups);
    if (record.length !== GROUP_RECORD_BYTES) throw new RangeError(`a group record has ${GROUP_RECORD_BYTES} bytes, not ${record.length}`);
    const g = this.#groups[group]!;
    if (g.values !== null) throw new Error(`group ${group}'s record is loaded already`);
    const candidate = this.#checked(group, Uint8Array.from(record), g.root);
    g.values = candidate.values;
    g.nodes = candidate.nodes;
  }

  /** The value stored at `position`. */
  value(position: number): Uint8Array {
    checkIndex("position", position, this.#size);
    const g = Math.floor(position / GROUP_SIZE);
    const slot = position % GROUP_SIZE;
    const values = this.#groups[g]!.values;
    if (values === null) throw new Error(this.#notHeld(g));
    return values.slice(slot * NODE_BYTES, (slot + 1) * NODE_BYTES);
  }

  /**
   * Whether group `group`'s record is held (a full group restored without it is not, until `loadRecord`; nor is a full
   * group of a tree made with `dropFullRecords`, once hashed).
   */
  hasRecord(group: number): boolean {
    checkIndex("group", group, this.groups);
    return this.#groups[group]!.values !== null;
  }

  /** Group `group`'s record: 8,192 bytes, its 256 values, zero where a position is not filled. A copy. */
  record(group: number): Uint8Array {
    checkIndex("group", group, this.groups);
    const values = this.#groups[group]!.values;
    if (values === null) throw new Error(this.#notHeld(group));
    return values.slice();
  }

  /** Why group `g`'s record is not held. */
  #notHeld(g: number): string {
    return this.#dropFullRecords ? `group ${g}'s record is not kept by this tree` : `group ${g}'s record was not restored`;
  }

  /** Group `group`'s root (the open group's is {@link openRoot}). */
  groupRoot(group: number): Uint8Array {
    checkIndex("group", group, this.groups);
    this.#settle();
    return this.#groups[group]!.root.slice();
  }

  /** The full groups' roots from `from` to `to` (exclusive; the last full group by default), 32 bytes each. */
  closedRoots(from = 0, to: number = this.fullGroups): Uint8Array {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > this.fullGroups) {
      throw new RangeError(`full groups ${from} to ${to} are not within 0 to ${this.fullGroups}`);
    }
    this.#settle();
    const out = new Uint8Array((to - from) * NODE_BYTES);
    for (let g = from; g < to; g++) out.set(this.#groups[g]!.root, (g - from) * NODE_BYTES);
    return out;
  }

  /** The root of the group still filling, group ⌊size / 256⌋: zero when it holds nothing. */
  openRoot(): Uint8Array {
    if (this.#size % GROUP_SIZE === 0) return new Uint8Array(NODE_BYTES);
    return this.groupRoot(this.fullGroups);
  }

  /** The tree's root: zero for a tree with nothing in it. */
  root(): Uint8Array {
    this.#settle();
    return (this.#upper[UPPER_DEPTH]![0] ?? ZERO).slice();
  }

  /** Hashes what changed and reports the groups changed since the last commit. */
  commit(): CommitResult {
    this.#settle();
    const groups = [...this.#changed].sort((a, b) => a - b);
    const result = { groups, hashes: this.#hashes };
    this.#changed.clear();
    this.#hashes = 0;
    return result;
  }

  /** What restores the tree: its size, full groups' roots and open group's values (and records when `withRecords`). */
  state(withRecords = false): GroupedTreeState {
    const full = this.fullGroups;
    const open = this.#size % GROUP_SIZE;
    const openValues = open === 0 ? new Uint8Array(0) : this.#groups[full]!.values!.slice(0, open * NODE_BYTES);
    if (!withRecords) return { size: this.#size, closedRoots: this.closedRoots(), openValues };
    const closedRecords = new Uint8Array(full * GROUP_RECORD_BYTES);
    for (let g = 0; g < full; g++) closedRecords.set(this.record(g), g * GROUP_RECORD_BYTES);
    return { size: this.#size, closedRoots: this.closedRoots(), openValues, closedRecords };
  }

  /** Full group `g` with `values`, hashed whole; refused unless it hashes to `root`. */
  #checked(g: number, values: Uint8Array, root: Uint8Array): Group {
    const candidate: Group = { values, nodes: null, root, dirty: new Set() };
    this.#hashGroup(g, candidate);
    if (!candidate.root.every((b, i) => b === root[i])) throw new Error(`the record given for group ${g} does not hash to its root`);
    return candidate;
  }

  /** Marks `slot` of group `g` as changed. */
  #touch(g: number, group: Group, slot: number): void {
    (group.dirty ??= new Set()).add(slot);
    this.#pending.add(g);
    this.#changed.add(g);
  }

  /** Hashes every changed group, then the nodes above them. */
  #settle(): void {
    if (this.#pending.size === 0) return;
    for (const g of this.#pending) {
      const group = this.#groups[g]!;
      if (group.dirty !== null) this.#hashGroup(g, group);
    }
    this.#hashUpper([...this.#pending]);
    this.#pending.clear();
  }

  /** Positions filled in group `g`. */
  #filled(g: number): number {
    return Math.min(GROUP_SIZE, Math.max(0, this.#size - g * GROUP_SIZE));
  }

  /**
   * Hashes the changed slots of group `g` up to its root; a group without its nodes is hashed whole. A changed slot is
   * always filled, so every node above it is hashed; the nodes of empty slots stay the zeros they were made with.
   */
  #hashGroup(g: number, group: Group): void {
    const filled = this.#filled(g);
    let changed: Iterable<number>;
    if (group.nodes === null) {
      group.nodes = new Uint8Array(HEAP_NODES * NODE_BYTES);
      changed = Array.from({ length: filled }, (_, s) => s);
    } else {
      changed = group.dirty!;
    }
    const nodes = group.nodes;
    const values = group.values!;
    let level = new Set<number>();
    for (const slot of changed) {
      const i = GROUP_SIZE + slot;
      nodes.set(this.#hash.leaf(values.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES)), i * NODE_BYTES);
      level.add(i >> 1);
    }
    for (let depth = GROUP_DEPTH - 1; depth >= 0; depth--) {
      const next = new Set<number>();
      for (const i of level) {
        nodes.set(this.#hash.node(heapNode(nodes, 2 * i), heapNode(nodes, 2 * i + 1)), i * NODE_BYTES);
        this.#hashes++;
        next.add(i >> 1);
      }
      level = next;
    }
    group.root = heapNode(nodes, 1).slice();
    group.dirty = null;
    // A full group of an append-only tree keeps only its root, and its record unless the tree drops it.
    if (!this.#inPlace && filled === GROUP_SIZE) {
      group.nodes = null;
      if (this.#dropFullRecords) group.values = null;
    }
  }

  /** Hashes the nodes above the groups `changed`, each once: each holds a filled position, so every node above it does. */
  #hashUpper(changed: readonly number[]): void {
    const levels = this.#upper;
    const roots = levels[0]!;
    let level = new Set<number>();
    for (const g of changed) {
      roots[g] = this.#groups[g]!.root;
      level.add(g >> 1);
    }
    for (let u = 1; u <= UPPER_DEPTH; u++) {
      const below = levels[u - 1]!;
      const here = levels[u]!;
      const next = new Set<number>();
      for (const j of level) {
        // The left child holds node j's first group, filled, so it was hashed; the right one may hold none yet.
        here[j] = this.#hash.node(below[2 * j]!, below[2 * j + 1] ?? ZERO);
        this.#hashes++;
        next.add(j >> 1);
      }
      level = next;
    }
  }
}
