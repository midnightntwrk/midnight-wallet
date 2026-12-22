/**
 * The Merkle tree library of private sync: a ledger tree cut into groups of 256 positions (layout C′), the server's half
 * ({@link GroupedTree}) and the wallet's ({@link merklePath}). The tree's hash is given by the caller ({@link TreeHash});
 * the library imports nothing from the rest of UmbraDB.
 */

export {
  degrade,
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
export {
  directions,
  groupLevels,
  type GroupRoots,
  groupRootOf,
  lowerSiblings,
  type MerklePath,
  merklePath,
  type PathOptions,
  rootFromGroups,
  rootFromPath,
  siblingsInGroup,
  type TreeId,
  UpperMemo,
  upperSiblings,
} from "./path.js";
export { rootFromStored } from "./stored.js";
export { type CommitResult, GroupedTree, type GroupedTreeOptions, type GroupedTreeState, type RestoreOptions } from "./tree.js";
