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
/** The interfaces of the UmbraDB client layer. It knows UmbraDB's routes, topics and files, and no wallet. */
import type { Manifest } from '../vendor/umbradb/private-sync/tables/manifest.js';
import type {
  ChainBlock,
  ChainHead,
  ChainParameters,
  FollowedBlock,
  LocatedTransaction,
  UnshieldedFrame,
  UnshieldedRows,
} from './chain.js';

/** The two private-sync areas of UmbraDB, by the name their routes and topics carry. */
export type SyncArea = 'shielded' | 'dust';

/**
 * What one request tells UmbraDB, in the words of the spec's disclosure table. Every request carries one; a request
 * without a label cannot be made.
 */
export type Disclosure =
  | 'nothing'
  | 'a client follows the chain'
  | 'the unshielded address'
  | 'a transaction the wallet prepared, by identifier'
  | 'the wallet prepares a transaction'
  | 'the public files read, by range'
  | 'a private pass was made, and its height'
  | 'the blocks of old unshielded rows'
  | 'the days of old shielded movements';

/** One request, for the meter: no key, coin nonce, tree position or nullifier is in it. */
export interface RequestRecord {
  readonly server: 'umbradb' | 'node';
  readonly method: string;
  /** The path without its query values, for example `/unshielded/outputs?address`. */
  readonly route: string;
  readonly tells: Disclosure;
  readonly status: number | undefined;
  readonly bytesUp: number;
  readonly bytesDown: number;
  readonly ms: number;
}

/** Counts every request of the connection, whoever made it. */
export interface Meter {
  record(request: RequestRecord): void;
  /** Totals since the connection opened, and by route. */
  totals(): MeterTotals;
  onRecord(listener: (request: RequestRecord) => void): () => void;
}

export interface MeterTotals {
  readonly requests: number;
  readonly bytesUp: number;
  readonly bytesDown: number;
  readonly byRoute: ReadonlyMap<
    string,
    { readonly requests: number; readonly bytesUp: number; readonly bytesDown: number }
  >;
}

export interface ReadOptions {
  readonly signal?: AbortSignal | undefined;
  /** What this read tells, where it is less than its route's usual label: `connect` asks about nothing of a wallet's. */
  readonly tells?: Disclosure;
}

/** Which parts `blocks` asks for. The follower always asks for the same two, whatever the wallet holds. */
export interface BlockRangeQuery {
  readonly from: number;
  readonly to: number;
  /** Leaves out blocks with nothing in them (history from before the session). */
  readonly skipEmpty?: boolean;
  readonly tells?: Disclosure;
}

export interface BlockRange {
  readonly from: number;
  readonly to: number;
  /** The height to go on from; null at the end of what was asked. */
  readonly next: number | null;
  readonly blocks: readonly FollowedBlock[];
}

/** The bytes of a public file from a byte on, as of one height. */
export interface FileTail {
  readonly bytes: Uint8Array;
  /** The file's whole size at the height. */
  readonly size: number;
  /** The strong tag of the whole file at the height, unquoted. */
  readonly etag: string;
  readonly height: number;
}

/** The private-sync routes of one area. Every read names the height it is of. */
export interface AreaClient {
  readonly area: SyncArea;
  /** The newest manifest. */
  latestManifest(options?: ReadOptions): Promise<Manifest>;
  /** The manifest of `height`, checked to be of that height. */
  manifestAt(height: number, options?: ReadOptions): Promise<Manifest>;
  /**
   * A file as of `height`, from byte `from` to its end, every further range under the first answer's tag. A copy longer
   * than the file is refused with `UmbraAnswerError`.
   */
  fileTail(name: string, height: number, from: number, options?: ReadOptions): Promise<FileTail>;
  /** Bytes `[start, end)` of a file as of `height`, under the tag that height's manifest gives the file. */
  fileRange(
    name: string,
    height: number,
    start: number,
    end: number,
    etag: string,
    options?: ReadOptions,
  ): Promise<Uint8Array>;
  /** The published masks of one block of a table at `height`. */
  masks(name: string, height: number, table: number, block: number, options?: ReadOptions): Promise<Uint8Array>;
  /**
   * One private call: the padded requests of a table's name, and their answers. `counts` as the vendored layout gives
   * it.
   */
  query(name: string, height: number, body: Uint8Array, counts?: string, options?: ReadOptions): Promise<Uint8Array>;
}

export interface UmbraClient {
  readonly baseUrl: string;
  readonly meter: Meter;
  head(options?: ReadOptions): Promise<ChainHead>;
  block(height: number, tells: Disclosure, options?: ReadOptions): Promise<ChainBlock>;
  /** One answer of `/chain/blocks?include=zswap,unshielded`. */
  blocks(query: BlockRangeQuery, options?: ReadOptions): Promise<BlockRange>;
  /** Every stored transaction that carries `identifier`; none is an empty list. */
  transactionsByIdentifier(identifier: string, options?: ReadOptions): Promise<readonly LocatedTransaction[]>;
  /** The parameters stored at `height`, which govern block `height + 1`. */
  parameters(height: number, tells: Disclosure, options?: ReadOptions): Promise<ChainParameters>;
  /** Every page of `/unshielded/outputs`, at one height. */
  unshieldedOutputs(address: string, options?: ReadOptions): Promise<UnshieldedRows>;
  /** Every page of `/unshielded/changes`: rows created or spent above `since`, at one height. */
  unshieldedChanges(address: string, since: number, options?: ReadOptions): Promise<UnshieldedRows>;
  area(area: SyncArea): AreaClient;
}

/** What a height added to one area's public files, as its `generations` message gives it: bytes by file name. */
export interface GenerationMessage {
  readonly height: number;
  readonly entries: Readonly<Record<string, Uint8Array>>;
}

/**
 * What a subscription hears, in order. A frame's height is one above the frame's or `connected`'s before it; when it is
 * not, `gap` comes first. Nothing is replayed after a gap or a new connection: the listener reads what it missed.
 */
export type TopicEvent<Message> =
  | {
      readonly kind: 'connected';
      /** The height the server had committed: the next frame is one above it. */
      readonly height: number;
    }
  | { readonly kind: 'frame'; readonly height: number; readonly messages: readonly Message[] }
  | { readonly kind: 'gap'; readonly after: number; readonly height: number }
  /** The socket closed, or no frame came for `silenceMs`. */
  | { readonly kind: 'disconnected' };

export type TopicListener<Message> = (event: TopicEvent<Message>) => void;

/** One WebSocket for every topic of a connection, opened with the first subscription and kept open until `close`. */
export interface Topics {
  generations(area: SyncArea, listener: TopicListener<GenerationMessage>): () => void;
  unshieldedChanges(address: string, listener: TopicListener<UnshieldedFrame>): () => void;
  /** Every frame, for what follows heights alone. */
  heights(listener: TopicListener<never>): () => void;
  readonly connected: boolean;
  /** Since when a frame or an acknowledgement last came, by the platform's monotonic clock. */
  readonly lastHeardMs: number | undefined;
  close(): void;
}

/**
 * Every new block, read whole and once, whatever the wallet holds. Its reads name runs of consecutive heights only. It
 * keeps the newest `keep` blocks; a jump of more than `maxGap` heights leaves the older ones out.
 */
export interface BlockFollower {
  /** The highest height read, every kept height up to it included. */
  readonly height: number | undefined;
  /** The block, when it was read and is still kept. */
  at(height: number): FollowedBlock | undefined;
  /** The oldest and newest blocks kept. */
  range(): { readonly from: number; readonly to: number } | undefined;
  /** Reads up to `height`, or joins the read in flight. Rejects when a read fails; the next call reads again. */
  readTo(height: number, options?: ReadOptions): Promise<void>;
  /** Hears each block once, ascending, after it was read. */
  onBlock(listener: (block: FollowedBlock) => void): () => void;
  close(): void;
}
