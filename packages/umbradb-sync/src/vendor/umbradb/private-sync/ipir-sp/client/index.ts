/**
 * The wallet's IPIR+SP client: requests for one row of a table and the decoding of their answers, through the
 * client's WebAssembly. This entry uses web APIs only; Node's file reading is in `./node.ts`.
 */

export {
  instantiateIpirClient,
  IPIR_CLIENT_FUNCTIONS,
  IPIR_CLIENT_TOOLCHAIN_EXPORTS,
  IPIR_CLIENT_WASM_SHA256,
  IpirClient,
  IpirClientError,
  type IpirClientExports,
  type IpirClientOptions,
  IpirInstance,
  type IpirRequest,
  type IpirRequestState,
  type IpirTable,
  IpirTableClient,
  type RandomSource,
} from "./client.js";
export {
  colsProblem,
  HEADER_BYTES,
  KEY_BYTES,
  MASK_BITS,
  masksBytes,
  MAX_CELLS,
  MAX_COLS,
  MAX_ROWS,
  PROFILE_NAME,
  QUERY_BITS,
  RANDOMNESS_BYTES,
  requestBytes,
  RESPONSE_BITS,
  responseBytes,
  RING,
  ROW_COUNTS,
  rowsProblem,
  shapeProblem,
} from "./sizes.js";
