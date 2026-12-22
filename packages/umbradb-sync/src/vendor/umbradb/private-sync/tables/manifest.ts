/**
 * The manifest: one JSON document per sync module per height, holding only what a wallet cannot compute. Everything
 * else follows from it by the rules of `./derive.ts`, which the server and a wallet both run.
 *
 * - **Described once, as data.** `MANIFEST_NAMES` gives each name of each sync module, its fields and its file and
 *   table sizes. The parser, the writer and the derivation rules read it; nothing else lists the names or fields.
 * - **Minimal.** A field that does not apply to a name is absent, never null, and an absent name (a submodule that
 *   did not start) is not in the document.
 * - **Canonical for given values.** The writer gives one writing for one set of values, in whatever order they come:
 *   the keys in a fixed order (the top level, then the names in the module's order, then each name's fields in
 *   `NAME_FIELDS` order), compact JSON with no final newline, integers as JSON numbers (safe integers only), hashes,
 *   roots and etags as 64 lower-case hex digits, `blockTime` as `YYYY-MM-DDTHH:MM:SSZ`, and the Dust parameters as
 *   decimal strings, since they are 64-bit. Two servers at one height hold the same values, and so write the same
 *   bytes, only when they built their tables at the same record counts with the same chunk (the shapes follow each
 *   server's build history: `./capacity.ts`) and their windows start at the same height.
 * - **Strict.** The parser refuses an unknown `format` or key, a profile this code does not implement, a missing or
 *   mistyped field, a field the name must not have, and values that contradict each other (a shape the profile does
 *   not admit, a group table wider than 8 column blocks, columns that cannot hold the records, `changed` of the wrong
 *   length, a name without the name its count comes from). `cols` is the columns served; a larger `cols` than the
 *   records need is accepted, up to the width a table of the name may have. It also refuses what a wallet could not
 *   compute with exactly or at all: more tables than a call has requests (`profile.callRequests`: each table gets at
 *   least one), and a file longer than 2^53 − 1 bytes. A text with a key written twice in one object is refused too:
 *   JSON parsers differ on which value it holds. White space and key order are free.
 * - **The nullifier file.** `nullifiers` holds each nullifier's first 7 bytes, in chain order. A wallet compares them
 *   with its coins' nullifiers to learn a spend, so the nullifier table is not read at a sync: only when a wallet
 *   shows where a coin was spent, the records at every position its coin's nullifier matched (record i for entry i).
 * - **A table not served.** A name whose table the server stopped serving (no layout of the tables a call takes holds
 *   its records) keeps its file: its entry then has its file's fields only, the table's ({@link TABLE_FIELDS}) absent
 *   together. A name is otherwise whole or absent.
 */

import { z } from "zod";

import { fullGroups, groupCount, recordsInTable } from "./placement.js";
import { IPIR_SP_1, isShape, type Profile } from "./profile.js";
import { colsFor, GROUP_TABLE_MAX_BLOCKS, maxColsFor, recordGeometry } from "./shape.js";
import { namedTable, type NamedTable } from "./capacity.js";

/** The manifest format this code reads and writes. It also fixes groups of 256 leaves and the record layouts. */
export const MANIFEST_FORMAT = 1;

/** Entries a chunk of the Dust spend file holds, fixed by the format. */
export const SPEND_CHUNK_ENTRIES = 4096;

/** The two sync modules. */
export type SyncModule = "mod-shielded" | "mod-dust";

/** Every field a name may have, in the canonical order. */
export const NAME_FIELDS = [
  "fileBytes",
  "chunkEntries",
  "tableBytes",
  "entries",
  "leaves",
  "tables",
  "rows",
  "cols",
  "root",
  "openRoot",
  "changed",
  "etag",
] as const;

/** A field of a name. */
export type NameField = (typeof NAME_FIELDS)[number];

/** What the manifest holds for one name of one sync module, and what its file and table are. */
export interface NameDescription {
  readonly module: SyncModule;
  readonly name: string;
  /** Its fields, in the canonical order; each is required. */
  readonly fields: readonly NameField[];
  /** Bytes of one entry of `file/<name>`, when its entries have a fixed size. */
  readonly fileBytes?: number;
  /** Entries per chunk, for the Dust spend file (its entries vary in size). */
  readonly chunkEntries?: number;
  /** Bytes of one record of `query/<name>`, when the name has a table. */
  readonly tableBytes?: number;
  /** For a group table: the name and field that give its tree's size. */
  readonly tree?: { readonly name: string; readonly field: "entries" | "leaves" };
  /**
   * For a name with a table, when a wallet queries it: `sync`, at a sync, so it keeps the masks of every block served
   * current; `spend`, needed only to spend and read at a time of the wallet's own, not as part of a sync, while it
   * keeps the masks of every block served current at each sync as for `sync`; `history`, only to show where a coin was
   * spent, downloading then the masks of every block served at the height it reads, and none at a sync.
   */
  readonly readAt?: "sync" | "spend" | "history";
  /** What `file/<name>` holds, for the client document. */
  readonly file: string;
  /** What a record's key is, when the name has a table. */
  readonly key?: string;
}

/**
 * The fields of a name's table: present together, or absent together when the table is not served and the name keeps
 * its file alone.
 */
export const TABLE_FIELDS: readonly NameField[] = Object.freeze(["tableBytes", "tables", "rows", "cols", "changed"]);

const RECORD_TABLE: readonly NameField[] = ["fileBytes", "tableBytes", "entries", "tables", "rows", "cols"];
const GROUP_TABLE: readonly NameField[] = ["fileBytes", "tableBytes", "tables", "rows", "cols", "root", "openRoot"];

/**
 * The names of both sync modules, in each module's canonical order. Which names carry `changed` (the tables whose
 * records change in place; per table and column block, the last height any cell of the block changed) is their
 * `fields`: adding it to a name is that entry.
 */
export const MANIFEST_NAMES: readonly NameDescription[] = Object.freeze([
  {
    module: "mod-shielded",
    name: "commitments",
    fields: [...RECORD_TABLE, "etag"],
    fileBytes: 36,
    tableBytes: 98,
    readAt: "sync",
    file: "One entry per shielded output, in tree order: the ciphertext's point and 4 bytes of element 0",
    key: "The tree position",
  },
  {
    module: "mod-shielded",
    name: "nullifiers",
    fields: [...RECORD_TABLE, "etag"],
    fileBytes: 7,
    tableBytes: 33,
    readAt: "history",
    file: "The first 7 bytes of each shielded nullifier, in chain order",
    key: "The entry's position in `file/nullifiers`",
  },
  {
    module: "mod-shielded",
    name: "paths",
    fields: [...GROUP_TABLE, "etag"],
    fileBytes: 32,
    tableBytes: 8192,
    readAt: "spend",
    tree: { name: "commitments", field: "entries" },
    file: "The root of each full group of 256 commitments of the shielded tree",
    key: "The group, ⌊position / 256⌋",
  },
  {
    module: "mod-shielded",
    name: "date-map",
    fields: ["entries", "etag"],
    file: "The date map: a start time and one pair of positions a day",
  },
  {
    module: "mod-dust",
    name: "spends",
    fields: ["chunkEntries", "entries", "etag"],
    chunkEntries: SPEND_CHUNK_ENTRIES,
    file: "The Dust spend file: compressed chunks of 4,096 entries (its index is `spends-chunks`)",
  },
  {
    module: "mod-dust",
    name: "paths",
    fields: ["fileBytes", "tableBytes", "leaves", "tables", "rows", "cols", "root", "openRoot", "etag"],
    fileBytes: 32,
    tableBytes: 8192,
    readAt: "sync",
    tree: { name: "paths", field: "leaves" },
    file: "The root of each full group of 256 commitments of the Dust commitment tree",
    key: "The group, ⌊position / 256⌋",
  },
  {
    module: "mod-dust",
    name: "first-coins",
    fields: [...RECORD_TABLE, "changed", "etag"],
    fileBytes: 4,
    tableBytes: 64,
    readAt: "sync",
    file: "The first-coins map: 4 bytes per first coin (the start of its owner's Dust public key)",
    key: "The map index (the generation index)",
  },
  {
    module: "mod-dust",
    name: "first-coins-changes",
    fields: ["fileBytes", "entries", "etag"],
    fileBytes: 8,
    file: "The first-coins change log: each first-coin record changed in place, its index and new spent time",
  },
  {
    module: "mod-dust",
    name: "generation-paths",
    fields: [...GROUP_TABLE, "changed", "etag"],
    fileBytes: 32,
    tableBytes: 8192,
    readAt: "sync",
    tree: { name: "first-coins", field: "entries" },
    file: "The root of each full group of 256 leaves of the generation tree (changed in place)",
    key: "The group of the generation index",
  },
  {
    module: "mod-dust",
    name: "date-map",
    fields: ["entries", "etag"],
    file: "The date map: a start time and one pair of positions a day",
  },
] satisfies NameDescription[]);

/** The names of a sync module, in its canonical order. */
export function manifestNames(module: SyncModule): readonly NameDescription[] {
  return MANIFEST_NAMES.filter((d) => d.module === module);
}

/** The description of a name of a module; throws for a name the module does not have. */
export function describeName(module: SyncModule, name: string): NameDescription {
  const found = MANIFEST_NAMES.find((d) => d.module === module && d.name === name);
  if (found === undefined) throw new RangeError(`${module} has no name ${name}`);
  return found;
}

/** The table of a described name (its record size, layout and default chunk), or `undefined` for a file alone. */
export function tableOfName(description: NameDescription): NamedTable | undefined {
  return description.tableBytes === undefined ? undefined : namedTable(description.module, description.name);
}

/**
 * Whether the manifest serves `name`'s table at its height: the name is present, has a table, and its entry holds the
 * table's fields (a name whose table is not served holds its file's alone).
 */
export function servesTable(manifest: Manifest, name: string): boolean {
  const entry = manifest.names[name];
  return entry !== undefined && servesTableIn(describeName(manifest.module, name), entry as unknown as Record<string, unknown>);
}

/** The Dust parameters in force at the height, as decimal strings (each a 64-bit unsigned integer). */
export interface DustParameters {
  readonly nightDustRatio: string;
  readonly generationDecayRate: string;
  readonly dustGracePeriodSeconds: string;
}

/**
 * What the manifest holds for one name: the fields its description gives, each present, but the table's when the
 * table is not served ({@link TABLE_FIELDS}).
 */
export interface NameEntry {
  readonly fileBytes?: number;
  readonly chunkEntries?: number;
  readonly tableBytes?: number;
  readonly entries?: number;
  readonly leaves?: number;
  readonly tables?: number;
  readonly rows?: number;
  readonly cols?: number;
  readonly root?: string;
  readonly openRoot?: string;
  /**
   * Per table, per served column block (`cols / ring` of them), the last height at which any cell of the block changed:
   * a record appended to it or one changed in place. A block no record has written yet carries the height its unit was
   * first served. A wallet reads again the blocks whose height is above its copy's, and every block of a unit new to it
   * whatever its height (`changesSince`).
   */
  readonly changed?: readonly (readonly number[])[];
  /**
   * The file's `etag`, as the file route sends it: SHA-256 over the chain's genesis, the ledger era (`eraFirstHeight`,
   * 0 when absent), the module, the name and the SHA-256 of the file's bytes (`docs/private-sync/common/public-files.md`).
   */
  readonly etag: string;
}

/** A sync module's manifest at one height. */
export interface Manifest {
  /** The module whose route served it; the JSON does not repeat it. */
  readonly module: SyncModule;
  readonly format: number;
  readonly genesis: string;
  readonly height: number;
  readonly blockHash: string;
  readonly blockTime: string;
  readonly oldestHeight: number;
  readonly globalTtl: number;
  /** Dust only: the first height of the ledger era served. */
  readonly eraFirstHeight?: number;
  /** Dust only. */
  readonly parameters?: DustParameters;
  readonly profile: Profile;
  /** The names present, by name. */
  readonly names: Readonly<Record<string, NameEntry>>;
}

/** A manifest the parser or the writer refuses, with every problem found as `path: problem`. */
export class ManifestError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`invalid manifest: ${issues.join("; ")}`);
    this.name = "ManifestError";
    this.issues = issues;
  }
}

const TOP_FIELDS = ["format", "genesis", "height", "blockHash", "blockTime", "oldestHeight", "globalTtl", "eraFirstHeight", "parameters", "profile"] as const;
const PROFILE_FIELDS = ["name", "ring", "cellBytes", "maxRows", "maxCells", "callRequests"] as const;
const PARAMETER_FIELDS = ["nightDustRatio", "generationDecayRate", "dustGracePeriodSeconds"] as const;

const U64_MAX = (1n << 64n) - 1n;
const count = z.int().min(0);
const hex = z.string().regex(/^[0-9a-f]{64}$/, "64 lower-case hex digits");
const time = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, "YYYY-MM-DDTHH:MM:SSZ")
  .refine((s) => {
    const t = Date.parse(s);
    return Number.isFinite(t) && new Date(t).toISOString() === s.replace("Z", ".000Z");
  }, "a real time");
const u64 = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/, "a decimal integer")
  .refine((s) => s.length <= 20 && BigInt(s) <= U64_MAX, "at most 2^64 − 1");

function fieldSchema(description: NameDescription, field: NameField): z.ZodType {
  switch (field) {
    case "fileBytes":
      return z.literal(description.fileBytes!);
    case "chunkEntries":
      return z.literal(description.chunkEntries!);
    case "tableBytes":
      return z.literal(description.tableBytes!);
    case "tables":
      return z.int().min(1);
    case "root":
    case "openRoot":
    case "etag":
      return hex;
    case "changed":
      return z.array(z.array(count));
    default:
      return count;
  }
}

function moduleSchema(module: SyncModule): z.ZodType {
  const shape: Record<string, z.ZodType> = {
    format: z.literal(MANIFEST_FORMAT),
    genesis: hex,
    height: count,
    blockHash: hex,
    blockTime: time,
    oldestHeight: count,
    globalTtl: count,
    profile: z.strictObject({ name: z.string(), ring: count, cellBytes: count, maxRows: count, maxCells: count, callRequests: count }),
  };
  if (module === "mod-dust") {
    shape.eraFirstHeight = count;
    shape.parameters = z.strictObject({ nightDustRatio: u64, generationDecayRate: u64, dustGracePeriodSeconds: u64 });
  }
  for (const d of manifestNames(module)) {
    // A table's fields may be absent, together (`tableProblems`): the name then keeps its file alone.
    const field = (f: NameField): z.ZodType => (TABLE_FIELDS.includes(f) ? fieldSchema(d, f).optional() : fieldSchema(d, f));
    shape[d.name] = z.strictObject(Object.fromEntries(d.fields.map((f) => [f, field(f)]))).optional();
  }
  return z.strictObject(shape);
}

const SCHEMAS: Readonly<Record<SyncModule, z.ZodType>> = {
  "mod-shielded": moduleSchema("mod-shielded"),
  "mod-dust": moduleSchema("mod-dust"),
};

/** The size of the tree behind a group table, from the name its description points to; `undefined` when absent. */
function treeSizeIn(json: Record<string, any>, description: NameDescription): number | undefined {
  const tree = description.tree!;
  return json[tree.name]?.[tree.field];
}

/** The full groups of a group table's tree, its file's entries; `undefined` when the tree's size is absent. */
function fullGroupsIn(json: Record<string, any>, description: NameDescription): number | undefined {
  const size = treeSizeIn(json, description);
  return size === undefined ? undefined : fullGroups(size);
}

/**
 * Whether a name's entry serves its table: its table's fields are all present. Throws when only some are, which the
 * parser refuses first.
 */
function servesTableIn(description: NameDescription, entry: Record<string, unknown>): boolean {
  const fields = description.fields.filter((f) => TABLE_FIELDS.includes(f));
  const present = fields.filter((f) => entry[f] !== undefined);
  return fields.length > 0 && present.length === fields.length;
}

/** The problems of a name whose table's fields are neither all present nor all absent. */
function tableProblems(module: SyncModule, json: Record<string, any>): string[] {
  const problems: string[] = [];
  for (const d of manifestNames(module)) {
    const e = json[d.name];
    if (e === undefined) continue;
    const fields = d.fields.filter((f) => TABLE_FIELDS.includes(f));
    const absent = fields.filter((f) => e[f] === undefined);
    if (absent.length > 0 && absent.length < fields.length) {
      for (const f of absent) problems.push(`${d.name}.${f}: missing; a table's fields (${fields.join(", ")}) are present together or absent together`);
    }
  }
  return problems;
}

/** The problems of a structurally valid manifest's values: the checks that relate one field to another. */
function valueProblems(module: SyncModule, json: Record<string, any>, profile: Profile): string[] {
  const problems: string[] = tableProblems(module, json);
  if (problems.length > 0) return problems;
  if (json.oldestHeight > json.height) problems.push(`oldestHeight: ${json.oldestHeight} is above height ${json.height}`);
  if (module === "mod-dust" && json.eraFirstHeight > json.height) {
    problems.push(`eraFirstHeight: ${json.eraFirstHeight} is above height ${json.height}`);
  }
  for (const d of manifestNames(module)) {
    const e = json[d.name];
    if (e === undefined || d.fileBytes === undefined) continue;
    // Every byte of a file is addressed exactly: its length must be a safe integer.
    const entries = d.tree !== undefined ? fullGroupsIn(json, d) : e.entries;
    if (entries !== undefined && !Number.isSafeInteger(entries * d.fileBytes)) {
      problems.push(`${d.name}: ${entries} entries of ${d.fileBytes} bytes pass 2^53 − 1 bytes`);
    }
  }
  for (const d of manifestNames(module)) {
    const e = json[d.name];
    const table = tableOfName(d);
    if (e === undefined || table === undefined || !servesTableIn(d, e)) continue;
    // A call sends ⌈callRequests / N⌉ requests to each of the N tables: more tables than requests would leave one
    // without any, and a call's length is bounded only through N.
    if (e.tables > profile.callRequests) {
      problems.push(`${d.name}.tables: ${e.tables} tables are more than the ${profile.callRequests} requests of a call`);
      continue;
    }
    const shape = { rows: e.rows, cols: e.cols };
    if (!isShape(profile, shape)) {
      problems.push(`${d.name}: ${e.rows} × ${e.cols} is not a table of ${profile.name} (multiples of ${profile.ring}, at most ${profile.maxRows} rows and ${profile.maxCells} cells)`);
      continue;
    }
    const g = recordGeometry(profile, table.recordBytes);
    const unitCols = g.blocksPerRecord * profile.ring;
    if (e.cols % unitCols !== 0) problems.push(`${d.name}.cols: ${e.cols} is not whole units of ${unitCols} columns`);
    let records: number | undefined = e.entries;
    if (table.layout === "groups") {
      const maxCols = maxColsFor(profile, g);
      if (e.cols > maxCols) problems.push(`${d.name}.cols: ${e.cols} columns are more than a group table's ${maxCols} (${GROUP_TABLE_MAX_BLOCKS} column blocks)`);
      const size = treeSizeIn(json, d);
      if (size === undefined) problems.push(`${d.name}: its tree's size is ${d.tree!.name}.${d.tree!.field}, which the manifest does not have`);
      records = size === undefined ? undefined : groupCount(size);
    }
    if (records !== undefined) {
      const need = colsFor(profile, g, e.rows, recordsInTable(records, e.tables, 0));
      if (e.cols < need) problems.push(`${d.name}.cols: ${e.cols} columns do not hold ${records} records in ${e.tables} tables of ${e.rows} rows (${need} needed)`);
    }
    if (d.fields.includes("changed")) {
      const blocks = e.cols / profile.ring;
      if (e.changed.length !== e.tables) problems.push(`${d.name}.changed: ${e.changed.length} lists for ${e.tables} tables`);
      e.changed.forEach((heights: number[], k: number) => {
        if (heights.length !== blocks) problems.push(`${d.name}.changed[${k}]: ${heights.length} heights for ${blocks} column blocks`);
        if (heights.some((h) => h > json.height)) problems.push(`${d.name}.changed[${k}]: a height above ${json.height}`);
      });
    }
  }
  return problems;
}

function profileProblems(json: Record<string, any>, profiles: readonly Profile[]): { profile?: Profile; problems: string[] } {
  const given = json.profile;
  const profile = profiles.find((p) => p.name === given.name);
  if (profile === undefined) return { problems: [`profile.name: ${JSON.stringify(given.name)} is not a profile this client implements`] };
  const problems = PROFILE_FIELDS.filter((f) => f !== "name" && given[f] !== profile[f]).map(
    (f) => `profile.${f}: ${given[f]} is not ${profile[f]}, the value of ${profile.name}`,
  );
  return { profile, problems };
}

/** Checks a manifest's JSON value and returns it as a `Manifest`; throws a `ManifestError` naming every problem. */
function fromJson(module: SyncModule, value: unknown, profiles: readonly Profile[]): Manifest {
  const parsed = SCHEMAS[module].safeParse(value);
  if (!parsed.success) {
    throw new ManifestError(parsed.error.issues.map((i) => `${i.path.length === 0 ? "(manifest)" : i.path.join(".")}: ${i.message}`));
  }
  const json = parsed.data as Record<string, any>;
  const { profile, problems } = profileProblems(json, profiles);
  if (profile !== undefined) problems.push(...valueProblems(module, json, profile));
  if (problems.length > 0) throw new ManifestError(problems);
  const names: Record<string, NameEntry> = {};
  for (const d of manifestNames(module)) if (json[d.name] !== undefined) names[d.name] = json[d.name];
  return {
    module,
    format: json.format,
    genesis: json.genesis,
    height: json.height,
    blockHash: json.blockHash,
    blockTime: json.blockTime,
    oldestHeight: json.oldestHeight,
    globalTtl: json.globalTtl,
    ...(module === "mod-dust" ? { eraFirstHeight: json.eraFirstHeight, parameters: json.parameters } : {}),
    profile: profile!,
    names,
  };
}

/** A string or a bracket of a JSON text; matched from the start, the strings are whole and nothing else holds a quote. */
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\]]/g;
/** What follows a key: white space, then a colon. */
const KEY_END = /\s*:/y;

/**
 * The keys written more than once in one object of the valid JSON text `text`, each as its path (`commitments.entries`).
 * JSON.parse keeps the last value of such a key and other parsers may keep the first or refuse, so a manifest that
 * has one means different things to different clients.
 */
function keysWrittenTwice(text: string): string[] {
  const found: string[] = [];
  const open: { readonly object: boolean; readonly path: string; readonly keys: Set<string>; last: string }[] = [];
  for (const { 0: token, index } of text.matchAll(JSON_TOKEN)) {
    const top = open.at(-1);
    if (token === "{" || token === "[") {
      open.push({ object: token === "{", path: top === undefined ? "" : top.object ? top.last : top.path, keys: new Set(), last: "" });
    } else if (token === "}" || token === "]") {
      open.pop();
    } else if (top?.object) {
      KEY_END.lastIndex = index + token.length;
      if (!KEY_END.test(text)) continue;
      const key = JSON.parse(token) as string;
      top.last = top.path === "" ? key : `${top.path}.${key}`;
      if (top.keys.has(key)) found.push(top.last);
      top.keys.add(key);
    }
  }
  return found;
}

/**
 * Reads the manifest of `module` from its JSON text (or an already-parsed JSON value). Refuses, with a
 * `ManifestError`, anything but a manifest of this format, of one of `profiles`, with exactly its names' fields, and a
 * text with a key written twice in one object. White space and key order are free.
 */
export function parseManifest(module: SyncModule, input: string | unknown, profiles: readonly Profile[] = [IPIR_SP_1]): Manifest {
  let value = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch (error) {
      throw new ManifestError([`(manifest): not JSON: ${(error as Error).message}`]);
    }
    const twice = keysWrittenTwice(input);
    if (twice.length > 0) throw new ManifestError(twice.map((path) => `${path}: written twice in one object`));
  }
  return fromJson(module, value, profiles);
}

const ordered = (source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (source[k] !== undefined) out[k] = source[k];
  for (const k of Object.keys(source)) if (!(k in out) && source[k] !== undefined) out[k] = source[k];
  return out;
};

/** The manifest's JSON value with its keys in the canonical order (keys the format does not know go last). */
export function manifestJson(manifest: Manifest): Record<string, unknown> {
  const { module, names, profile, parameters, ...top } = manifest;
  const out = ordered({ ...top, parameters: parameters && ordered({ ...parameters }, PARAMETER_FIELDS) }, TOP_FIELDS);
  out.profile = Object.fromEntries(PROFILE_FIELDS.map((f) => [f, profile[f]]));
  const known = manifestNames(module).map((d) => d.name);
  for (const name of [...known, ...Object.keys(names).filter((n) => !known.includes(n))]) {
    const entry = names[name];
    if (entry !== undefined) out[name] = ordered({ ...entry }, NAME_FIELDS);
  }
  return out;
}

/**
 * The manifest's canonical bytes as text: compact JSON, keys in the canonical order, no final newline. Throws a
 * `ManifestError` for a manifest the parser would refuse, so a server never writes one.
 */
export function writeManifest(manifest: Manifest, profiles: readonly Profile[] = [IPIR_SP_1]): string {
  const json = manifestJson(manifest);
  fromJson(manifest.module, json, profiles);
  return JSON.stringify(json);
}
