---
paths:
  - 'packages/shielded-wallet/**'
  - 'packages/unshielded-wallet/**'
  - 'packages/dust-wallet/**'
  - 'packages/capabilities/**'
  - 'packages/facade/**'
  - 'packages/docs-snippets/**'
  - 'packages/wallet-integration-tests/**'
  - 'packages/e2e-tests/**'
---

# Transactions — domain knowledge

When building or inspecting transactions, consult the spec — don't guess protocol semantics.

## Type and spec sources

- **Ledger types**: `node_modules/@midnightntwrk/ledger-v10/ledger-v10.d.ts`,
  `node_modules/@midnightntwrk/ledger-v9/ledger-v9.d.ts` and `node_modules/@midnightntwrk/ledger-v8/ledger-v8.d.ts` —
  `Transaction`, `Intent`, `ZswapOffer`, `DustActions`, etc. Three ledgers are installed and all are real: ledger-v10
  from `forks.v10`, ledger-v9 from `forks.v9`, ledger-v8 below it, all from the dashless `@midnightntwrk` scope. Use the
  types of the version that **produced** the transaction — decided by the transaction's own protocol version, never by
  which package is easier to import.
- **The handle**: a `WalletTransaction` (`packages/abstractions/src/WalletTransaction.ts`) carries that version as data.
  `WalletTransaction.unwrapWithin(handle, range)` is how a test gets at the transaction inside; it refuses a stamp
  outside the range rather than handing bytes to a ledger that would misread them. E2e suites wrap this as
  `carried`/`sealed` (`packages/e2e-tests/src/tests/helpers/transactions.ts`).
- **Ledger spec** (midnight-ledger repo, `spec/`): `intents-transactions.md` (structure, intents, segments, binding),
  `zswap.md` (shielded protocol), `dust.md` (fee mechanics), `night.md` (unshielded), `cost-model.md` (fees).
- **Wallet spec** (in-repo): `docs/spec/Specification.md` — transaction lifecycle (pending → confirmed →
  finalized/discarded), coin lifecycle, balance types, state operations.

## Key facts

- **Type parameters**: `Transaction<Signaturish, Proofish, Bindingish>` encodes signature/proof/binding state.
  `FinalizedTransaction = Transaction<SignatureEnabled, Proof, Binding>` — ready for submission.
- **Segments**: 0 = guaranteed (executes first), 1–65535 = fallible (can fail independently).
- **Balance check**: `tx.imbalances(segmentId)` returns `Map<TokenType, bigint>` — zero means balanced.
- **Fees**: paid in Dust via `intent.dustActions.spends` (`DustSpend`). Dust is a resource generated from Night — never
  call it a token.

## Working examples

- API usage patterns: `packages/docs-snippets/src/` (transfers, swap, balancing, initialization) — always check here
  first.
- Transaction building: `packages/unshielded-wallet/src/v2/Transacting.ts` (`v1` and `v3` are its ledger-v8 and
  ledger-v10 twins); tests `packages/unshielded-wallet/src/v2/test/transacting.test.ts`,
  `packages/shielded-wallet/src/v2/test/transacting.test.ts` (offers, inputs and outputs),
  `packages/dust-wallet/src/v2/test/transacting.test.ts` (`intent.dustActions` registrations and spends),
  `packages/e2e-tests/src/tests/optionalBalancing.undeployed.test.ts` (imbalances per segment).
- Balancing: `packages/capabilities/src/balancer/test/Balancer.test.ts`.
