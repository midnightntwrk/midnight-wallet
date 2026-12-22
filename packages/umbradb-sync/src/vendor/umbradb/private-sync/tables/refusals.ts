/**
 * The refusals of a sync module's query and masks routes, as plain data a transport writes its own way. Each is a
 * standard HTTP status whose JSON body says where the latest setup data is: `{ code, message, latest, manifest }`,
 * `latest` the newest height served (null before the first) and `manifest` the route of that height's manifest with
 * the area's prefix (the latest-manifest route before the first height). `kind` is what another transport writes:
 * the core's `RouteError` kinds.
 *
 * A height is checked against the module's state in this order, the first that holds answering:
 *
 * | Order | Status | `code` | Kind | Header | When |
 * |---|---|---|---|---|---|
 * | 1 | 503 | `not-ready` | `unavailable` | `Retry-After` | No height published since the server started |
 * | 2 | 410 | `chain-changed` | `failed-precondition` | | The request names another genesis |
 * | 3 | 410 | `era-changed` | `failed-precondition` | | `mod-dust` only: the height is below the era's first |
 * | 4 | 410 | `height-gone` | `out-of-range` | | The height is below the window's oldest |
 * | 5 | 409 | `height-ahead` | `unavailable` | `Retry-After` | The height is above the latest |
 * | 6 | 404 | `not-found` | `not-found` | | A name, table or block the module does not serve at that height |
 * | 7 | 400 | `bad-call` | `invalid-argument` | | Counts or a body that are not a call at that height, or a request the scheme refuses |
 *
 * `not-found` is answered in the core's own envelope `{ "error": { "code", "message" } }`, as for a path no route has,
 * so its refusal has no body. A message never repeats what the request sent.
 *
 * A height's file route (`GET /<area>/<height>/file/<name>`) refuses its height the same way, then a name it does not
 * serve (`404`), then {@link FILE_CHANGED}: `410 file-changed`, a file rewritten since that height (`spends`,
 * `generation-paths`), whose bytes of it are no longer kept.
 */

import { checkCount } from "./profile.js";
import { type Manifest, type SyncModule } from "./manifest.js";
import { type CallLayout, MAX_CALL_TABLES } from "./call.js";
import { queryNames, tablesOf } from "./derive.js";

/** The refusals' codes. */
export type RouteRefusalCode = "not-ready" | "chain-changed" | "era-changed" | "height-gone" | "height-ahead" | "bad-call" | "not-found" | "file-changed";

/** The core's `RouteError` kind of each refusal: what a transport other than HTTP writes. */
export type RouteRefusalKind = "unavailable" | "failed-precondition" | "out-of-range" | "invalid-argument" | "not-found";

/** One refusal's status, kind and header, as data (the documents are written from it). */
export interface RouteRefusalRule {
  readonly code: RouteRefusalCode;
  readonly status: 400 | 404 | 409 | 410 | 503;
  readonly kind: RouteRefusalKind;
  /** The header it carries besides the core's: `retry-after`, or none. */
  readonly header?: "retry-after";
  /** Whether its body is the refusals' JSON body; `not-found` is answered in the core's envelope. */
  readonly body: boolean;
}

/** Every refusal, in the order a request is checked: the height's five, then what is not served, then the body. */
export const ROUTE_REFUSALS: readonly RouteRefusalRule[] = Object.freeze([
  { code: "not-ready", status: 503, kind: "unavailable", header: "retry-after", body: true },
  { code: "chain-changed", status: 410, kind: "failed-precondition", body: true },
  { code: "era-changed", status: 410, kind: "failed-precondition", body: true },
  { code: "height-gone", status: 410, kind: "out-of-range", body: true },
  { code: "height-ahead", status: 409, kind: "unavailable", header: "retry-after", body: true },
  { code: "not-found", status: 404, kind: "not-found", body: false },
  { code: "bad-call", status: 400, kind: "invalid-argument", body: true },
] satisfies RouteRefusalRule[]);

/** A height's file route's own refusal: the file was rewritten since the height, and its bytes of it are not kept. */
export const FILE_CHANGED: RouteRefusalRule = Object.freeze({ code: "file-changed", status: 410, kind: "out-of-range", body: true });

const ruleOf = (code: RouteRefusalCode): RouteRefusalRule => [...ROUTE_REFUSALS, FILE_CHANGED].find((rule) => rule.code === code)!;

/** The JSON body of a refusal. */
export interface RouteRefusalBody {
  readonly code: RouteRefusalCode;
  readonly message: string;
  /** The newest height served; null before the first height is published. */
  readonly latest: number | null;
  /** The route of the manifest to read, with the area's prefix. */
  readonly manifest: string;
}

/** A refusal: what an HTTP answer carries, and the kind another transport writes. */
export interface RouteRefusal {
  readonly status: RouteRefusalRule["status"];
  readonly code: RouteRefusalCode;
  readonly kind: RouteRefusalKind;
  readonly message: string;
  /** Headers besides the core's, names in lowercase: `retry-after` for `not-ready` and `height-ahead`. */
  readonly headers: Readonly<Record<string, string>>;
  /** The JSON body; absent for `not-found`, which the core answers in its own envelope. */
  readonly body?: RouteRefusalBody;
}

/** A refusal thrown: `resolveHeight` throws one, and a route turns its `refusal` into the core's error. */
export class RouteRefused extends Error {
  override readonly name = "RouteRefused";
  readonly refusal: RouteRefusal;
  constructor(refusal: RouteRefusal) {
    super(refusal.message);
    this.refusal = refusal;
  }
}

/**
 * What a sync module serves at one moment, taken once by a handler so an answer never mixes two publications: the
 * module, its genesis, the window of heights published since the server started (`oldest` to `latest`, both absent
 * before the first), the Dust era's first height, and each height's manifest and manifest route.
 */
export interface ServedState {
  readonly module: SyncModule;
  /** The chain's genesis hash: 64 lower-case hex digits. */
  readonly genesis: string;
  /** The newest height published; absent until the first height is published since a start. */
  readonly latest?: number;
  /** The oldest height of the window; absent with `latest`. */
  readonly oldest?: number;
  /** `mod-dust`: the first height of the ledger era served. */
  readonly eraFirstHeight?: number;
  /** The manifest of a height of the window; undefined for one outside it. */
  manifest(height: number): Manifest | undefined;
  /** The route of a height's manifest with the area's prefix (`/shielded/3605000/manifest`), or of the latest without one (`/shielded/manifest`). */
  manifestRoute(height?: number): string;
}

/** Whole seconds a client waits before asking again, sent as `Retry-After`. */
export interface RetryAfter {
  /** After `409 height-ahead`; 2 by default. */
  readonly heightAhead?: number;
  /** After `503 not-ready`; 5 by default. */
  readonly notReady?: number;
}

/** The `Retry-After` values when none are given. */
export const DEFAULT_RETRY_AFTER: Required<RetryAfter> = Object.freeze({ heightAhead: 2, notReady: 5 });

function retrySeconds(given: number | undefined, fallback: number, what: string): string {
  const seconds = given ?? fallback;
  checkCount(seconds, `the Retry-After of ${what}`);
  return String(seconds);
}

/** The newest height of a state that has one; a failure of the server otherwise. */
function latestOf(state: ServedState): number {
  if (state.latest === undefined) throw new Error(`${state.module} has no height published: only not-ready can be answered`);
  return state.latest;
}

function refusal(code: RouteRefusalCode, state: ServedState, message: string, headers: Record<string, string> = {}): RouteRefusal {
  const rule = ruleOf(code);
  const body = rule.body
    ? Object.freeze({
        code,
        message,
        latest: state.latest ?? null,
        manifest: state.latest === undefined ? state.manifestRoute() : state.manifestRoute(state.latest),
      })
    : undefined;
  return Object.freeze({
    status: rule.status,
    code,
    kind: rule.kind,
    message,
    headers: Object.freeze(headers),
    ...(body === undefined ? {} : { body }),
  });
}

/** `503 not-ready`: no height is published since the server started. */
export function notReady(state: ServedState, retry: RetryAfter = {}): RouteRefusal {
  const after = retrySeconds(retry.notReady, DEFAULT_RETRY_AFTER.notReady, "not-ready");
  return refusal("not-ready", state, "no height is published yet since the server started: ask again later", { "retry-after": after });
}

/** `410 chain-changed`: the request names another genesis than the server's chain. */
export function chainChanged(state: ServedState): RouteRefusal {
  const latest = latestOf(state);
  return refusal("chain-changed", state, `this server serves another chain: drop every file and sync again from the manifest of height ${latest}`);
}

/** `410 era-changed`: a `mod-dust` height below the first height of the ledger era served. */
export function eraChanged(state: ServedState): RouteRefusal {
  const latest = latestOf(state);
  return refusal(
    "era-changed",
    state,
    `the height is before the ledger era this server serves, which starts at ${state.eraFirstHeight}: drop the Dust files and sync again from the manifest of height ${latest}`,
  );
}

/** `410 height-gone`: the height is below the window's oldest. */
export function heightGone(state: ServedState): RouteRefusal {
  const latest = latestOf(state);
  return refusal("height-gone", state, `the height has left this server's window, ${state.oldest} to ${latest}: read the manifest of height ${latest} and ask again`);
}

/** `409 height-ahead`: the height is above the latest. */
export function heightAhead(state: ServedState, retry: RetryAfter = {}): RouteRefusal {
  const latest = latestOf(state);
  const after = retrySeconds(retry.heightAhead, DEFAULT_RETRY_AFTER.heightAhead, "height-ahead");
  return refusal("height-ahead", state, `the height is not served yet; the latest is ${latest}: ask again later`, { "retry-after": after });
}

/**
 * `400 bad-call`: a call that is not one of the name at the height, full or short (`layout`, the full call's, given:
 * the message states the height's calls, never what was sent), or one holding a request the scheme refuses.
 */
export function badCall(state: ServedState, layout?: CallLayout): RouteRefusal {
  const latest = latestOf(state);
  const tables = layout === undefined ? "" : `${layout.tables} table${layout.tables === 1 ? "" : "s"}`;
  const why =
    layout === undefined
      ? "a request of the call is not one the scheme answers at this height"
      : `the body is not a call of this name at this height: requests of ${layout.requestBytes} bytes, ${layout.requestsPerTable} to each of its ${tables} in the full call (${layout.requestsPerTable * layout.tables * layout.requestBytes} bytes), or in a short call as many as its counts name, from 0 to ${layout.requestsPerTable} a table and one at least`;
  return refusal("bad-call", state, `${why}; the latest height is ${latest}`);
}

/**
 * `410 file-changed`: a file rewritten since the height asked (`spends`, `generation-paths`), whose bytes of that height
 * are no longer kept. The wallet reads every file as of a newer height, `latest`.
 */
export function fileChanged(state: ServedState): RouteRefusal {
  const latest = latestOf(state);
  return refusal("file-changed", state, `this file was rewritten since that height, and its bytes of it are not kept: read every file as of height ${latest}`);
}

/** What a route does not serve at the height: a name with no table, a table, or a column block. */
export type NotServed = "name" | "table" | "block";

/** `404 not-found`, in the core's envelope: a name, table or block the module does not serve at the height. */
export function notFound(state: ServedState, what: NotServed): RouteRefusal {
  const message =
    what === "name"
      ? "this module serves no table of that name at this height"
      : what === "table"
        ? "that name has no such table at this height"
        : "that table serves no such column block at this height";
  return refusal("not-found", state, message);
}

/** What a request names of the state: its height, and its genesis when it sends one. */
export interface HeightAsked {
  readonly height: number;
  /**
   * 64 lower-case hex digits, the genesis the wallet's files are of. The query and masks routes require it; a route a
   * wallet reads before it knows the genesis (a height's manifest) asks without it.
   */
  readonly genesis?: string;
}

/**
 * The manifest of the height asked, or a {@link RouteRefused} with the first refusal that holds, in the order of the
 * module comment. A height inside the window with no manifest is a failure of the server (a plain `Error`).
 */
export function resolveHeight(state: ServedState, asked: HeightAsked, retry: RetryAfter = {}): Manifest {
  checkCount(asked.height, "a height");
  if (state.latest === undefined) throw new RouteRefused(notReady(state, retry));
  if (asked.genesis !== undefined && asked.genesis !== state.genesis) throw new RouteRefused(chainChanged(state));
  if (state.module === "mod-dust" && state.eraFirstHeight !== undefined && asked.height < state.eraFirstHeight) throw new RouteRefused(eraChanged(state));
  if (asked.height < (state.oldest ?? state.latest)) throw new RouteRefused(heightGone(state));
  if (asked.height > state.latest) throw new RouteRefused(heightAhead(state, retry));
  const manifest = state.manifest(asked.height);
  if (manifest === undefined || manifest.height !== asked.height || manifest.module !== state.module) {
    throw new Error(`${state.module} has no manifest of height ${asked.height}, inside its window ${state.oldest} to ${state.latest}`);
  }
  return manifest;
}

/** What `servedState` builds a state from. */
export interface ServedWindow {
  readonly module: SyncModule;
  readonly genesis: string;
  /** The routes' prefix, the area's (`/shielded`): its manifests are at `<prefix>/manifest` and `<prefix>/<height>/manifest`. */
  readonly prefix: string;
  /** The manifests of the window, one a height; none before the first height is published. */
  readonly manifests: readonly Manifest[];
  /** `mod-dust`: the era's first height; the latest manifest's `eraFirstHeight` when not given. */
  readonly eraFirstHeight?: number;
  /**
   * The most tables a name may be split into: the count the module's query route is declared for (its `maxTables`),
   * `MAX_CALL_TABLES` by default. A call to a name of more tables could be longer than the route's body limit.
   */
  readonly maxTables?: number;
}

/**
 * A frozen {@link ServedState} of the manifests of a window: `latest` and `oldest` their highest and lowest heights.
 * Throws a `RangeError` for a manifest of another module or genesis, two of one height, or one that splits a name
 * into more tables than `maxTables`: a module publishes only what its query route can take.
 */
export function servedState(window: ServedWindow): ServedState {
  const maxTables = window.maxTables ?? MAX_CALL_TABLES;
  checkCount(maxTables, "the most tables", 1);
  const byHeight = new Map<number, Manifest>();
  for (const m of window.manifests) {
    if (m.module !== window.module) throw new RangeError(`a manifest of ${m.module} is not one of ${window.module}`);
    if (m.genesis !== window.genesis) throw new RangeError(`the manifest of height ${m.height} is of another genesis`);
    if (byHeight.has(m.height)) throw new RangeError(`two manifests of height ${m.height}`);
    for (const name of queryNames(m)) {
      const { tables } = tablesOf(m, name);
      if (tables > maxTables) {
        throw new RangeError(`the manifest of height ${m.height} splits ${name} into ${tables} tables, more than the ${maxTables} its query route is declared for`);
      }
    }
    byHeight.set(m.height, m);
  }
  const heights = [...byHeight.keys()];
  const latest = heights.length === 0 ? undefined : Math.max(...heights);
  const oldest = heights.length === 0 ? undefined : Math.min(...heights);
  const era = window.eraFirstHeight ?? (latest === undefined ? undefined : byHeight.get(latest)!.eraFirstHeight);
  const prefix = window.prefix;
  return Object.freeze({
    module: window.module,
    genesis: window.genesis,
    ...(latest === undefined ? {} : { latest, oldest }),
    ...(window.module === "mod-dust" && era !== undefined ? { eraFirstHeight: era } : {}),
    manifest: (height: number) => byHeight.get(height),
    manifestRoute: (height?: number) => (height === undefined ? `${prefix}/manifest` : `${prefix}/${height}/manifest`),
  });
}
