// This file is part of MIDNIGHT-WALLET-SDK.
// Copyright (C) Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
// http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
/**
 * What the private client gives: the wallet's shielded coins and Dust at one height, with what a ledger state is built
 * from. It knows the ledger and UmbraDB, and no SDK type. Pass results are plain data; positions, nonces and nullifiers
 * in them are the wallet's own and go to no log, hook or error text.
 */
import type { DustSecretKey, ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import type { Platform } from '../platform/platform.js';
import type { DustParameterValues } from '../umbradb/chain.js';
import type { Timing } from '../umbradb/timing.js';
import type { GenerationMessage, SyncArea, UmbraClient } from '../umbradb/types.js';

/** What a hook is told of one private call. It never says which rows, or how many, were the wallet's. */
export interface PrivateCallReport {
  readonly area: SyncArea;
  /** The table's name: `commitments`, `nullifiers`, `paths`, `first-coins` or `generation-paths`. */
  readonly table: string;
  readonly height: number;
  /** Requests sent, padding included: the same number at every pass. */
  readonly requests: number;
  readonly bytesUp: number;
  readonly bytesDown: number;
  readonly ms: number;
}

export interface PrivateClientContext {
  readonly platform: Platform;
  readonly client: UmbraClient;
  readonly timing: Timing;
  /** The chain's genesis hash, bare hex: a manifest of another is refused. */
  readonly genesis: string;
  readonly threads: number;
  /** Requests a private call sends to each table. Undefined for the full call; tests make it small. */
  readonly requestsPerTable?: number | undefined;
  readonly onPrivateCall?: ((call: PrivateCallReport) => void) | undefined;
  readonly onLog?: ((line: string) => void) | undefined;
}

/** A ledger tree of 2^32 positions, given so it can be built at its exact size. */
export interface TreeMaterial {
  /** Its first free position. */
  readonly size: number;
  /** Its root, 32 little-endian bytes in hex, as the manifest gives it. */
  readonly root: string;
  /** The root of the group of 256 that is still filling; zeros when there is none. */
  readonly openRoot: string;
  /** The full groups' roots, 32 bytes each. */
  readonly closedRoots: Uint8Array;
  /** The leaves of every group a build needs, by group number, each checked against its group's root. */
  readonly groups: ReadonlyMap<number, Uint8Array>;
}

export interface PassHead {
  readonly height: number;
  readonly blockHash: string;
  readonly blockTimeMs: number;
  /**
   * True when no record of the wallet's waits for a later pass. An output that was passed over does not count: its
   * record gives no coin of the wallet's.
   */
  readonly complete: boolean;
  /** Coins whose record failed its check at three passes at different heights: reported, and left out. */
  readonly unreadable: number;
  readonly ms: number;
}

export type ShieldedCoinStatus =
  | { readonly kind: 'unspent' }
  | {
      readonly kind: 'spent';
      readonly height: number;
      readonly transactionIndex: number;
      readonly nullifierEntry: number;
    }
  /** Seven bytes of its nullifier were seen and no record has settled it, or its path is not read yet. */
  | { readonly kind: 'held-back' };

export interface ShieldedCoin {
  readonly position: number;
  readonly commitment: string;
  readonly nullifier: string;
  readonly nonce: string;
  readonly type: string;
  readonly value: bigint;
  readonly status: ShieldedCoinStatus;
}

/** Per UTC day from `t0Ms`: how many entries each file held before the day's first block. */
export interface ShieldedDateMap {
  readonly t0Ms: number;
  readonly commitments: readonly number[];
  readonly nullifiers: readonly number[];
}

export interface ShieldedPass extends PassHead {
  readonly area: 'shielded';
  readonly tree: TreeMaterial;
  /** By position: every coin not spent, and each spent one once, in the pass that found its spend. */
  readonly coins: readonly ShieldedCoin[];
  readonly dateMap: ShieldedDateMap;
}

export interface DustCoin {
  readonly initialValue: bigint;
  readonly nonce: bigint;
  readonly seq: number;
  readonly createdAtMs: number;
  /** The initial nonce of the NIGHT output behind it, hex. */
  readonly backingNight: string;
  /** Its position in the Dust commitment tree. */
  readonly position: number;
  /** The wallet's own nullifier of it. */
  readonly nullifier: bigint;
}

/** A spend confirmed by its follow-up coin's commitment, found whole at the position the spend file gives. */
export interface DustSpend {
  readonly spent: DustCoin;
  readonly created: DustCoin;
  readonly fee: bigint;
  readonly declaredAtMs: number;
  /** The heights its block lies between, both included. */
  readonly fromHeight: number;
  readonly toHeight: number;
}

/** A NIGHT output's Dust: its first coin, the last one its spends made, and the new ones of those spends. */
export interface DustChain {
  readonly generationIndex: number;
  readonly generation: {
    readonly value: bigint;
    readonly initialNonce: string;
    /** When the NIGHT output was spent; null while it is not. */
    readonly endedAtMs: number | null;
  };
  readonly first: DustCoin;
  readonly current: DustCoin;
  /** False while a coin after `current` may exist unread: the chain is left out of a built state. */
  readonly settled: boolean;
  /** The spends this pass found, in order. The next pass does not give them again. */
  readonly spends: readonly DustSpend[];
}

export interface DustPass extends PassHead {
  readonly area: 'dust';
  readonly eraFirstHeight: number;
  readonly parameters: DustParameterValues;
  readonly commitmentTree: TreeMaterial;
  readonly generationTree: TreeMaterial;
  readonly chains: readonly DustChain[];
}

/** An output the wallet waits for that carries no ciphertext the scan could open, found in a followed block. */
export interface FoundOutput {
  readonly position: number;
  readonly commitment: string;
  readonly nonce: string;
  readonly type: string;
  readonly value: bigint;
}

/** What a read of the public files, compared on the device, says. Nothing of it is kept and no private call is made. */
export interface Probe {
  readonly height: number;
  readonly matched: boolean;
}

/**
 * A part's private state as bytes and plain values, for the envelope. `files` are append-only except where `rewritten`
 * names them, so a save may write only what was added.
 */
export interface SavedArea {
  readonly area: SyncArea;
  readonly genesis: string;
  readonly height: number;
  readonly eraFirstHeight: number | null;
  readonly files: Readonly<
    Record<string, { readonly from: number; readonly bytes: Uint8Array; readonly rewritten?: boolean }>
  >;
  /** Masks, group records and other binary parts, by key. */
  readonly blobs: Readonly<Record<string, Uint8Array>>;
  /** Everything else, JSON-safe: bigints as decimal strings. */
  readonly state: unknown;
}

/**
 * What the records a state still needs wait for: `room` when a call had none left for one of them, so that the next
 * pass reads it, at the same height too; `height` when only a pass at another height can settle them; `another try`
 * when all of them are of outputs that were passed over, so that the wallet waits for none.
 */
export type WaitsFor = 'nothing' | 'room' | 'height' | 'another try';

/**
 * The private sync of one area. Calls run one at a time, in the order they were made. After a pass, `accept` or
 * `reject` comes before the next one starts.
 */
export interface AreaSync<Pass extends PassHead> {
  /** The height of the last accepted pass or, after a load, of the saved one. */
  readonly height: number | undefined;
  readonly waitsFor: WaitsFor;
  /**
   * One pass at one height above `after`, whole or not at all. The height is above the last one's too, or the same
   * while records wait for room.
   */
  pass(options?: { readonly after?: number | undefined; readonly signal?: AbortSignal | undefined }): Promise<Pass>;
  /** The wallet applied the last pass: it can no longer be taken back. */
  accept(pass: Pass): void;
  /** The wallet did not apply the last pass: everything goes back to before it, before anything else runs. */
  reject(pass: Pass): Promise<void>;
  /** Whether what a height added holds anything of the wallet's. On the device, nothing kept. */
  peek(message: GenerationMessage): Promise<boolean>;
  /** The files read from the last pass's height to the server's, and compared as `peek` compares. */
  probe(options?: { readonly signal?: AbortSignal | undefined }): Promise<Probe>;
  /** The state as of the last accepted pass. It waits for nothing, a pass that runs or is not answered included. */
  save(): Promise<SavedArea>;
  /** Cancels what runs, stops the scan threads and zeroes the scan key. */
  close(): Promise<void>;
}

export interface ShieldedSync extends AreaSync<ShieldedPass> {
  /**
   * Reads these outputs' records in the next pass, as it reads the scan's matches. Returns whether an output told, now
   * or before, is left to read: not when the wallet holds them all already.
   */
  addFound(outputs: readonly FoundOutput[]): boolean;
}

export type DustSync = AreaSync<DustPass>;

export interface PrivateClient {
  shielded(context: PrivateClientContext, keys: ZswapSecretKeys, saved?: SavedArea): Promise<ShieldedSync>;
  dust(context: PrivateClientContext, key: DustSecretKey, saved?: SavedArea): Promise<DustSync>;
}
