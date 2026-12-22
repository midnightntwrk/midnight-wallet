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
/** What a pass finds wrong. The texts name no position, coin or key. */

/** A ledger state built from a pass has another root or size than the manifest's: it is not used. */
export class StateMismatchError extends Error {
  override readonly name = 'StateMismatchError';
}

/** A record read privately does not pass its check: the pass is refused and made again later. */
export class RecordCheckError extends Error {
  override readonly name = 'RecordCheckError';
}

/** UmbraDB answers of another chain than the one the wallet's state is of: nothing it says fits that state. */
export class ChainChangedError extends Error {
  override readonly name = 'ChainChangedError';
}

/** `accept` or `reject` was called for a pass that is not the open one. */
export class PassOrderError extends Error {
  override readonly name = 'PassOrderError';
}
