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
 * Every way a read of UmbraDB fails. A message is safe to show and to log: it holds no key, coin nonce, tree position
 * or nullifier (see `redact.ts`), and never the body of an answer.
 */

/** UmbraDB did not answer: no connection, a timeout, a cut body, a 5xx, or 429 after the retries. */
export class UmbraUnreachableError extends Error {
  override readonly name = 'UmbraUnreachableError';
  readonly status: number | undefined;
  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

/**
 * UmbraDB answered with a refusal of its own: a code its documents name, and a status of 4xx, or 503 for a private call
 * it has no room for.
 */
export class UmbraRefusalError extends Error {
  override readonly name = 'UmbraRefusalError';
  readonly status: number;
  readonly code: string;
  /** The latest height the refusal names, when it names one. */
  readonly latestHeight: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  constructor(
    message: string,
    detail: {
      readonly status: number;
      readonly code: string;
      readonly latestHeight?: number | undefined;
      readonly retryAfterSeconds?: number | undefined;
    },
  ) {
    super(message);
    this.status = detail.status;
    this.code = detail.code;
    this.latestHeight = detail.latestHeight;
    this.retryAfterSeconds = detail.retryAfterSeconds;
  }
}

/** An answer whose form is not the one UmbraDB documents: nothing of it is used. */
export class UmbraAnswerError extends Error {
  override readonly name = 'UmbraAnswerError';
}

/** The connection was closed while the read ran, or before it began. */
export class ConnectionClosedError extends Error {
  override readonly name = 'ConnectionClosedError';
  constructor(message = 'the UmbraDB connection is closed') {
    super(message);
  }
}
