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
/** What the streams of the shielded and the Dust part carry, and the progress an update gives the SDK's wallet. */
import { type SyncProgress } from '@midnightntwrk/wallet-sdk-abstractions';

/** Where a part stands, in heights. */
export interface PartProgress {
  /** Every height up to this one was compared, and what it held for the wallet is in its state. */
  readonly applied: number;
  /** Above `applied` while the part is catching up. */
  readonly target: number;
  /** The node's finalized head; undefined when it could not be read. */
  readonly head: number | undefined;
}

export interface PassUpdate<Pass, Keys> {
  readonly kind: 'pass';
  readonly pass: Pass;
  readonly keys: Keys;
  readonly progress: PartProgress;
}

/** Movements whose transaction is known, all of blocks of one protocol version. */
export interface HistoryUpdate<Change> {
  readonly kind: 'history';
  readonly changes: readonly Change[];
  readonly protocolVersion: number;
}

export interface AdvanceUpdate<Keys> {
  readonly kind: 'advance';
  readonly keys: Keys;
  readonly progress: PartProgress;
  /**
   * The block time of the height the wallet is at; undefined while a pass is due, or when that block was not read:
   * nothing expires then.
   */
  readonly chainTimeMs: number | undefined;
}

export interface NotConnectedUpdate {
  readonly kind: 'not connected';
  /** Safe to show and to log. */
  readonly reason: string;
}

export type PartUpdate<Pass, Keys, Change> =
  PassUpdate<Pass, Keys> | HistoryUpdate<Change> | AdvanceUpdate<Keys> | NotConnectedUpdate;

/**
 * @param waiting Something of the wallet's may be above `applied`: a pass is due, or left records for the next one.
 * @param maxBehind How far below the node's finalized head still reads synced.
 */
export const progressAt = (
  applied: number,
  head: number | undefined,
  waiting: boolean,
  maxBehind: number,
): PartProgress => ({
  applied,
  head,
  target: head !== undefined && head - applied > maxBehind ? head : waiting ? applied + 1 : applied,
});

/** Whether the part reads synced: the SDK is told so by the fields below. */
export const isInStep = ({ applied, target, head }: PartProgress): boolean => head !== undefined && target === applied;

/** The fields the SDK decides on whether the part is synced: connected, and nothing above what is applied. */
export const sdkProgress = (
  progress: PartProgress,
): Pick<
  SyncProgress.SyncProgressData,
  'appliedIndex' | 'highestRelevantWalletIndex' | 'highestRelevantIndex' | 'isConnected'
> => ({
  appliedIndex: BigInt(progress.applied),
  highestRelevantWalletIndex: BigInt(progress.target),
  highestRelevantIndex: BigInt(progress.target),
  isConnected: progress.head !== undefined,
});
