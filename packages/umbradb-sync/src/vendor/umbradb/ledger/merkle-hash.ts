/**
 * The ledger's Merkle tree hash, from a vendored ledger package, for the private sync Merkle library
 * (`../private-sync/merkle/`), which takes its hash as a {@link TreeHash} and imports nothing from here.
 *
 * Every package (`v8`, `v9`) exports what it needs, with no change to the ledger build:
 * - `node`: `transientHash` over two field atoms, the ledger's `transient_hash(&[left, right])`. A field atom is the
 *   element's little-endian bytes without their trailing zero bytes (the package refuses an untrimmed one), and so is
 *   the hash it returns; both are 32 bytes here;
 * - `leaf`: `degradeToTransient` of the stored 32-byte value, its bytes 0 to 30 as a field element.
 *
 * What a position of each tree stores (its leaf is `leaf` of it):
 * - the Zswap commitment tree: the coin commitment (a `zswap-output` event's `commitment`);
 * - the Dust commitment tree: the Dust commitment, a field element, as 32 little-endian bytes (a
 *   `dust-spend-processed` event's `commitment`, or the package's `dustCommitment` of a `dust-initial-utxo` event's
 *   output). The ledger stores `upgrade_from_transient` of it, its bytes 0 to 30, so the leaf drops its byte 31 too;
 * - the Dust generation tree: the generation record's hash, {@link generationValue}, rewritten in place when the record's
 *   Night is spent (a `dust-generation-dtime-update` event's `leafHash`).
 */

import type { TreeHash } from "../private-sync/merkle/index.js";

/** One field atom of an alignment, as the packages declare it. */
interface FieldAtom {
  readonly tag: "atom";
  readonly value: { readonly tag: "field" };
}

/** What the hash takes from a vendored ledger package (every one exports both). */
export interface LedgerHashFunctions {
  transientHash(align: FieldAtom[], value: Uint8Array[]): Uint8Array[];
  degradeToTransient(value: Uint8Array[]): Uint8Array[];
}

/** A Dust generation record, as the packages' `DustGenerationInfo` gives it. */
export interface GenerationRecord {
  /** The Night's value, in stars. */
  readonly value: bigint;
  /** The owner's Dust public key, a field element. */
  readonly owner: bigint;
  /** The Night output's initial nonce: 32 bytes (the packages give it as hex). */
  readonly nonce: Uint8Array;
  /** The time the Night was spent, in seconds; undefined while it is unspent (the ledger's `Timestamp::MAX`). */
  readonly dtime: bigint | undefined;
}

const FIELD: FieldAtom = { tag: "atom", value: { tag: "field" } };
const TWO_FIELDS: FieldAtom[] = [FIELD, FIELD];
const FIVE_FIELDS: FieldAtom[] = [FIELD, FIELD, FIELD, FIELD, FIELD];
const BYTES = 32;
const U64_MAX = 2n ** 64n - 1n;
/** The order of BLS12-381's scalar field, whose elements the ledger's hashes take. */
const FIELD_MODULUS = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

/** `bytes` without its trailing zero bytes: a field atom. */
function atom(bytes: Uint8Array): Uint8Array {
  let n = bytes.length;
  while (n > 0 && bytes[n - 1] === 0) n--;
  return bytes.subarray(0, n);
}

/** A field atom as 32 little-endian bytes. */
function element(value: Uint8Array[]): Uint8Array {
  const bytes = value[0] ?? new Uint8Array(0);
  if (value.length !== 1 || bytes.length > BYTES) throw new Error("the ledger returned something other than one field element");
  const out = new Uint8Array(BYTES);
  out.set(bytes);
  return out;
}

/** A non-negative integer as a field atom. */
function integerAtom(value: bigint): Uint8Array {
  const bytes: number[] = [];
  for (let v = value; v > 0n; v >>= 8n) bytes.push(Number(v & 0xffn));
  return Uint8Array.from(bytes);
}

/** The tree hash of a vendored ledger package. */
export function ledgerTreeHash(ledger: LedgerHashFunctions): TreeHash {
  return {
    leaf: (value) => {
      if (value.length !== BYTES) throw new RangeError(`a stored value has ${BYTES} bytes, not ${value.length}`);
      return element(ledger.degradeToTransient([value]));
    },
    node: (left, right) => element(ledger.transientHash(TWO_FIELDS, [atom(left), atom(right)])),
  };
}

/**
 * The value a generation record's position stores: the ledger's `merkle_hash`, `upgrade_from_transient` of
 * `transient_hash` over the record's field representation (value, owner, the nonce's byte 31 then its bytes 0 to 30,
 * dtime in seconds), so 32 bytes whose byte 31 is zero.
 */
export function generationValue(ledger: LedgerHashFunctions, record: GenerationRecord): Uint8Array {
  if (record.nonce.length !== BYTES) throw new RangeError(`a generation record's nonce has ${BYTES} bytes, not ${record.nonce.length}`);
  if (record.value < 0n || record.value >= 2n ** 128n) throw new RangeError("a generation record's value is not a u128");
  // The package reduces an atom past the modulus without refusing it, so the owner's range is checked here.
  if (record.owner < 0n || record.owner >= FIELD_MODULUS) throw new RangeError("a generation record's owner is not a field element");
  if (record.dtime !== undefined && (record.dtime < 0n || record.dtime > U64_MAX)) throw new RangeError("a generation record's dtime is not a u64");
  const fields = [
    integerAtom(record.value),
    integerAtom(record.owner),
    atom(record.nonce.subarray(BYTES - 1)),
    atom(record.nonce.subarray(0, BYTES - 1)),
    integerAtom(record.dtime ?? U64_MAX),
  ];
  const hash = element(ledger.transientHash(FIVE_FIELDS, fields));
  hash[BYTES - 1] = 0;
  return hash;
}
