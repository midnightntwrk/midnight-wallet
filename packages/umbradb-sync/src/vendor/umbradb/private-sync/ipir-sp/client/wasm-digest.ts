/**
 * The SHA-256 of the committed WebAssembly, `native/ipir-sp/wasm/ipir-sp-client.wasm`, compiled into the layer so that
 * a load checks the bytes against a value the caller's code carries, not one read from beside the file. Written by
 * `native/ipir-sp/build.sh wasm` with the file and its `.sha256`; `build.sh --check` compares all three.
 */
export const IPIR_CLIENT_WASM_SHA256 = "0811482a08ec20ac22c4cd82278709907151711fda45963bf8b9e4fc5bf81b3e";
