// Smoke-check a freshly built translation artifact: does it actually translate?
//
// The build succeeding proves very little. Each translation reaches into `midnight-storage`, whose metered loop calls
// `std::time::Instant::now()` — unimplemented on wasm32-unknown-unknown — so an artifact built without the vendored
// clock patch compiles fine and then traps on the first real state. Without this check that surfaces much later, as a
// bare `RuntimeError: unreachable` inside a fork test.
//
// Run from the repository root, after scripts/build-wasm.sh.

import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';

import { translateV8ToV9LedgerState, translateV9ToV10LedgerState } from '../dist/index.js';

const fail = (message) => {
  console.error(`verify-wasm: ${message}`);
  process.exit(1);
};

/**
 * Runs one translation on a blank state of the ledger it reads, and checks that the ledger it writes accepts the
 * result. Each translation runs in a different storage major, each separately patched, so each is checked: one trapping
 * says nothing about the other.
 */
const verify = async ({ translation, from, to, into, translate, read }) => {
  const source = from.LedgerState.blank('undeployed').serialize();
  const translated = await translate(source).catch((error) => {
    const cause = error?.cause;
    if (cause?.name === 'RuntimeError') {
      fail(
        `the ${translation} translation traps (${cause.message}).\n` +
          `  This is what an unpatched midnight-storage looks like: its metered loop calls std::time::Instant::now(),\n` +
          `  which is unimplemented on wasm32-unknown-unknown. See packages/state-translation/wasm/README.md.`,
      );
    }
    fail(`the ${translation} translation failed: ${error?.message ?? error}\n  cause: ${cause?.message ?? '(none)'}`);
  });

  // Deserializing is the real assertion: it is what says these bytes are a state of the next ledger and not merely
  // some bytes.
  if (!(read(translated) instanceof to.LedgerState)) {
    fail(`the ${translation} translation returned bytes that are not a ${into} LedgerState`);
  }
  return `${translation}: ${source.length} → ${translated.length} bytes`;
};

const v8ToV9 = await verify({
  translation: 'v8-to-v9',
  from: ledgerV8,
  to: ledgerV9,
  into: 'ledger-v9',
  translate: translateV8ToV9LedgerState,
  read: (bytes) => ledgerV9.LedgerState.deserialize(bytes),
});
const v9ToV10 = await verify({
  translation: 'v9-to-v10',
  from: ledgerV9,
  to: ledgerV10,
  into: 'ledger-v10',
  translate: translateV9ToV10LedgerState,
  read: (bytes) => ledgerV10.LedgerState.deserialize(bytes),
});

console.log(`verify-wasm: ok — ${v8ToV9}, ${v9ToV10}`);
