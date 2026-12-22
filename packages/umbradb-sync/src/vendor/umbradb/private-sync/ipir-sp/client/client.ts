/**
 * The wallet's IPIR+SP client over its WebAssembly (`native/ipir-sp/wasm/ipir-sp-client.wasm`, built by
 * `native/ipir-sp/build.sh wasm` and committed with its SHA-256). Web APIs only (`WebAssembly`, `crypto`,
 * `TextDecoder`), so the same code runs in Node, a browser page and a Web Worker; reading the file is the caller's
 * (in Node, `./node.ts`).
 *
 * - `instantiateIpirClient(bytes)`: checks the bytes' SHA-256 against the committed WebAssembly's, compiled into this
 *   layer ({@link IPIR_CLIENT_WASM_SHA256}; another digest may be given, and `sha256: false` skips the check for a
 *   module whose bytes the caller checked), checks its imports and exports, and returns an {@link IpirClient}: one
 *   instance of the module, which holds any number of table clients.
 * - `ipir.client({ rows, cols, masks })` → {@link IpirTableClient}: expands the table's public setup from its shape
 *   and loads its published masks.
 * - `table.request(row)` → `{ bytes, state }`: a request for `row` with fresh randomness; `state` holds its secret
 *   and decodes only an answer that carries these bytes' SHA-256.
 * - `table.decode(state, answer)` → the row's `cols` cells. It frees the state whatever happens: a state decodes
 *   once.
 * - `state.free()`, `table.free()`: release their memory in the module (idempotent; freeing a table frees its states).
 *   A state holds its request's secret in the module until it is freed, so a request whose answer never comes is freed
 *   by the caller (or with its table).
 *
 * Decoding checks that an answer names the table's setup and this request; nothing authenticates its body or the
 * masks' contents, so a forged body, or masks of another table of the same setup, decode with no error to other cells.
 * The cells are unauthenticated until the caller checks them (`docs/private-sync/ipir-sp/wasm-client.md`, "What
 * decoding checks").
 *
 * The module's one import, `env.fill_random`, is answered from `crypto.getRandomValues` unless the options give
 * another source (tests only). A refusal, by this layer or by the module, throws an {@link IpirClientError} and leaves
 * the instance usable. A trap in the module (a panic aborts) or a random source that throws leaves the instance
 * unusable: every later call throws, and a new instance must be made.
 */

import { masksBytes, requestBytes, responseBytes, shapeProblem } from "./sizes.js";
import { IPIR_CLIENT_WASM_SHA256 } from "./wasm-digest.js";

export { IPIR_CLIENT_WASM_SHA256 };

/** Fills `target` with random bytes. */
export type RandomSource = (target: Uint8Array) => void;

/** How an instance is made. */
export interface IpirClientOptions {
  /**
   * The SHA-256 the bytes must have, in hex; by default the committed WebAssembly's, {@link IPIR_CLIENT_WASM_SHA256}.
   * `false` skips the check: for a compiled `WebAssembly.Module`, whose bytes the caller checked, and for tests.
   */
  readonly sha256?: string | false;
  /** Where the module's randomness comes from. By default `crypto.getRandomValues`. For tests only. */
  readonly random?: RandomSource;
}

/** A table a wallet reads: its shape and its published masks. */
export interface IpirTable {
  readonly rows: number;
  readonly cols: number;
  /** The table's published masks, `masksBytes(cols)` bytes. */
  readonly masks: Uint8Array;
}

/** A request: the bytes to send, and the state that decodes their answer. */
export interface IpirRequest {
  readonly bytes: Uint8Array;
  readonly state: IpirRequestState;
}

/** The private state of one request (its secret, inside the module). Opaque. */
export interface IpirRequestState {
  /** Whether it was freed: by itself, by a decode, or with its table client. */
  readonly freed: boolean;
  /** Releases it in the module. Idempotent. */
  free(): void;
}

/** A call this layer or the module refused. The instance stays usable. */
export class IpirClientError extends Error {
  override readonly name = "IpirClientError";
}

/** The module's exports (`docs/private-sync/ipir-sp/wasm-client.md`). */
export interface IpirClientExports {
  readonly memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  request_bytes(rows: number): number;
  response_bytes(cols: number): number;
  masks_bytes(cols: number): number;
  client_new(rows: number, cols: number, masks: number, masksLen: number): number;
  client_free(client: number): void;
  request_new(client: number, row: number, out: number, outLen: number): number;
  request_free(state: number): void;
  decode(client: number, state: number, answer: number, answerLen: number, out: number, outLen: number): number;
  error_ptr(): number;
  error_len(): number;
}

/**
 * What the toolchain exports besides `memory` and {@link IPIR_CLIENT_FUNCTIONS}, which nothing here calls: the two
 * `getrandom` versions' entries to the module's draw (linked by these names) and two linker globals. A module that
 * exports anything else is refused.
 */
export const IPIR_CLIENT_TOOLCHAIN_EXPORTS = [
  "__getrandom_custom",
  "__getrandom_v03_custom",
  "__data_end",
  "__heap_base",
] as const;

/** The functions the module must export. */
export const IPIR_CLIENT_FUNCTIONS = [
  "alloc",
  "dealloc",
  "request_bytes",
  "response_bytes",
  "masks_bytes",
  "client_new",
  "client_free",
  "request_new",
  "request_free",
  "decode",
  "error_ptr",
  "error_len",
] as const;

/** `crypto.getRandomValues` fills at most 65,536 bytes a call. */
const RANDOM_CHUNK = 65_536;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Copies the bytes into a buffer of their own, which `WebAssembly` and `crypto.subtle` take as they are. */
function ownBytes(source: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  return source instanceof ArrayBuffer ? new Uint8Array(source.slice(0)) : Uint8Array.from(source);
}

/** The default random source: the platform's `crypto.getRandomValues`, in chunks it accepts. */
function platformRandom(): RandomSource {
  const random = globalThis.crypto;
  if (typeof random?.getRandomValues !== "function") {
    throw new IpirClientError("the IPIR+SP client needs crypto.getRandomValues, which this platform does not provide");
  }
  return (target) => {
    for (let at = 0; at < target.length; at += RANDOM_CHUNK) {
      random.getRandomValues(target.subarray(at, at + RANDOM_CHUNK));
    }
  };
}

/**
 * Makes an instance of the client's WebAssembly from its bytes, refused unless they have the expected SHA-256 (by
 * default the committed WebAssembly's), or from a module already compiled, with `sha256: false`: its bytes are the
 * caller's to check.
 */
export async function instantiateIpirClient(
  wasm: Uint8Array | ArrayBuffer | WebAssembly.Module,
  options: IpirClientOptions = {},
): Promise<IpirClient> {
  const expected = options.sha256 ?? IPIR_CLIENT_WASM_SHA256;
  const random = options.random ?? platformRandom();
  let module: WebAssembly.Module;
  if (wasm instanceof WebAssembly.Module) {
    if (expected !== false) {
      throw new IpirClientError(
        "a digest is checked on the WebAssembly's bytes, not on a compiled module: check its bytes and pass " +
          "sha256: false",
      );
    }
    module = wasm;
  } else {
    const bytes = ownBytes(wasm);
    if (expected !== false) {
      const subtle = globalThis.crypto?.subtle;
      if (typeof subtle?.digest !== "function") {
        throw new IpirClientError(
          "the IPIR+SP client checks its WebAssembly's SHA-256 with crypto.subtle, which this platform does not " +
            "provide (a page not served over HTTPS); check the bytes another way and pass sha256: false",
        );
      }
      const digest = hex(new Uint8Array(await subtle.digest("SHA-256", bytes)));
      if (digest !== expected.toLowerCase()) {
        throw new IpirClientError(`the IPIR+SP client's WebAssembly has SHA-256 ${digest}, not ${expected}`);
      }
    }
    module = await WebAssembly.compile(bytes);
  }
  const imports = WebAssembly.Module.imports(module);
  const only = imports[0];
  if (imports.length !== 1 || only?.module !== "env" || only.name !== "fill_random" || only.kind !== "function") {
    const list = imports.map((i) => `${i.module}.${i.name} (${i.kind})`).join(", ");
    throw new IpirClientError(`the IPIR+SP client's WebAssembly must import only env.fill_random; it imports: ${list}`);
  }
  const exported = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
  const required: readonly string[] = ["memory", ...IPIR_CLIENT_FUNCTIONS];
  const missing = required.filter((name) => !exported.has(name));
  if (missing.length > 0) {
    throw new IpirClientError(`the IPIR+SP client's WebAssembly does not export ${missing.join(", ")}`);
  }
  const known = new Set<string>([...required, ...IPIR_CLIENT_TOOLCHAIN_EXPORTS]);
  const unknown = [...exported].filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new IpirClientError(
      `the IPIR+SP client's WebAssembly exports what this client does not know: ${unknown.join(", ")}`,
    );
  }
  let exports: IpirClientExports | undefined;
  const fill_random = (ptr: number, len: number): void => {
    // The module has no start function, so it draws only from inside an export, once `exports` is set.
    random(new Uint8Array(exports!.memory.buffer, ptr >>> 0, len >>> 0));
  };
  const instance = await WebAssembly.instantiate(module, { env: { fill_random } });
  exports = instance.exports as unknown as IpirClientExports;
  return new IpirClient(new IpirInstance(exports));
}

/**
 * One instance of the module, shared by an {@link IpirClient} and its table clients. Internal: made by
 * {@link instantiateIpirClient}.
 */
export class IpirInstance {
  readonly w: IpirClientExports;
  #broken: string | undefined;

  constructor(exports: IpirClientExports) {
    this.w = exports;
  }

  /** Whether an earlier call left the instance unusable. */
  get broken(): boolean {
    return this.#broken !== undefined;
  }

  /**
   * Runs one call into the module. A refusal passes through; anything else (a trap, a throwing random source) leaves
   * the instance refusing every later call.
   */
  call<T>(body: () => T): T {
    if (this.#broken !== undefined) {
      throw new Error(`this IPIR+SP client can no longer be used: an earlier call failed (${this.#broken})`);
    }
    try {
      return body();
    } catch (error) {
      if (error instanceof IpirClientError) throw error;
      this.#broken = error instanceof Error ? error.message : String(error);
      throw new Error(`the IPIR+SP client's WebAssembly failed (${this.#broken}); make a new instance`, {
        cause: error,
      });
    }
  }

  /** The module's message for its last refusal, as an error. */
  refusal(what: string): IpirClientError {
    const bytes = new Uint8Array(this.w.memory.buffer, this.w.error_ptr() >>> 0, this.w.error_len() >>> 0);
    return new IpirClientError(`${what}: ${new TextDecoder().decode(bytes)}`);
  }

  /** Runs `body` with blocks of the given sizes reserved in the module, released after it returns or is refused. */
  with<T>(sizes: readonly number[], body: (ptrs: readonly number[]) => T): T {
    return this.call(() => {
      const ptrs: number[] = [];
      let release = false;
      try {
        for (const size of sizes) {
          const ptr = this.w.alloc(size) >>> 0;
          if (ptr === 0) throw this.refusal("cannot reserve memory in the IPIR+SP client");
          ptrs.push(ptr);
        }
        const result = body(ptrs);
        release = true;
        return result;
      } catch (error) {
        release = error instanceof IpirClientError;
        throw error;
      } finally {
        // After a trap the module's state is unknown, and its memory is not touched again.
        if (release) ptrs.forEach((ptr, i) => this.w.dealloc(ptr, sizes[i]!));
      }
    });
  }
}

/** One instance of the client's WebAssembly. */
export class IpirClient {
  readonly #instance: IpirInstance;

  /** Use {@link instantiateIpirClient}. */
  constructor(instance: IpirInstance) {
    this.#instance = instance;
  }

  /** Opens a table: expands its setup from its shape and loads its published masks. */
  client(table: IpirTable): IpirTableClient {
    return new IpirTableClient(this.#instance, table);
  }

  /** The module's own lengths for a shape: 0 for a row or column count it refuses. */
  sizes(rows: number, cols: number): { requestBytes: number; responseBytes: number; masksBytes: number } {
    const w = this.#instance.w;
    return this.#instance.call(() => ({
      requestBytes: w.request_bytes(rows >>> 0),
      responseBytes: w.response_bytes(cols >>> 0),
      masksBytes: w.masks_bytes(cols >>> 0),
    }));
  }
}

/** A request state's handle in the module, and the table client that made it. */
interface Slot {
  handle: number;
  readonly table: IpirTableClient;
}

/** The handle behind each request state this layer gave out. */
const slots = new WeakMap<IpirRequestState, Slot>();

/** A wallet's client of one table. */
export class IpirTableClient {
  readonly rows: number;
  readonly cols: number;
  readonly #instance: IpirInstance;
  readonly #slots = new Set<Slot>();
  #handle: number;

  /** Use {@link IpirClient.client}. */
  constructor(instance: IpirInstance, table: IpirTable) {
    const { rows, cols, masks } = table;
    const problem = shapeProblem(rows, cols);
    if (problem !== undefined) throw new IpirClientError(problem);
    if (masks.length !== masksBytes(cols)) {
      throw new IpirClientError(`the masks of a ${rows} × ${cols} table are ${masksBytes(cols)} bytes, got ${masks.length}`);
    }
    this.rows = rows;
    this.cols = cols;
    this.#instance = instance;
    const w = instance.w;
    this.#handle = instance.with([masks.length], ([at]) => {
      new Uint8Array(w.memory.buffer).set(masks, at!);
      const handle = w.client_new(rows, cols, at!, masks.length) >>> 0;
      if (handle === 0) throw instance.refusal("cannot open the IPIR+SP table");
      return handle;
    });
  }

  /** Bytes of one request to this table. */
  get requestBytes(): number {
    return requestBytes(this.rows);
  }

  /** Bytes of one answer from this table. */
  get responseBytes(): number {
    return responseBytes(this.cols);
  }

  /**
   * Makes a request for `row` with fresh randomness. A row outside the table is refused with a message that gives the
   * table's rows and not the row, the one value a request hides.
   */
  request(row: number): IpirRequest {
    const handle = this.#live();
    if (!Number.isSafeInteger(row) || row < 0 || row >= this.rows) {
      throw new IpirClientError(`the row asked for is outside a table of ${this.rows} rows`);
    }
    const w = this.#instance.w;
    const length = this.requestBytes;
    const { state, bytes } = this.#instance.with([length], ([out]) => {
      const state = w.request_new(handle, row, out!, length) >>> 0;
      if (state === 0) throw this.#instance.refusal("cannot make an IPIR+SP request");
      return { state, bytes: new Uint8Array(w.memory.buffer, out!, length).slice() };
    });
    const slot: Slot = { handle: state, table: this };
    this.#slots.add(slot);
    const requestState: IpirRequestState = {
      get freed() {
        return slot.handle === 0;
      },
      free: () => this.#release(slot),
    };
    slots.set(requestState, slot);
    return { bytes, state: requestState };
  }

  /**
   * Decodes the answer to `state`'s request into the row's `cols` cells, and frees the state, whether it decodes, is
   * refused or fails: its secret is gone after one decode. It refuses an answer of another length, one that names
   * another setup or carries another request's SHA-256, and a state of another table client. Nothing authenticates the
   * answer's body or the masks' contents: a forged body, or masks of another table of the same setup, decode with no
   * error to other cells, so the cells are unauthenticated until the caller checks them (a path against the manifest's
   * root, a record against what the wallet knows). An application must not expose secret-dependent response-validation
   * behaviour to a malicious server.
   */
  decode(state: IpirRequestState, answer: Uint8Array): Uint16Array {
    const handle = this.#live();
    const slot = slots.get(state);
    if (slot === undefined || slot.table !== this) {
      throw new IpirClientError("this request state was not made by this table client");
    }
    if (slot.handle === 0) throw new IpirClientError("this request state was freed");
    try {
      if (answer.length !== this.responseBytes) {
        throw new IpirClientError(`an answer from this table is ${this.responseBytes} bytes, got ${answer.length}`);
      }
      const w = this.#instance.w;
      const outLen = 2 * this.cols;
      return this.#instance.with([answer.length, outLen], ([at, out]) => {
        new Uint8Array(w.memory.buffer).set(answer, at!);
        if (w.decode(handle, slot.handle, at!, answer.length, out!, outLen) !== 0) {
          throw this.#instance.refusal("cannot decode the IPIR+SP answer");
        }
        const view = new DataView(w.memory.buffer, out!, outLen);
        const cells = new Uint16Array(this.cols);
        for (let i = 0; i < cells.length; i++) cells[i] = view.getUint16(2 * i, true);
        return cells;
      });
    } finally {
      this.#release(slot);
    }
  }

  /** Releases the table client and every request state it made. Idempotent. */
  free(): void {
    if (this.#handle === 0) return;
    const freed = this.#handle;
    this.#handle = 0;
    for (const slot of this.#slots) slot.handle = 0;
    this.#slots.clear();
    this.#instance.call(() => this.#instance.w.client_free(freed));
  }

  #live(): number {
    if (this.#handle === 0) throw new IpirClientError("this IPIR+SP table client was freed");
    return this.#handle;
  }

  /**
   * Frees a request state of this table client. The module frees a state itself when it decodes it, and ignores a
   * handle it does not hold; after a trap the module is not called again, and the secret goes with the instance.
   */
  #release(slot: Slot): void {
    if (slot.handle === 0) return;
    const freed = slot.handle;
    slot.handle = 0;
    this.#slots.delete(slot);
    if (!this.#instance.broken) this.#instance.call(() => this.#instance.w.request_free(freed));
  }
}

