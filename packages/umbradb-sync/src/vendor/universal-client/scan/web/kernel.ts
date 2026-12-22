/**
 * The scan kernel (`../kernel/pss-kernel.wasm`, built by `../kernel/build.sh` from `../kernel/src/lib.rs`): the
 * ledger's own Rust for the test of a commitments-file entry, the six pads of a ciphertext's point, Poseidon of two
 * elements, a coin's commitment and the encryption public key. Web APIs only, so one file serves Node, a page and a
 * Web Worker. The bytes are checked against the kernel's recorded digest before the module is compiled.
 *
 * The module lists wasm-bindgen placeholder imports (from a dependency of the ledger's crates) that its exports never
 * call; each is bound to a function that throws.
 */

/** Bytes of one entry of `file/commitments`: the compressed point (32) and the first 4 bytes of element 0. */
export const ENTRY_BYTES = 36;
/** The SHA-256 of the kernel (`../kernel/pss-kernel.wasm.sha256`). */
export const KERNEL_SHA256 = "b34f9b0003e1b1f96b8c46cdc6acaf5e98ff9a07ba1106bad2babdf79fbcfe36";
/** Bytes of a coin in the kernel's layout: value (16, little-endian), token type (32), nonce (32). */
const COIN_BYTES = 80;

interface Exports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  scan(entries: number, count: number, secret: number, out: number): number;
  pads(point: number, secret: number, out: number): number;
  hash2_raw(a: number, b: number, out: number): number;
  leaf(commitment: number, out: number): number;
  commitment(coin: number, coinPublicKey: number, out: number): number;
  public_key(secret: number, out: number): number;
}

/** A decrypted coin. */
export interface KernelCoin {
  readonly value: bigint;
  readonly tokenType: Uint8Array;
  readonly nonce: Uint8Array;
}

/** Checks the kernel's bytes against {@link KERNEL_SHA256} and compiles them. The module can be sent to workers. */
export async function compileKernel(bytes: Uint8Array | ArrayBuffer): Promise<WebAssembly.Module> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", view as Uint8Array<ArrayBuffer>));
  const digest = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  if (digest !== KERNEL_SHA256) throw new Error(`the scan kernel's SHA-256 is ${digest}, not the recorded ${KERNEL_SHA256}`);
  return WebAssembly.compile(view as Uint8Array<ArrayBuffer>);
}

/** One instance of the kernel. Each thread makes its own. */
export class Kernel {
  readonly #w: Exports;

  constructor(module: WebAssembly.Module) {
    const imports: WebAssembly.Imports = {};
    for (const imp of WebAssembly.Module.imports(module)) {
      if (imp.kind !== "function") throw new Error(`the scan kernel imports a ${imp.kind}: ${imp.module}.${imp.name}`);
      (imports[imp.module] ??= {})[imp.name] = () => {
        throw new Error(`the scan kernel called an import it should never call: ${imp.module}.${imp.name}`);
      };
    }
    this.#w = new WebAssembly.Instance(module, imports).exports as unknown as Exports;
  }

  #with<T>(sizes: readonly number[], body: (ptrs: number[]) => T): T {
    const ptrs = sizes.map((s) => this.#w.alloc(s));
    try {
      return body(ptrs);
    } finally {
      ptrs.forEach((p, i) => this.#w.dealloc(p, sizes[i]!));
    }
  }

  #put(ptr: number, bytes: Uint8Array): void {
    new Uint8Array(this.#w.memory.buffer).set(bytes, ptr);
  }

  #get(ptr: number, len: number): Uint8Array {
    return new Uint8Array(this.#w.memory.buffer, ptr, len).slice();
  }

  static #check(status: number, what: string): void {
    if (status === -1) throw new Error(`${what}: the secret is not a canonical scalar`);
  }

  /**
   * Tests 36-byte entries with the encryption secret's scalar (32 bytes little-endian); returns the indexes, relative
   * to `entries`, whose 4 bytes are the secret's pad 0 for the entry's point. An entry of zeros never matches.
   */
  scan(entries: Uint8Array, secret: Uint8Array): number[] {
    const count = entries.length / ENTRY_BYTES;
    if (!Number.isInteger(count)) throw new Error("scan entries must be a whole number of 36-byte entries");
    checkLength(secret, 32, "secret");
    if (count === 0) return [];
    return this.#with([entries.length, 32, count * 4], ([pe, ps, po]) => {
      this.#put(pe!, entries);
      this.#put(ps!, secret);
      const hits = this.#w.scan(pe!, count, ps!, po!);
      Kernel.#check(hits, "scan");
      return Array.from(new Uint32Array(this.#w.memory.buffer, po!, hits));
    });
  }

  /** The six pads Poseidon(k, i), i = 0 to 5, of a point (6 × 32 bytes), or null for a point the ledger refuses. */
  pads(point: Uint8Array, secret: Uint8Array): Uint8Array | null {
    checkLength(point, 32, "point");
    checkLength(secret, 32, "secret");
    return this.#with([32, 32, 192], ([pp, ps, po]) => {
      this.#put(pp!, point);
      this.#put(ps!, secret);
      const status = this.#w.pads(pp!, ps!, po!);
      Kernel.#check(status, "pads");
      return status === 1 ? this.#get(po!, 192) : null;
    });
  }

  /** Poseidon of two field elements (32 bytes little-endian each), the ledger's `transient_hash(&[a, b])`. */
  hash2(a: Uint8Array, b: Uint8Array): Uint8Array {
    checkLength(a, 32, "a");
    checkLength(b, 32, "b");
    return this.#with([32, 32, 32], ([pa, pb, po]) => {
      this.#put(pa!, a);
      this.#put(pb!, b);
      if (this.#w.hash2_raw(pa!, pb!, po!) !== 1) throw new Error("hash2: an input is not a canonical field element");
      return this.#get(po!, 32);
    });
  }

  /** `coinCommitment(coin, coinPublicKey)`, 32 bytes. */
  commitment(coin: KernelCoin, coinPublicKey: Uint8Array): Uint8Array {
    checkLength(coinPublicKey, 32, "coin public key");
    return this.#with([COIN_BYTES, 32, 32], ([pc, pk, po]) => {
      this.#put(pc!, coinToBytes(coin));
      this.#put(pk!, coinPublicKey);
      this.#w.commitment(pc!, pk!, po!);
      return this.#get(po!, 32);
    });
  }

  /** The encryption public key `G × secret`, 32 bytes compressed. */
  publicKey(secret: Uint8Array): Uint8Array {
    checkLength(secret, 32, "secret");
    return this.#with([32, 32], ([ps, po]) => {
      this.#put(ps!, secret);
      Kernel.#check(this.#w.public_key(ps!, po!), "public_key");
      return this.#get(po!, 32);
    });
  }
}

function checkLength(bytes: Uint8Array, length: number, what: string): void {
  if (bytes.length !== length) throw new Error(`${what} must be ${length} bytes, got ${bytes.length}`);
}

function coinToBytes(coin: KernelCoin): Uint8Array {
  checkLength(coin.tokenType, 32, "token type");
  checkLength(coin.nonce, 32, "nonce");
  if (coin.value < 0n || coin.value >= 1n << 128n) throw new Error("coin value out of range");
  const out = new Uint8Array(COIN_BYTES);
  let v = coin.value;
  for (let i = 0; i < 16; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  out.set(coin.tokenType, 16);
  out.set(coin.nonce, 48);
  return out;
}
