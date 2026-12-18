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
 * The adapter's own behaviour, against the real WASM translation.
 *
 * **Integration tier, and not for want of trying:** the import is static, so these need `wasm/pkg/` to exist. `turbo`
 * builds it first via this package's `artifacts` task. There is nothing left to stub — the module is a fixed import, so
 * a unit test here could only test the WASM itself.
 *
 * What this file covers is the seam between the WASM and its callers: that bytes survive the trip, and that a refusal
 * arrives as a typed error carrying the reason. That the translation is _correct_ — that state crosses the fork intact
 * — is checked where the fork is, in `forkStateTranslation.integration.test.ts` in
 * `@midnightntwrk/wallet-sdk-capabilities`.
 */

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { describe, expect, it } from 'vitest';

import { StateTranslationFailedError, translateV8ToV9LedgerState, translateV9ToV10LedgerState } from '../index.js';

const networkId = 'undeployed';

/** A real serialized ledger-v8 state — the only input the translation accepts. */
const v8State = (): Uint8Array => ledgerV8.LedgerState.blank(networkId).serialize();

describe('translateV8ToV9LedgerState', () => {
  it('translates serialized ledger-v8 state into state ledger-v9 accepts', async () => {
    const translated = await translateV8ToV9LedgerState(v8State());

    expect(translated).toBeInstanceOf(Uint8Array);
    // Deserializing is the assertion: it is what says these bytes are a v9 ledger state rather than merely bytes.
    expect(ledgerV9.LedgerState.deserialize(translated)).toBeInstanceOf(ledgerV9.LedgerState);
  });

  it('reports a refused translation as a failure, keeping its cause', async () => {
    // Not a serialized ledger state, so the translation refuses it at the tagged-header check. That is the reachable
    // failure path: the module either returns bytes or throws.
    const error = await translateV8ToV9LedgerState(new Uint8Array([0, 1, 2])).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(StateTranslationFailedError);
    expect(error).toBeInstanceOf(Error);
    // The WASM module's own error is what says why, so it must survive as the cause rather than be flattened.
    const cause = (error as StateTranslationFailedError).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain('ledger-v8 LedgerState');
  });

  it('does not touch its input', async () => {
    const original = v8State();
    const copy = Uint8Array.from(original);

    await translateV8ToV9LedgerState(original);

    expect(original).toEqual(copy);
  });
});

/** A real serialized ledger-v9 state — the only input the v9-to-v10 translation accepts. */
const v9State = (): Uint8Array => ledgerV9.LedgerState.blank(networkId).serialize();

describe('translateV9ToV10LedgerState', () => {
  it('translates serialized ledger-v9 state into state ledger-v10 accepts', async () => {
    const translated = await translateV9ToV10LedgerState(v9State());

    expect(translated).toBeInstanceOf(Uint8Array);
    // Deserializing is the assertion: it is what says these bytes are a v10 ledger state rather than merely bytes.
    expect(ledgerV10.LedgerState.deserialize(translated)).toBeInstanceOf(ledgerV10.LedgerState);
  });

  it('reports a refused translation as a failure of the v9-to-v10 translation, keeping its cause', async () => {
    const error = await translateV9ToV10LedgerState(new Uint8Array([0, 1, 2])).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(StateTranslationFailedError);
    expect((error as StateTranslationFailedError).translation).toBe('v9-to-v10');
    const cause = (error as StateTranslationFailedError).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain('ledger-v9 LedgerState');
  });

  it('refuses a ledger-v8 state rather than reading it as a ledger-v9 one', async () => {
    // Each ledger frames its state with a tag of its own, so a state one translation too early is refused at the
    // header rather than misread.
    const error = await translateV9ToV10LedgerState(v8State()).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(StateTranslationFailedError);
    expect(((error as StateTranslationFailedError).cause as Error).message).toContain('ledger-v9 LedgerState');
  });

  it('does not touch its input', async () => {
    const original = v9State();
    const copy = Uint8Array.from(original);

    await translateV9ToV10LedgerState(original).catch(() => undefined);

    expect(original).toEqual(copy);
  });
});
