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
/** Every wait of the package, in milliseconds. Tests shorten them; an application cannot. */
export interface Timing {
  /** The longest one HTTP request may take, its body included. */
  readonly requestMs: number;
  /** The longest a read of several pages may take, from the first request to the last answer. */
  readonly pagedReadMs: number;
  /** Before a failed request that may be sent again is: doubled each time, at most `requestRetryMaxMs`. */
  readonly requestRetryMs: number;
  readonly requestRetryMaxMs: number;
  /**
   * Before a private call the server had no room for is sent again, when it does not say how long; at most
   * `busyRetryMaxMs` when it does. Up to as much again is added at random.
   */
  readonly busyRetryMs: number;
  readonly busyRetryMaxMs: number;
  /** Before the socket is opened again after it closed: doubled each time, at most `reconnectMaxMs`. */
  readonly reconnectMs: number;
  readonly reconnectMaxMs: number;
  /** Without a frame for so long the socket counts as disconnected, and is opened again. */
  readonly silenceMs: number;
  /** Without a frame for so long the unshielded part reads its changes over HTTP. */
  readonly unshieldedQuietMs: number;
  /** Between two advances a part gives its wallet while no pass is due. */
  readonly advanceMs: number;
  /** A pass that runs longer is cancelled. */
  readonly passWatchdogMs: number;
  /** Between two reads of the node's finalized head. */
  readonly nodeHeadMs: number;
  /** Between two asks for a height the server has not published yet. */
  readonly heightPollMs: number;
}

export const defaultTiming: Timing = {
  requestMs: 30_000,
  pagedReadMs: 300_000,
  requestRetryMs: 500,
  requestRetryMaxMs: 8_000,
  busyRetryMs: 2_000,
  busyRetryMaxMs: 10_000,
  reconnectMs: 1_000,
  reconnectMaxMs: 15_000,
  silenceMs: 30_000,
  unshieldedQuietMs: 24_000,
  advanceMs: 15_000,
  passWatchdogMs: 180_000,
  nodeHeadMs: 6_000,
  heightPollMs: 2_000,
};
