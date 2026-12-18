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
 * Running the ledger's state translations, from ledger-v8 to ledger-v9 and from ledger-v9 to ledger-v10.
 *
 * The translations are Rust, compiled to WASM from this package's own `wasm/` crate, and they are the only thing that
 * can convert one ledger's state into the next's: the crate links all three ledgers at once, which nothing on the
 * JavaScript side can do. This module is the whole of the wallet side — hand it bytes, hand bytes back.
 *
 * Two deliberate shapes:
 *
 * - **Bytes in, bytes out.** No ledger's state objects exist in another's WASM module, so serialized state is the only
 *   thing that crosses. Each ledger's `LedgerState.serialize()` emits the tagged framing the translations consume
 *   (`midnight:ledger-state[v13]` for v8, `[v18]` for v9, `[v19]` for v10), so no reframing is needed here.
 * - **A `Promise` that rejects, not an `Either`.** This package is a boundary onto a WASM module that signals failure by
 *   throwing, and its one consumer is `translatorFromAsync` in `@midnightntwrk/wallet-sdk-capabilities`, which wants
 *   exactly `(bytes) => Promise<Uint8Array>`. The `Effect`-shaped seam lives there; this side stays a thin adapter with
 *   no dependencies.
 *
 * The import is static, so the artifact has to exist: build it with `yarn build:wasm`, which `turbo` runs automatically
 * before any `test:integration`. There is deliberately no fallback — this package and the crate it wraps are the same
 * unit, so a missing artifact is a broken build rather than a state worth modelling.
 */

import {
  translate_v8_to_v9_ledger_state,
  translate_v9_to_v10_ledger_state,
} from '../wasm/pkg/state_translation_wasm.js';

/** Which of the ledger's state translations ran: each goes from one ledger version to the next. */
export type StateTranslation = 'v8-to-v9' | 'v9-to-v10';

/**
 * The translation ran and did not produce a state of the ledger it translates into.
 *
 * Whether the bytes it did return are a _valid_ state of that ledger is not decided here — that belongs to whoever
 * deserializes them.
 */
export class StateTranslationFailedError extends Error {
  override readonly name = 'StateTranslationFailedError';
  readonly translation: StateTranslation;

  constructor(translation: StateTranslation, cause: unknown) {
    super(`The ${translation} ledger state translation failed`, { cause });
    this.translation = translation;
  }
}

/**
 * Runs one of the WASM translations, as a `Promise` that rejects with the translation named.
 *
 * Not `async`: the WASM exports are synchronous, so there is nothing to await. The result is still a `Promise`, and a
 * refusal still a rejection rather than a synchronous throw, because that is the contract `translatorFromAsync`
 * consumes — a caller writing `.catch(...)` must catch either way.
 */
const runTranslation = (translation: StateTranslation, translate: () => Uint8Array): Promise<Uint8Array> => {
  try {
    return Promise.resolve(translate());
  } catch (cause) {
    // The WASM module's own error says why, so it has to survive as the cause: a refused translation arrives as a
    // `JsError` from Rust, and a panic as a bare `RuntimeError`.
    return Promise.reject(new StateTranslationFailedError(translation, cause));
  }
};

/**
 * Translate a serialized ledger-v8 state into a serialized ledger-v9 one.
 *
 * Shaped for `translatorFromAsync` from `@midnightntwrk/wallet-sdk-capabilities`, which is how it reaches a
 * `ForkSimulator` as the translation of its v9 fork.
 *
 * @example
 *   ```typescript
 *   const fork = yield* ForkSimulator.init({
 *     ...config,
 *     forks: { v9: { block, version, translator: translatorFromAsync(translateV8ToV9LedgerState) }, v10 },
 *   });
 *   ```;
 *
 * @param v8State - A ledger-v8 `LedgerState.serialize()`
 * @returns Bytes a ledger-v9 `LedgerState.deserialize` accepts
 * @throws StateTranslationFailedError if the translation fails
 */
export const translateV8ToV9LedgerState = (v8State: Uint8Array): Promise<Uint8Array> =>
  runTranslation('v8-to-v9', () => translate_v8_to_v9_ledger_state(v8State));

/**
 * Translate a serialized ledger-v9 state into a serialized ledger-v10 one.
 *
 * Shaped for `translatorFromAsync` from `@midnightntwrk/wallet-sdk-capabilities`, which is how it reaches a
 * `ForkSimulator` as the translation of its v10 fork.
 *
 * @example
 *   ```typescript
 *   const fork = yield* ForkSimulator.init({
 *     ...config,
 *     forks: { v9, v10: { block, version, translator: translatorFromAsync(translateV9ToV10LedgerState) } },
 *   });
 *   ```;
 *
 * @param v9State - A ledger-v9 `LedgerState.serialize()`
 * @returns Bytes a ledger-v10 `LedgerState.deserialize` accepts
 * @throws StateTranslationFailedError if the translation fails
 */
export const translateV9ToV10LedgerState = (v9State: Uint8Array): Promise<Uint8Array> =>
  runTranslation('v9-to-v10', () => translate_v9_to_v10_ledger_state(v9State));
