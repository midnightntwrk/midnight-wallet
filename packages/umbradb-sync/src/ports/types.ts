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
 * The only place where the private client and the SDK wiring meet. A port decides when a private read is due and makes
 * it; the wiring decides what the wallet does with it.
 */
import type { DustLocalState, DustSecretKey, ZswapLocalState, ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import type {
  DustPass,
  FoundOutput,
  PassHead,
  PrivateClientContext,
  SavedArea,
  ShieldedPass,
} from '../private/types.js';
import type { SyncArea, Topics } from '../umbradb/types.js';

/**
 * `"<blocks> <spread>"` parsed: a read after a match waits a whole number of blocks from blocks − spread to blocks +
 * spread.
 */
export interface PrivacyBlocks {
  readonly blocks: number;
  readonly spread: number;
}

/** What a port takes of its connection. */
export interface PortContext extends PrivateClientContext {
  readonly topics: Topics;
  readonly privacyBlocks: PrivacyBlocks;
  readonly retrySeconds: number;
  /** A Dust pass before the held state stops covering a new transaction. */
  readonly dustAutoRead: boolean;
  readonly onPass?: ((pass: PassReport) => void) | undefined;
  /** Hears that UmbraDB answers of another chain than the one the wallet's state is of: the connection is over. */
  readonly onChainChanged?: ((error: Error) => void) | undefined;
}

/** Where a part's following stands. Reading it sends nothing. */
export interface Following {
  /**
   * The socket is up, a frame came within `silenceMs`, and the last read of heights that were missed did not fail: what
   * happens on chain gets here.
   */
  readonly live: boolean;
  /**
   * Every height up to this one was compared and holds nothing the wallet has not been given; the height below a match
   * until its pass is accepted. Undefined before the first accepted pass (or load).
   */
  readonly reached: number | undefined;
  /** A pass is due or running for something of the wallet's; not one that tries a passed over output again. */
  readonly waiting: boolean;
  /** Set when UmbraDB's answers contradict each other or break their format; cleared by the next whole pass. */
  readonly refused: string | undefined;
}

/** Why the port made a pass, for a report and a log line. */
export type PassReason =
  'first' | 'match' | 'found output' | 'more to read' | 'unsettled' | 'another try' | 'failed' | 'spend' | 'auto read';

interface EndedPass {
  readonly area: SyncArea;
  readonly reason: PassReason;
  readonly ms: number;
}

/** What a hook is told of one pass, once it is known whether the wallet took it. It says nothing of what the pass found. */
export type PassReport =
  | (EndedPass & Pick<PassHead, 'height' | 'blockTimeMs'> & { readonly outcome: 'taken' | 'refused' })
  | (EndedPass & { readonly outcome: 'failed' });

export interface PortStats {
  readonly passes: number;
  readonly failedPasses: number;
  readonly probes: number;
  readonly messages: number;
  readonly matches: number;
  readonly gaps: number;
  readonly lastReason: PassReason | undefined;
}

interface Port<Pass> {
  /**
   * The next pass, once one is due: the first at once, a later one after a match and its wait, at once again while
   * records wait for room in a call, after `retrySeconds` when one failed or a coin needs another height, or `demand`.
   * One call at a time. A failure rejects, and leaves nothing behind.
   */
  pass(signal?: AbortSignal): Promise<Pass>;
  /** The wallet holds the pass's state, reservations and expiry included. Called once, before the next `pass()`. */
  accept(pass: Pass): void;
  /** The wallet did not take the pass. The next `pass()` starts after the roll back ended. */
  reject(pass: Pass): Promise<void>;
  /** Makes a pass due now, without the privacy wait, at a height above the last one's. */
  demand(reason: 'spend'): void;
  following(): Following;
  onFollowing(listener: (following: Following) => void): () => void;
  stats(): PortStats;
  /** The private state as of the last accepted pass. */
  save(): Promise<SavedArea>;
  close(): Promise<void>;
}

export interface ShieldedPort extends Port<ShieldedPass> {
  /**
   * The ledger state of a pass, at its exact size and root: every unspent coin inserted. Throws `StateMismatchError`
   * when the root or the size is not the manifest's. Synchronous.
   */
  build(pass: ShieldedPass, keys: ZswapSecretKeys): ZswapLocalState;
  /** Outputs the wallet waits for, found by their commitment in a followed block: read and confirmed by a pass. */
  found(outputs: readonly FoundOutput[]): void;
}

/** A Dust coin spent by a transaction not on chain yet, and when its reservation ends. */
export interface ReservedDust {
  readonly nullifier: bigint;
  readonly until: Date;
}

export interface BuiltDust {
  readonly state: DustLocalState;
  /** Reserved nullifiers that are no settled chain's current coin: spent on chain, or their chain is not settled. */
  readonly notHeld: readonly bigint[];
}

export interface DustPort extends Port<DustPass> {
  /** As `ShieldedPort.build`: both trees at their exact sizes and roots, reserved coins added with their deadlines. */
  build(pass: DustPass, key: DustSecretKey, reserved: readonly ReservedDust[]): BuiltDust;
}

/**
 * One call a wallet: the port holds that wallet's private state. `saved` resumes it: a probe says whether a pass is
 * due, unless the state saved still waits for a record.
 */
export type ShieldedPortFactory = (
  context: PortContext,
  keys: ZswapSecretKeys,
  saved?: SavedArea,
) => Promise<ShieldedPort>;
export type DustPortFactory = (context: PortContext, key: DustSecretKey, saved?: SavedArea) => Promise<DustPort>;

export type { DustPass, FoundOutput, SavedArea, ShieldedPass };
