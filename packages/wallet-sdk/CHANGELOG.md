# @midnightntwrk/wallet-sdk

## 3.0.0-rc.1

### Patch Changes

- Updated dependencies [7b20256]
- Updated dependencies [dccc9f9]
- Updated dependencies [b0fdc60]
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.1
  - @midnightntwrk/wallet-sdk-node-client@3.0.0-rc.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.2-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@5.0.0-rc.1
  - @midnightntwrk/wallet-sdk-dust-wallet@6.0.0-rc.1
  - @midnightntwrk/wallet-sdk-facade@6.0.0-rc.1
  - @midnightntwrk/wallet-sdk-shielded@5.0.0-rc.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@5.0.0-rc.1

## 3.0.0-rc.0

### Major Changes

- 9be9a24: feat!: add the ledger-v10 fork version and require `forks.v10`

  - `@midnightntwrk/wallet-sdk-abstractions`: adds `ProtocolVersion.V10NativeForkVersion` (3000000, the value a 3.x node
    reports), `NativeForkSchedule` (`{ v9: V9NativeForkVersion, v10: V10NativeForkVersion }`) and `epochIn`, which gives
    the epoch a version falls in under a three-epoch schedule. `V9NativeForkSchedule` is deprecated and is now the same
    value as `NativeForkSchedule`.
  - `@midnightntwrk/wallet-sdk-facade`: `DefaultForkSchedule` is `NativeForkSchedule`. The transaction traits read
    ledger-v10 transactions from `forks.v10` (`v10FinalizedTransactionTrait`), and a lifecycle record holds them. From
    `forks.v10` the facade reads and signs with ledger-v10, refuses a ledger-v9 transaction, and reports the wallets as
    crossing while any of them is still below it.
  - `@midnightntwrk/wallet-sdk-testkit`: its environments pass `NativeForkSchedule`.
  - `@midnightntwrk/wallet-sdk-capabilities`: `provers` takes a `v10` backend, proving from `forks.v10`; the proving
    services register a backend for each epoch of the fork schedule, and `provingServerUrl` serves all three. Adds the
    ledger-v10 backends (`makeV10ServerProvingServiceEffect`, `makeV10WasmProvingServiceEffect` and their kin).
    Validation checks ledger-v10 transactions from `forks.v10` (`makeV10ValidationServiceEffect`), block data reads
    ledger-v10 parameters there, and `AnyLedgerParameters` includes them. Adds the ledger-v10 simulator
    (`V10.Simulator`), `makeV10SimulatorSubmissionService` and `makeV10SimulatorBlockDataFetcher`;
    `AnyVersionFinalizedTransaction` includes ledger-v10's. `ForkSimulator` crosses both forks, from ledger-v8 through
    ledger-v9 to ledger-v10, with `v10()`, `awaitV10()` and `v10BlockProducer`.
  - `@midnightntwrk/wallet-sdk-shielded`: adds the V3 variant on ledger-v10 (`/v3`), which `ShieldedWallet` runs from
    `forks.v10`, handing over from V2 with the cross-ledger migration; a snapshot it writes names `v3` as its writer.
  - `@midnightntwrk/wallet-sdk-unshielded-wallet`: adds the V3 variant on ledger-v10 (`/v3`), which `UnshieldedWallet`
    runs from `forks.v10`, handing over from V2 with every UTXO, its dust registration and the identity's signature
    scheme as they were. An ecdsa identity now asks the chain where to start too, so it starts on V3 on a chain past
    `forks.v10`.
  - `@midnightntwrk/wallet-sdk-dust-wallet`: adds the V3 variant on ledger-v10 (`/v3`), which `DustWallet` runs from
    `forks.v10`, handing over from V2 with the dust it holds, its sync kind and its position as they were, since the v10
    fork keeps dust state. Dust booked by ledger-v9 transactions still in flight is released at the crossing, since none
    of them can land from `forks.v10`. Adds `asV10DustParameters`, and `dustVariantConfigurations` gives the V3
    variant's configuration as `v3`. A V2 or V3 variant now refuses a migrated position its sync cannot resume from, as
    it refuses a restored one. Projections sync crosses the forks too: a pass that meets a block past its variant's
    range applies nothing, records that block's version and hands over, and V3 reads the dust spends ledger-v9 recorded.
    Given `forks`, `dustVariantConfigurations` bounds the V1 and V2 variants' ledger-parameter codecs at `forks.v9` and
    `forks.v10`, so they fail with a named error on a later ledger's block rather than misread it.
  - `@midnightntwrk/wallet-sdk-testkit`: `eventLessDustWallet` syncs from projections on the V3 variant too.
  - `@midnightntwrk/wallet-sdk-utilities`: the `TestContainers` helpers in `/testing` start the ledger-v10 line: node
    and node toolkit 3.0.0-beta.1, from `ghcr.io/midnightntwrk`, and proof server 10.0.0-rc.1. A dev chain they start
    runs ledger-v10 from genesis, and the proof server proves only ledger-v10 transactions.
  - `@midnightntwrk/wallet-sdk`: adds `./ledger/v10` for authoring ledger-v10 transactions, and `./shielded/v3`,
    `./unshielded/v3` and `./dust/v3` for each wallet's V3 variant; the root re-exports every change above.
  - `@midnightntwrk/wallet-sdk-node-client`: `TestTransactions` in `/testing` builds, proves and reads its transactions
    with ledger-v10, to match the node and proof server the test containers start.
  - `@midnightntwrk/wallet-sdk-prover-client`: `asV10ProvingProvider()` frames proof server requests with ledger-v10,
    whose preimages ledger-v9 refuses. `WasmProver.makeV10KeyMaterialProvider()` reads ledger-v10's key material
    (circuit generation 11), and `WasmProver` proves its ZKIR v4 circuits in process.

  BREAKING CHANGE: `ProtocolVersion.ForkSchedule` requires `v10`, so every `forks` given to a wallet, the facade or the
  proving services needs it. Add `v10: ProtocolVersion.V10NativeForkVersion`, or pass
  `ProtocolVersion.NativeForkSchedule`. `provers` requires `v10`, and `v9` becomes optional like `v8`: add a ledger-v10
  backend, such as `v10: { kind: 'wasm' }`. `ProverClient.Service` adds `asV10ProvingProvider()`, which implementers
  must provide. `makeDefaultValidationServices`, `makeDefaultVersionedValidationService(Effect)` and
  `defaultLedgerParametersCodecs` take `forks` instead of one fork version: pass `configuration.forks` where you passed
  `configuration.forks.v9`. So do the facade's `finalizedTransactionTraits`, `lifecycleTransactionTraits`, `erasedOf`,
  `lifecycleTxOf`, `protocolPhaseOf` and the `FacadeState` constructor. `CustomForkingShieldedWallet` takes its variants
  as a record, `(configuration, { v1, v2, v3 })`, rather than one argument per variant, and `ForkingShieldedWallet`,
  `ForkingShieldedWalletClass` and `ForkingShieldedVariants` take one record of sync updates, `{ v1, v2, v3 }`, rather
  than one type parameter per variant. `ShieldedKeysByEpoch` requires `v10`: add
  `v10: ledgerV10.ZswapSecretKeys.fromSeed(seed)` to the keys a shielded wallet is started with.
  `CustomForkingUnshieldedWallet` takes its variants as the same record, and `ForkingUnshieldedWallet`,
  `ForkingUnshieldedWalletClass` and `ForkingUnshieldedVariants` take one record of sync updates.
  `CustomForkingDustWallet` takes its variants as the same record, and `ForkingDustWallet`, `ForkingDustWalletClass` and
  `ForkingDustVariants` take one record of sync updates. `DustKeysByEpoch` requires `v10`: add
  `v10: ledgerV10.DustSecretKey.fromSeed(dustSeed)` to the keys a dust wallet is started with. `FacadeKeysByEpoch`
  requires `v10`, ledger-v10's shielded and dust key objects, and a facade started from seeds derives them too.
  `ForkSimulator.init` takes `forks: { v9, v10 }`, each `{ block, version, translator }`, instead of `forkBlock`,
  `forkVersion` and `translator`, which become `forks.v9`; `forks.v9.block` must be above 0 and `forks.v10.block` above
  `forks.v9.block`. `advanceToFork` takes the fork to advance to, `'v9'` or `'v10'`, and the simulator exposes `forks`
  instead of `forkBlock` and `forkVersion`. The dust wallet's `DustProjectionsUpdate` (V2 and V3) gains a
  `VersionSignal` member: an exhaustive match over it needs that case. node-client's `TestTransactions` types are
  ledger-v10's, and its optional peer dependency is `@midnightntwrk/ledger-v10` instead of `@midnightntwrk/ledger-v9`.

### Minor Changes

- c419aa8: feat(node-client): add a fake Polkadot node to the testing entry

  `FakePolkadotNode` in `@midnightntwrk/wallet-sdk-node-client/testing`, and re-exported from
  `@midnightntwrk/wallet-sdk/node-client/testing`, stands in for `@polkadot/api` in unit tests, so a
  `PolkadotNodeClient`, or a submission service built on one, submits to a node whose answers a test sets: the statuses
  it reports (`submissionResult`), a refusal of the submission call, or calls that fail on a connected socket. Pass
  `FakePolkadotNode.shared.module` to `vi.mock('@polkadot/api', …)` and drive the same node from the test. Importing
  `/testing` also loads `TestTransactions`, so its optional peer dependencies (`@effect/platform`,
  `@midnightntwrk/ledger-v9`, `@midnightntwrk/wallet-sdk-prover-client`, `tar-stream`, `testcontainers`) must be
  installed.

### Patch Changes

- Updated dependencies [38c7ac3]
- Updated dependencies [9cb2369]
- Updated dependencies [9be9a24]
- Updated dependencies [c419aa8]
- Updated dependencies [413431a]
- Updated dependencies [0e5f095]
- Updated dependencies [0e5f095]
  - @midnightntwrk/wallet-sdk-address-format@4.0.2-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.0
  - @midnightntwrk/wallet-sdk-dust-wallet@6.0.0-rc.0
  - @midnightntwrk/wallet-sdk-shielded@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-abstractions@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-facade@6.0.0-rc.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-prover-client@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-node-client@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.2-rc.0
  - @midnightntwrk/wallet-sdk-runtime@2.0.2-rc.0

## 2.0.1

### Patch Changes

- 970bc1d: chore: upgrade `@midnightntwrk/ledger-v9` from `^1.0.0` to `1.0.2` and run proof server 9.0.2; ledger-v9's
  key material is unchanged (circuit generation 10). Test stacks move to node 2.1.101 and indexer 4.4.101.
- Updated dependencies [408947a]
- Updated dependencies [8bb4e6b]
- Updated dependencies [aaad829]
- Updated dependencies [5932cd8]
- Updated dependencies [970bc1d]
- Updated dependencies [a81da4c]
- Updated dependencies [173e4d8]
- Updated dependencies [6b9607d]
  - @midnightntwrk/wallet-sdk-dust-wallet@5.1.0
  - @midnightntwrk/wallet-sdk-facade@5.0.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.1
  - @midnightntwrk/wallet-sdk-shielded@4.0.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.1
  - @midnightntwrk/wallet-sdk-prover-client@2.0.1
  - @midnightntwrk/wallet-sdk-node-client@2.0.1
  - @midnightntwrk/wallet-sdk-utilities@1.3.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1
  - @midnightntwrk/wallet-sdk-runtime@2.0.1

## 2.0.1-rc.0

### Patch Changes

- 6bf13d8: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.2-rc.0 and `@midnightntwrk/zkir-v3` to 3.2.1, and run proof
  server 9.0.2-rc.1, the build that carries both; ledger-v9's key material is unchanged (circuit generation 10). Test
  stacks move to node 2.1.101 and indexer 4.4.101.
- Updated dependencies [408947a]
- Updated dependencies [8bb4e6b]
- Updated dependencies [aaad829]
- Updated dependencies [5932cd8]
- Updated dependencies [6bf13d8]
- Updated dependencies [a81da4c]
- Updated dependencies [173e4d8]
- Updated dependencies [6b9607d]
  - @midnightntwrk/wallet-sdk-dust-wallet@5.1.0-rc.0
  - @midnightntwrk/wallet-sdk-facade@5.0.1-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-prover-client@2.0.1-rc.0
  - @midnightntwrk/wallet-sdk-node-client@2.0.1-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.1-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1-rc.0
  - @midnightntwrk/wallet-sdk-runtime@2.0.1-rc.0

## 2.0.0

### Major Changes

- 9907a64: build: depend on the final ledger, zkir and proof server releases, all from `@midnightntwrk`

  - `@midnightntwrk/ledger-v9` `^1.0.0` (was `1.0.0-rc.7`). Its key material pins are those `midnight-ledger`
    `ledger-9.1.0.0` declares, the same circuits as `ledger-9.1.0.0-rc.7`.
  - `@midnightntwrk/ledger-v8` `^8.1.3` (was `@midnight-ntwrk/ledger-v8` `^8.1.0`), with the same key material as 8.1.0.
  - `@midnightntwrk/zkir-v2` `^2.2.0` (was `@midnight-ntwrk/zkir-v2` `2.2.0-rc.6`).
  - The testing helpers' proof server image is `9.0.0` (was `9.0.0-rc.10`).

  Every Midnight package the SDK depends on now installs from the public npmjs registry, without credentials.

  BREAKING CHANGE: ledger-v8 comes from `@midnightntwrk/ledger-v8`. An application that builds ledger-v8 objects and
  hands them to the wallet imports them from `@midnightntwrk/ledger-v8` as well; objects from
  `@midnight-ntwrk/ledger-v8` belong to a second copy of the ledger, which the wallet's own does not accept.

- 1e0ea94: Breaking changes since 1.x

  Hard-fork support: the wallets run `@midnightntwrk/ledger-v8` below the chain's `forks.v9` and
  `@midnightntwrk/ledger-v9` from it, and follow a live chain across that boundary, carrying balances, coins and
  transaction history over. This package re-exports the others, so their breaking changes reach it; the most visible
  are:

  - Wallets and the facade start from seeds (`WalletSeeds.fromMasterSeed`) or from each ledger version's keys, and no
    transacting method takes secret keys.
  - Transactions are `WalletTransaction` handles that carry the protocol version they were built for. Build your own
    with `./ledger/v8` or `./ledger/v9`, and seal them with `WalletTransaction.adopt`.
  - Signers are asynchronous (`SignSegment`), and keys and signatures are tagged `{ tag, value }` objects.
  - `FacadeState.pending` and the pending-transactions service are replaced by one lifecycle record per transaction:
    `FacadeState.lifecycle` and `facade.transactionLifecycleService`.
  - `FacadeState.isSynced` and `waitForSyncedState()` also wait for the indexer's reported tip to be checked against a
    node's finalized head, and keep waiting while the check finds the indexer behind the node or on another network.
  - `Roles.Metadata` is now `Roles.EcdsaUnshielded`.

  The `@midnightntwrk/wallet-sdk-facade` notes carry the migration guide, and each package's notes list its own changes.
  In this package itself:

  - `./capabilities/pendingTransactions` is now `./capabilities/transactionLifecycle`, with no alias.
  - `Capabilities.Simulator` and its helpers are now under `Capabilities.V8`, beside ledger-v9's under
    `Capabilities.V9`. Likewise the `./capabilities/simulation` subpath exports `V8`, `V9` and `ForkSimulator` in place
    of the unqualified `Simulator`, `SimulatorConfig`, `immediateBlockProducer` and the other helpers.
  - It depends on `@midnightntwrk/ledger-v8` `^8.1.3` and `@midnightntwrk/ledger-v9` `^1.0.0`, and on its sibling
    packages at exact versions.

### Minor Changes

- 1e0ea94: Additions since 1.x

  - `./ledger/v8` and `./ledger/v9` re-export each ledger version, for applications that build their own transactions.
  - `./shielded/v2`, `./dust/v2` and `./unshielded/v2` export the ledger-v9 variants beside the ledger-v8 `/v1`
    subpaths, and `./capabilities/codecs` exports `LedgerParametersCodec`.
  - The root exports `Signing` and `UnsupportedSignatureKindError`, and, through the packages it re-exports,
    `Token.night`, `parseTokenType`, `DustGenerationRates`, `asV8DustParameters` and `asV9DustParameters`, so token
    types, signatures and Dust parameters need no ledger import.

### Patch Changes

- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [2e933df]
- Updated dependencies [9907a64]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [d898335]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0
  - @midnightntwrk/wallet-sdk-facade@5.0.0
  - @midnightntwrk/wallet-sdk-node-client@2.0.0
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.0
  - @midnightntwrk/wallet-sdk-hd@4.0.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0
  - @midnightntwrk/wallet-sdk-runtime@2.0.0

## 2.0.0-rc.3

### Patch Changes

- Updated dependencies [2e933df]
- Updated dependencies [d898335]
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-rc.2
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-rc.3
  - @midnightntwrk/wallet-sdk-facade@5.0.0-rc.3
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.3
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.3

## 2.0.0-rc.2

### Major Changes

- 1e0ea94: Breaking changes since 1.x

  Hard-fork support: the wallets run `@midnight-ntwrk/ledger-v8` below the chain's `forks.v9` and
  `@midnightntwrk/ledger-v9` from it, and follow a live chain across that boundary, carrying balances, coins and
  transaction history over. This package re-exports the others, so their breaking changes reach it; the most visible
  are:

  - Wallets and the facade start from seeds (`WalletSeeds.fromMasterSeed`) or from each ledger version's keys, and no
    transacting method takes secret keys.
  - Transactions are `WalletTransaction` handles that carry the protocol version they were built for. Build your own
    with `./ledger/v8` or `./ledger/v9`, and seal them with `WalletTransaction.adopt`.
  - Signers are asynchronous (`SignSegment`), and keys and signatures are tagged `{ tag, value }` objects.
  - `FacadeState.pending` and the pending-transactions service are replaced by one lifecycle record per transaction:
    `FacadeState.lifecycle` and `facade.transactionLifecycleService`.
  - `FacadeState.isSynced` and `waitForSyncedState()` also wait for the indexer's reported tip to be checked against a
    node's finalized head, and keep waiting while the check finds the indexer behind the node or on another network.
  - `Roles.Metadata` is now `Roles.EcdsaUnshielded`.

  The `@midnightntwrk/wallet-sdk-facade` notes carry the migration guide, and each package's notes list its own changes.
  In this package itself:

  - `./capabilities/pendingTransactions` is now `./capabilities/transactionLifecycle`, with no alias.
  - `Capabilities.Simulator` and its helpers are now under `Capabilities.V8`, beside ledger-v9's under
    `Capabilities.V9`. Likewise the `./capabilities/simulation` subpath exports `V8`, `V9` and `ForkSimulator` in place
    of the unqualified `Simulator`, `SimulatorConfig`, `immediateBlockProducer` and the other helpers.
  - It depends on `@midnight-ntwrk/ledger-v8` `^8.1.0` and `@midnightntwrk/ledger-v9` `1.0.0-rc.7`, and on its sibling
    packages at exact versions.

### Minor Changes

- 1e0ea94: Additions since 1.x

  - `./ledger/v8` and `./ledger/v9` re-export each ledger version, for applications that build their own transactions.
  - `./shielded/v2`, `./dust/v2` and `./unshielded/v2` export the ledger-v9 variants beside the ledger-v8 `/v1`
    subpaths, and `./capabilities/codecs` exports `LedgerParametersCodec`.
  - The root exports `Signing` and `UnsupportedSignatureKindError`, and, through the packages it re-exports,
    `Token.night`, `parseTokenType`, `DustGenerationRates`, `asV8DustParameters` and `asV9DustParameters`, so token
    types, signatures and Dust parameters need no ledger import.

### Patch Changes

- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.2
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-rc.2
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-rc.2
  - @midnightntwrk/wallet-sdk-facade@5.0.0-rc.2
  - @midnightntwrk/wallet-sdk-hd@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-runtime@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.2
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.2
  - @midnightntwrk/wallet-sdk-utilities@1.3.0-rc.1

## 2.0.0-rc.1

### Major Changes

- 7ee351c: feat(unshielded-wallet)!: cross-check the indexer's reported tip against the node's finalized head

  The unshielded wallet no longer takes the indexer's word that it is synced. It polls a node's finalized head (every 30
  seconds by default) and checks that indexer and node name the same block at the newest height both have passed;
  genesis is the height-zero case. The node is `nodeClientConnection`, falling back to `relayURL`; a wallet naming
  neither is not checked. Tune with `livenessConfiguration` and `livenessPollInterval`.

  The result is an `IndexerLiveness` verdict on `SyncProgress`. `Behind`, `Unknown` and `WrongNetwork` block completion;
  `InSync`, `Ahead`, `Unavailable` and `Skipped` do not. A failed poll keeps a `Behind` or `WrongNetwork` verdict, so a
  node outage cannot release a caller waiting on a stale indexer. A verdict is republished only when it changes
  (`IndexerLiveness.equivalent`), not on every poll. This detects staleness, not withholding. The shielded and dust
  wallets are not gated (#743).

  ### Fixes
  - Unshielded `isConnected` clears when the indexer subscription drops or completes, and the subscription is rebuilt in
    both cases; it previously latched `true` (#743).
  - `api.rpc` calls (`getGenesis()`) work right after node client creation.
  - Node connection failures are typed errors, no longer defects.
  - A finite `reconnectionTimeout` also bounds the initial connection and retries within it, so a restarting node
    connects on a later attempt instead of failing the build.
  - The unshielded sync retry backoff is really capped at two minutes; it previously kept doubling until it stopped
    retrying (#742).

  BREAKING CHANGE (`wallet-sdk`, `wallet-sdk-facade`, `wallet-sdk-unshielded-wallet`): `isStrictlyComplete()`,
  `isCompleteWithin()`, `FacadeState.isSynced` and `waitForSyncedState()` now also need a first liveness verdict that
  does not block. On by default for every wallet with a `relayURL`. Against a stale indexer `waitForSyncedState()`
  neither rejects nor times out; race it against your own deadline and read `progress.indexerLiveness` (see the
  `indexer-liveness` docs snippet). `SyncProgressData` gains a required `indexerLiveness` field, defaulted by
  `createSyncProgress()`. Sync types are parameterised on `SyncUpdate`, a superset of `WalletSyncUpdate`.

  BREAKING CHANGE (`wallet-sdk-unshielded-wallet`): `SyncService.livenessUpdates` is required. A custom source with
  nothing to check emits one `IndexerLiveness.Skipped({ reason: 'no-liveness-feed' })` and ends. `SimulatorSyncUpdate`
  now includes a liveness update.

  BREAKING CHANGE (`wallet-sdk-node-client`): `NodeClient.Service` gains required `getFinalizedBlock()`,
  `getGenesisHash()` and `getBlockHashAt(height)`; `getBlockHashAt` returns `Option.none` for a height with no block.
  Only implementers are affected.

  `wallet-sdk-abstractions` adds `IndexerLiveness`: the verdict type, `evaluate` and `evaluateTips` for comparing an
  indexer against a node, `blocksSyncCompletion`, `equivalent` and `sameBlockHash`.

  `wallet-sdk-capabilities` adds the liveness check: `LivenessServiceImpl`, `LivenessReads` (`indexerTip`,
  `finalizedBlock`, `indexerBlockHashAt`, `nodeBlockHashAt`), `makeDefaultLivenessReads`,
  `DEFAULT_LIVENESS_CONFIGURATION` and `DEFAULT_POLL_INTERVAL`.

### Patch Changes

- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [d0f38b3]
- Updated dependencies [56542fa]
- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [1660f24]
- Updated dependencies [f1d84a7]
- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-rc.1
  - @midnightntwrk/wallet-sdk-facade@5.0.0-rc.1
  - @midnightntwrk/wallet-sdk-runtime@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.1

## 2.0.0-rc.0

### Patch Changes

- db9102e: chore: cut the first 2.x release candidate — republish the v2 line under the `rc` dist-tag
- Updated dependencies [db9102e]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-facade@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-hd@3.1.0-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-runtime@1.1.0-rc.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-rc.0

## 2.0.0-beta.4

### Patch Changes

- ac825c0: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.0-rc.5 (proof server stays at 9.0.0-rc.7, the build
  ledger-v9 rc.5 declares)
- Updated dependencies [48aaef5]
- Updated dependencies [83eb454]
- Updated dependencies [94c69ec]
- Updated dependencies [7025e69]
- Updated dependencies [3ccc26e]
- Updated dependencies [0bf816a]
- Updated dependencies [a621abc]
- Updated dependencies [a12155a]
- Updated dependencies [59e9260]
- Updated dependencies [ac825c0]
- Updated dependencies [3ccc26e]
- Updated dependencies [12ca8b1]
  - @midnightntwrk/wallet-sdk-hd@3.1.0-beta.3
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.4
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-beta.2
  - @midnightntwrk/wallet-sdk-facade@5.0.0-beta.4
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.4
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.4
  - @midnightntwrk/wallet-sdk-runtime@1.1.0-beta.2

## 2.0.0-beta.3

### Major Changes

- b9c1150: Hard-fork support. A wallet runs `@midnight-ntwrk/ledger-v8` below the chain's fork version and
  `@midnightntwrk/ledger-v9` from it, and follows a live chain across that boundary: balances, coins and transaction
  history survive the crossing, and a wallet restored from a snapshot crosses too. Applications no longer import a
  ledger package directly.

  ### Breaking: configuration
  - `forks: { v9 }` is the protocol version from which ledger-v9 reads the chain. `ProtocolVersion.V9NativeForkVersion`
    (2000000) is the value a 2.x node reports, and `ProtocolVersion.V9NativeForkSchedule` is
    `{ v9: V9NativeForkVersion }`. The facade presets it as `DefaultForkSchedule` when `forks` is left out of the
    configuration and hands the completed configuration to every factory in `InitParams`;
    `WalletFacade.resolveConfiguration(configuration)` returns the same for code outside a factory. `ShieldedWallet`,
    `UnshieldedWallet` and `DustWallet` require `forks`.
  - `provers: { v8?, v9 }` names a proving backend per ledger version, each `{ kind: 'server', url }` or
    `{ kind: 'wasm' }`. `provingServerUrl` remains the shorthand for one proof server under both keys; `provers` wins
    when both are given, and naming neither fails with `ProvingConfigurationError`. A transaction whose version has no
    backend fails with `UnsupportedProvingVersionError`. No published proof-server image serves both ledger versions, so
    a chain with ledger-v8 history wants a server per key; the in-process prover serves both.
  - `chainVersionProbe` (optional, all three wallets) asks on every start which protocol version the chain's first block
    was produced under, so the wallet starts on the matching ledger version; the default asks the indexer. A failed
    probe never fails a start: the wallet starts on ledger-v8 and crosses on its first synced update.

  ### Breaking: starting a wallet
  - Wallets start from seeds. `WalletSeeds.fromMasterSeed(masterSeed, { account?, addressIndex?, unshieldedRole? })`
    derives the shielded, dust and unshielded seeds and throws `SeedDerivationError` for a seed it cannot read.
    `ShieldedWallet(...)` and `DustWallet(...)` gain `startWithSeed(seed)` and `startWithKeys({ v8, v9 })`, both
    returning a `Promise`; `startWithSecretKeys` and `startWithSecretKey` are removed. The unshielded
    `startWithPublicKey` also returns a `Promise`. The single-ledger `CustomShieldedWallet` and `CustomDustWallet` keep
    their synchronous starts and cannot cross a fork.
  - `WalletFacade.start` takes `WalletSeeds` or `FacadeKeysByEpoch`
    (`{ v8: { shielded, dust }, v9: { shielded, dust } }`), and its third argument is now `{ manualSync?: boolean }`;
    `doSync` takes the same start material.
  - The `secretKeys` parameter is gone from every transaction-building method. A stopped wallet drops its key material,
    so transacting after `stop()` fails with `MissingStartAuxError`.
  - `DustWallet(...).startWithSeed(seed, dustParameters?)` and `DefaultDustConfiguration.dustParameters` take a plain
    `DustGenerationRates` object and default to the ledger's initial parameters.
  - Snapshots restore on whichever ledger version wrote them. `tryRestore` returns the reason a snapshot cannot be read
    instead of throwing; the dust wallet adds `peekProtocolVersion` and `UnsupportedSnapshotVersionError`; the shielded
    `Restore` and unshielded `UnshieldedRestore` namespaces inspect a snapshot.

  ### Breaking: transactions carry the version that built them
  - Every facade and wallet method that took or returned a ledger transaction now uses `WalletTransaction`, a handle
    that records the protocol version the transaction was built for. A handle for the other ledger version is refused
    with `ProtocolVersionMismatchError`. Applications that build their own transactions import
    `@midnightntwrk/wallet-sdk/ledger/v8` or `/ledger/v9` and seal the result with
    `WalletTransaction.adopt('Unproven', tx, protocolVersion)`; handles serialize with `toWire` and `fromWire`.
  - `finalizeTransaction` and `finalizeRecipe` stamp the version the transaction was authored at, not the version
    reached while it was being proved. If the chain moved to the other ledger version during proving, they fail with
    `ProtocolVersionMismatchError` and release the coins the transaction had reserved.
  - `FacadeState.pending` is an array of `{ transaction, submittedAt, authoredFor, status }`, with `status` one of
    `Submitted`, `Confirmed`, `Rejected` or `Orphaned`. A transaction still pending when the chain crosses is orphaned:
    it can never be included, so its coins are released and history records the rejection with reason
    `orphaned-by-protocol-upgrade`. `revert` and `revertTransaction` accept an optional reason.
  - A verdict that arrives after a transaction has already landed, such as a late pending-status check, an expired TTL
    or the protocol upgrade orphaning it, clears the pending entry rather than recording a rejection, and an included
    failure still releases the coins it had reserved. History storage implementations must give a recorded inclusion
    precedence over a later rejection: `gotRejected` writes nothing for a transaction a finalized entry already covers,
    `gotFinalized` clears every pending or rejected entry it covers under another hash, and
    `TransactionHistoryStorage.coversTransaction` is the predicate. `mergeWalletEntries` keeps a finalized entry over an
    incoming rejected one.
  - The facade recipes and `BlockData` gain a required `protocolVersion`. Proving, validation and ledger-parameter reads
    route on the transaction's version.

  ### Behaviour at the fork
  - `FacadeState.protocolVersion`, `activeProtocolVersion` and `protocol` report where the wallets are: `Settled`
    (`{ version }`) or `Crossing` (`{ from, to, behind }`).
  - The shielded wallet carries its coins across at their positions in the commitment tree. Commitments and nullifiers
    are recomputed on the first synced update after the crossing, so until then `balances`, `availableCoins` and
    `pendingCoins` read empty. Coins booked for a ledger-v8 transaction still in flight at the crossing are released in
    that same update, since nothing on ledger-v9 can include that transaction; its change outputs stay in
    `pendingOutputs` and overstate the pending balance. The dust wallet starts empty and rebuilds from the chain.
    Unshielded UTxOs booked by transactions still pending return to the available balance.
  - A wallet with no traffic of its own still notices the fork. The unshielded wallet reads the version off its sync
    progress; the shielded and dust wallets re-ask the chain's tip on a timer
    (`DefaultSyncConfiguration.versionWatch.intervalMs`, default 30 s, zero or less disables). The recorded protocol
    version only ever increases.
  - Carried Night UTxOs cross with `registeredForDustGeneration: false`, matching what the indexer reports, so
    re-register them on ledger-v9. `claimableFeePayment(dustState, nightUtxos, now)` gives the amount
    `waitForGeneratedDust` waits on.
  - Known limitations: the dust projections-based fast sync does not hand over at a fork on its own, and a fresh dust
    wallet on a chain that forked over history replays the ledger-v8 dust events before crossing.

  ### Breaking: renamed exports

  Everything typed by one ledger version now says which in its name, so the ledger-v8 counterparts can sit next to it.
  In `@midnightntwrk/wallet-sdk-capabilities/proving` and `/validation`, also reachable through
  `@midnightntwrk/wallet-sdk/capabilities/proving`:

  | Before                                                               | After                                                            |
  | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
  | `fromProvingProvider`, `fromProvingProviderEffect`                   | `fromV9ProvingProvider`, `fromV9ProvingProviderEffect`           |
  | `makeServerProvingService`, `makeServerProvingServiceEffect`         | `makeV9ServerProvingService`, `makeV9ServerProvingServiceEffect` |
  | `makeWasmProvingService`, `makeWasmProvingServiceEffect`             | `makeV9WasmProvingService`, `makeV9WasmProvingServiceEffect`     |
  | `UnboundTransaction`                                                 | `V9UnboundTransaction`                                           |
  | `AnyValidatableTransaction`                                          | `AnyV9ValidatableTransaction`                                    |
  | `makeDefaultValidationService`, `makeDefaultValidationServiceEffect` | `makeV9ValidationService`, `makeV9ValidationServiceEffect`       |

  `@midnightntwrk/wallet-sdk-shielded` re-exports `V9UnboundTransaction` in place of `UnboundTransaction`. The versioned
  `makeDefaultVersionedValidationService` and `makeDefaultVersionedValidationServiceEffect` keep their names.

  ### Breaking: package APIs

  For code that composes wallets or test fixtures by hand.

  - Each wallet package exports the ledger-v8 wallet on `./v1` and the ledger-v9 wallet on `./v2` (`shielded/v1`,
    `shielded/v2`, and likewise `dust` and `unshielded`, in `@midnightntwrk/wallet-sdk`), with `V1`- and `V2`-named
    exports. The dust `./v1` has no projections-based fast sync; the unshielded `./v1` has its own `createKeystore`
    taking a plain `Uint8Array`, and no ECDSA. Both subpaths export a `Migration` namespace, and their builders gain
    `withStartAux`, `withStartAuxDefaults`, `withMigration` and `withMigrationDefaults`.
  - `ShieldedWalletState`, `DustWalletState` and `UnshieldedWalletState` lose `capabilities`, `services` and `mapState`;
    `fromVariant` replaces it. Shielded `BalancingResult` is renamed `ShieldedBalancingResult`.
    `DefaultShieldedConfiguration`, `DefaultDustConfiguration` and `DefaultUnshieldedConfiguration` are declared by each
    package; the testkit's configuration types follow.
  - Sync updates are tagged unions (`_tag` for shielded and dust, `type` for unshielded) with a `VersionSignal` member.
    A custom sync capability receives the protocol-version range it owns as a third `applyUpdate` argument and must
    leave updates beyond it unapplied.
  - Capabilities: proving and validation are `VersionedProvingService` and `VersionedValidationService`
    (`validateTx(tx, protocolVersion, options)`); `makeDefaultVersionedProvingService` and
    `makeDefaultVersionedValidationService` take the fork schedule as their second argument, and `ProvingBackends` is
    the type of `provers`. A backend handed the other ledger version's transaction fails with
    `ProvingEpochMismatchError`. New subpaths `./chainVersion` (`makeIndexerChainVersionProbe`), `./codecs`
    (`LedgerParametersCodec`) and `./signatures` (`Signing`). Pending transactions are versioned:
    `addPendingTransaction(tx, protocolVersion)` and `orphanBeyond(chainNow)`. Simulation has a simulator per ledger
    version, `V8` and `V9`, and `ForkSimulator` drives one chain across a boundary.
  - Abstractions: `ProtocolVersion.ForkSchedule`, `ProtocolVersion.Registry` and `ProtocolVersion.epochOf`;
    `ProtocolState` requires a `variantTag`. Runtime: `withVariant(sinceVersion, builder, configuration?)`,
    `VariantContext.activationRange` and `Runtime.onVariantActivation`. Indexer client: `protocolVersion` on
    `BlockHash`, `DustLedgerEvents`, `DustNullifierTransactions` and the unshielded progress frame, and the id-only
    subscriptions `ZswapEventTip` and `DustLedgerEventTip`. Prover client: `asV8ProvingProvider()` next to
    `asV9ProvingProvider()`, and `WasmProver.makeDefaultKeyMaterialProvider({ circuits })` to pick the circuit line.
  - `@midnightntwrk/wallet-sdk` gains the `ledger/v8`, `ledger/v9` and `capabilities/codecs` subpaths, and its root
    exports `Token.night`, `parseTokenType`, `Signing`, and `DustGenerationRates` with `asV8DustParameters` and
    `asV9DustParameters`, so token types, signatures and dust parameters need no ledger import.

  ### Dependencies
  - `@midnightntwrk/ledger-v9` `1.0.0-rc.4`. Its dust spend circuit differs from rc.3, so run proof server `9.0.0-rc.7`,
    the build the rc.4 ledger declares; the `./testing` containers in `@midnightntwrk/wallet-sdk-utilities` default to
    it.
  - `@midnight-ntwrk/ledger-v8` is a runtime dependency of the capabilities, wallet, facade, prover-client, testkit and
    umbrella packages, so browser bundles load two ledger WASM modules.

### Patch Changes

- Updated dependencies [5d25685]
- Updated dependencies [1cf94a3]
- Updated dependencies [5d25685]
- Updated dependencies [b9c1150]
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-beta.2
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.3
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.3
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-beta.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.3
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.3
  - @midnightntwrk/wallet-sdk-facade@5.0.0-beta.3
  - @midnightntwrk/wallet-sdk-hd@3.1.0-beta.2
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.3
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.3
  - @midnightntwrk/wallet-sdk-runtime@1.1.0-beta.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.3
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-beta.0

## 2.0.0-beta.2

### Patch Changes

- 3c06af2: chore: upgrade ledger to 1.0.0-rc.3
- Updated dependencies [1f7aaca]
- Updated dependencies [3c06af2]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-facade@5.0.0-beta.2
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.2
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.2
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.2

## 2.0.0-beta.1

### Patch Changes

- 1eaad77: Pin internal `@midnightntwrk/wallet-sdk-*` dependencies to exact versions instead of caret ranges. A caret
  range on a prerelease base (e.g. `^5.0.0-beta.0`) satisfies canary snapshots published on the same `major.minor.patch`
  (`5.0.0-canary.*`), and since `canary` sorts above `beta`/`alpha`, installing a prerelease pulled canary builds of the
  sibling packages. Exact pins make published releases resolve to a single coherent set regardless of what snapshots
  exist on the registry.
- 057701e: fix: pins internal dependencies
- Updated dependencies [e89ab0b]
- Updated dependencies [1eaad77]
- Updated dependencies [057701e]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-beta.0
  - @midnightntwrk/wallet-sdk-facade@5.0.0-beta.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.1
  - @midnightntwrk/wallet-sdk-indexer-client@1.3.0-beta.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.1
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.1
  - @midnightntwrk/wallet-sdk-runtime@1.0.6-beta.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-hd@3.1.0-beta.1

## 2.0.0-beta.0

### Major Changes

- ce4cd19: Migrate from `@midnight-ntwrk/ledger-v8` to `@midnightntwrk/ledger-v9`.

  Ledger v9 changes `SigningKey`, `SignatureVerifyingKey`, and `Signature` from plain strings (implicitly schnorr) to
  tagged objects (`{ tag: 'schnorr' | 'ecdsa', value }`), adding ecdsa support alongside schnorr. Consequences for SDK
  users:

  - `createKeystore` now takes an `UnshieldedSecretKey` (`{ kind: 'schnorr' | 'ecdsa', secret }`) instead of a raw
    `Uint8Array` seed, and `UnshieldedKeystore.getPublicKey()` / `PublicKey.publicKey` return the tagged
    `SignatureVerifyingKey`.
  - Serialized unshielded wallet state now stores the verifying key together with its signature kind. Snapshots produced
    with the v8-based SDK (plain-string key) still deserialize and default to `schnorr`.
  - Own-input extraction (used by transaction revert) compares verifying keys structurally, and dust
    generation/registration signing wraps signatures in the v9 `SignatureEnabled` marker.

  Consumers must resolve `@midnightntwrk/ledger-v9` instead of `@midnight-ntwrk/ledger-v8`.

### Patch Changes

- Updated dependencies [2e616b1]
- Updated dependencies [3ee8186]
- Updated dependencies [44bbcae]
- Updated dependencies [ef16433]
- Updated dependencies [ce4cd19]
- Updated dependencies [44bbcae]
- Updated dependencies [ce4cd19]
- Updated dependencies [89d54b6]
- Updated dependencies [ef16433]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.4-beta.0
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.0
  - @midnightntwrk/wallet-sdk-hd@3.1.0-beta.0
  - @midnightntwrk/wallet-sdk-facade@5.0.0-beta.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.0
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.0
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.0

## 1.2.0

### Minor Changes

- a4e049d: Republish the barrel package to track the latest sibling versions shipped in this release (facade,
  dust-wallet, shielded, indexer-client, prover-client, node-client, runtime, hd, and the new testkit). No API changes
  to the barrel itself — the version bump keeps the `@midnightntwrk/wallet-sdk` release line aligned with the underlying
  packages it re-exports.

### Patch Changes

- Updated dependencies [dff5706]
- Updated dependencies [7111b55]
- Updated dependencies [54a9c4d]
- Updated dependencies [417d042]
- Updated dependencies [e0097fc]
- Updated dependencies [81ae094]
- Updated dependencies [0b41e11]
  - @midnightntwrk/wallet-sdk-dust-wallet@4.2.0
  - @midnightntwrk/wallet-sdk-facade@4.1.0
  - @midnightntwrk/wallet-sdk-prover-client@1.2.3
  - @midnightntwrk/wallet-sdk-shielded@3.0.2
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.3
  - @midnightntwrk/wallet-sdk-hd@3.0.3
  - @midnightntwrk/wallet-sdk-node-client@1.1.3
  - @midnightntwrk/wallet-sdk-runtime@1.0.5

## 1.1.0

### Minor Changes

- db8db9c: Barrel-export every non-ignored wallet-sdk package. Adds `indexer-client`, `node-client`, `prover-client`,
  `runtime`, and `utilities` as new subpath entry points (each matching their package folder name), and surfaces every
  nested subpath those packages already expose (`/v1`, `/effect`, `/abstractions`, `/balancer`, `/pendingTransactions`,
  `/proving`, `/simulation`, `/submission`, `/networking`, `/types`, `/testing`). The main entry point now also
  re-exports `prover-client` and `utilities` flat, plus namespaced `Capabilities`, `IndexerClient`, `NodeClient`, and
  `Runtime` (namespaced to avoid name collisions with other packages). Legacy `/proving` and `/testing` aliases remain
  for backwards compatibility.

### Patch Changes

- Updated dependencies [0fd0062]
- Updated dependencies [6e187fe]
- Updated dependencies [8004393]
- Updated dependencies [7452e96]
- Updated dependencies [25f58b4]
  - @midnightntwrk/wallet-sdk-dust-wallet@4.1.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@3.1.0
  - @midnightntwrk/wallet-sdk-utilities@1.2.0
  - @midnightntwrk/wallet-sdk-facade@4.0.1
  - @midnightntwrk/wallet-sdk-address-format@3.1.2
  - @midnightntwrk/wallet-sdk-capabilities@3.3.1
  - @midnightntwrk/wallet-sdk-node-client@1.1.2
  - @midnightntwrk/wallet-sdk-prover-client@1.2.2
  - @midnightntwrk/wallet-sdk-shielded@3.0.1
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.2
  - @midnightntwrk/wallet-sdk-runtime@1.0.4

## 1.0.0

### Major Changes

- 471583c: First release of wallet-sdk barrel package

### Minor Changes

- 93492c0: Add a proper barrel package to the wallet sdk

### Patch Changes

- Updated dependencies [e57a94b]
- Updated dependencies [c1ae369]
- Updated dependencies [55715af]
- Updated dependencies [eba8e08]
- Updated dependencies [6e67871]
- Updated dependencies [3763803]
- Updated dependencies [8383f7b]
- Updated dependencies [1f794fa]
- Updated dependencies [0db3290]
- Updated dependencies [0529e6a]
- Updated dependencies [7f82432]
- Updated dependencies [aaa0bf1]
  - @midnightntwrk/wallet-sdk-capabilities@3.3.0
  - @midnightntwrk/wallet-sdk-facade@4.0.0
  - @midnightntwrk/wallet-sdk-dust-wallet@4.0.0
  - @midnightntwrk/wallet-sdk-shielded@3.0.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@3.0.0
  - @midnightntwrk/wallet-sdk-abstractions@2.1.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.1
  - @midnightntwrk/wallet-sdk-utilities@1.1.1
  - @midnightntwrk/wallet-sdk-hd@3.0.2
