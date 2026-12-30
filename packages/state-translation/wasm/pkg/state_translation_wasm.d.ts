/**
 * WASM bindings for the ledger's state translations, from ledger-v8 to ledger-v9 and from ledger-v9 to ledger-v10.
 *
 * Serialized state is the whole interface: this module links all three ledgers at once, but a caller cannot, since no
 * ledger's state objects exist in another's WASM module. The encoding on every side is what each ledger's own
 * `LedgerState.serialize()` emits, so no framing step is needed at either end.
 */

/**
 * Translates a serialized ledger-v8 `LedgerState` into a serialized ledger-v9 one.
 *
 * The translation is cost-metered and runs in steps; this drives it to completion internally.
 *
 * @param v8_bytes - A ledger-v8 `LedgerState.serialize()`
 * @returns Bytes a ledger-v9 `LedgerState.deserialize` accepts
 * @throws If the input is not a serialized ledger-v8 `LedgerState`, if the translation fails, or if it does not
 *   converge.
 */
export function translate_v8_to_v9_ledger_state(v8_bytes: Uint8Array): Uint8Array;

/**
 * Translates a serialized ledger-v9 `LedgerState` into a serialized ledger-v10 one.
 *
 * The translation is cost-metered and runs in steps; this drives it to completion internally.
 *
 * @param v9_bytes - A ledger-v9 `LedgerState.serialize()`
 * @returns Bytes a ledger-v10 `LedgerState.deserialize` accepts
 * @throws If the input is not a serialized ledger-v9 `LedgerState`, if the translation fails, or if it does not
 *   converge.
 */
export function translate_v9_to_v10_ledger_state(v9_bytes: Uint8Array): Uint8Array;
