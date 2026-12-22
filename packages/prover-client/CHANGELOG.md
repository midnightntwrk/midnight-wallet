# @midnightntwrk/wallet-sdk-prover-client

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

### Patch Changes

- Updated dependencies [9be9a24]
  - @midnightntwrk/wallet-sdk-utilities@1.3.2-rc.0

## 2.0.1

### Patch Changes

- 970bc1d: chore: upgrade `@midnightntwrk/ledger-v9` from `^1.0.0` to `1.0.2` and run proof server 9.0.2; ledger-v9's
  key material is unchanged (circuit generation 10). Test stacks move to node 2.1.101 and indexer 4.4.101.
- a81da4c: fix(prover-client): prove a transaction with more proofs than a proof server queues

  A transaction with more proofs than a proof server has room for in its queue used to have the proofs past that refused
  with `Job Queue full`, which failed the whole transaction. The HTTP prover client now does two things about it.

  It has at most 10 requests waiting at a proof server at once, unless `maxConcurrentRequests` says otherwise; requests
  past the cap are held back and sent as earlier ones are answered. `HttpProverClient.create` and
  `HttpProverClient.layer` can now also fail with `InvalidMaxConcurrentRequestsError`, when `maxConcurrentRequests` is
  not a whole number of at least one; `fromV8ProvingProviderEffect` and `fromV9ProvingProviderEffect` in capabilities
  accept a provider that fails that way. A wallet sets the cap per proof server backend, with `maxConcurrentRequests`
  beside `url` in `provers`, and `ServerProvingConfiguration` takes it too; `provingServerUrl` always uses the default.
  A backend keeps one client, so the cap holds across the transactions it is proving at once.

  It sends a request again when the proof server could not take it: when its queue was full (HTTP 429), which is what
  carries a transaction through a proof server that other clients are also using, and on HTTP 502, 503 and 504, which
  used to be sent again only when the reply broke off before it could be read. It waits 1 second, doubling up to 10
  seconds, for 5 minutes in all, unless `retrySchedule` says otherwise. Any other reply still fails the request at once.
  A request the proof server has not answered within 10 minutes is given up, which fails the proof.

- 6b9607d: fix(prover-client): prove ZKIR v3 circuits in process

  The in-process prover (`WasmProver`, and the wasm proving services built on it) now proves contract circuits compiled
  with compactc 0.36.0 or later, which emit ZKIR v3 only. Before, every such circuit failed with
  `expected one of 'ir-source[v2-generic]' or 'ir-source[v2]', got 'ir-source[v3-generic]'`. Each proof now runs on the
  runtime its circuit was compiled for, read from the circuit's serialization header: ZKIR v3 circuits on
  `@midnightntwrk/zkir-v3`, everything else on `@midnightntwrk/zkir-v2` as before, so the wallet's own zswap and Dust
  circuits, which are still ZKIR v2, prove unchanged. The package now depends on `@midnightntwrk/zkir-v3` `^3.2.1`,
  whose runtime is loaded only when a ZKIR v3 circuit is proved. Key material is still looked up once per proof.

- Updated dependencies [970bc1d]
  - @midnightntwrk/wallet-sdk-utilities@1.3.1

## 2.0.1-rc.0

### Patch Changes

- 6bf13d8: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.2-rc.0 and `@midnightntwrk/zkir-v3` to 3.2.1, and run proof
  server 9.0.2-rc.1, the build that carries both; ledger-v9's key material is unchanged (circuit generation 10). Test
  stacks move to node 2.1.101 and indexer 4.4.101.
- a81da4c: fix(prover-client): prove a transaction with more proofs than a proof server queues

  A transaction with more proofs than a proof server has room for in its queue used to have the proofs past that refused
  with `Job Queue full`, which failed the whole transaction. The HTTP prover client now does two things about it.

  It has at most 10 requests waiting at a proof server at once, unless `maxConcurrentRequests` says otherwise; requests
  past the cap are held back and sent as earlier ones are answered. `HttpProverClient.create` and
  `HttpProverClient.layer` can now also fail with `InvalidMaxConcurrentRequestsError`, when `maxConcurrentRequests` is
  not a whole number of at least one; `fromV8ProvingProviderEffect` and `fromV9ProvingProviderEffect` in capabilities
  accept a provider that fails that way. A wallet sets the cap per proof server backend, with `maxConcurrentRequests`
  beside `url` in `provers`, and `ServerProvingConfiguration` takes it too; `provingServerUrl` always uses the default.
  A backend keeps one client, so the cap holds across the transactions it is proving at once.

  It sends a request again when the proof server could not take it: when its queue was full (HTTP 429), which is what
  carries a transaction through a proof server that other clients are also using, and on HTTP 502, 503 and 504, which
  used to be sent again only when the reply broke off before it could be read. It waits 1 second, doubling up to 10
  seconds, for 5 minutes in all, unless `retrySchedule` says otherwise. Any other reply still fails the request at once.
  A request the proof server has not answered within 10 minutes is given up, which fails the proof.

- 6b9607d: fix(prover-client): prove ZKIR v3 circuits in process

  The in-process prover (`WasmProver`, and the wasm proving services built on it) now proves contract circuits compiled
  with compactc 0.36.0 or later, which emit ZKIR v3 only. Before, every such circuit failed with
  `expected one of 'ir-source[v2-generic]' or 'ir-source[v2]', got 'ir-source[v3-generic]'`. Each proof now runs on the
  runtime its circuit was compiled for, read from the circuit's serialization header: ZKIR v3 circuits on
  `@midnightntwrk/zkir-v3`, everything else on `@midnightntwrk/zkir-v2` as before, so the wallet's own zswap and Dust
  circuits, which are still ZKIR v2, prove unchanged. The package now depends on `@midnightntwrk/zkir-v3` `^3.2.0`,
  whose runtime is loaded only when a ZKIR v3 circuit is proved. Key material is still looked up once per proof.

- Updated dependencies [6bf13d8]
  - @midnightntwrk/wallet-sdk-utilities@1.3.1-rc.0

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

  - `HttpProverClient`, `proveTransaction` and `asProvingProvider()` work with `@midnightntwrk/ledger-v9` transactions.
    `ProverClient.Service` adds `asV8ProvingProvider()` and `asV9ProvingProvider()`, which implementers must provide.
  - `WasmProver.makeDefaultKeyMaterialProvider()` serves ledger-v9's key material (circuit generation 10); 1.x served
    ledger-v8's. For ledger-v8, use `WasmProver.makeV8KeyMaterialProvider()` (generation 9).
  - Depends on `@midnightntwrk/ledger-v9` `^1.0.0` beside `@midnightntwrk/ledger-v8`, on `@midnightntwrk/zkir-v2`
    `^2.2.0`, and on `@effect/platform` `^0.97`.

### Minor Changes

- 1e0ea94: Additions since 1.x

  - `WasmProver.makeV8KeyMaterialProvider()` and `WasmProver.makeV9KeyMaterialProvider()` read each ledger version's key
    material from `https://srs.midnight.network/`, the host the ledger's own data provider reads. `KeyMaterialConfig`'s
    `source` reads the same files from a host of your own, such as a mirror or a browser page's own origin.

### Patch Changes

- 1e0ea94: Fixes and other changes since 1.x

  - The bundled key material providers (`makeDefaultKeyMaterialProvider`, `makeV8KeyMaterialProvider`,
    `makeV9KeyMaterialProvider`) check what they read before it is used. Every file is checked against the SHA-256 its
    ledger release declares, and a mismatch fails with `KeyMaterialIntegrityError`. An error answer from the host is no
    longer taken for key material: it fails with `KeyMaterialFetchError` (5xx and 429 answers are retried first), and an
    unreachable host fails with `KeyMaterialTransferError` (also retried). A parameter size the ledger does not publish
    fails with `UnknownPublicParametersError`. Through `proveTransaction` they surface as a `ClientError` whose `cause`
    is the ledger's own error, which names the key material error in its message. These providers need Web Crypto.
  - The default key material is read from the ledger's public host rather than a development bucket.

- Updated dependencies [9907a64]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
  - @midnightntwrk/wallet-sdk-utilities@1.3.0

## 2.0.0-rc.1

### Major Changes

- 1e0ea94: Breaking changes since 1.x

  - `HttpProverClient`, `proveTransaction` and `asProvingProvider()` work with `@midnightntwrk/ledger-v9` transactions.
    `ProverClient.Service` adds `asV8ProvingProvider()` and `asV9ProvingProvider()`, which implementers must provide.
  - `WasmProver.makeDefaultKeyMaterialProvider()` serves ledger-v9's key material (circuit generation 10); 1.x served
    ledger-v8's. For ledger-v8, use `WasmProver.makeV8KeyMaterialProvider()` (generation 9).
  - Depends on `@midnightntwrk/ledger-v9` `1.0.0-rc.7` beside `@midnight-ntwrk/ledger-v8`, on `@midnight-ntwrk/zkir-v2`
    `2.2.0-rc.6`, and on `@effect/platform` `^0.97`.

### Minor Changes

- 1e0ea94: Additions since 1.x

  - `WasmProver.makeV8KeyMaterialProvider()` and `WasmProver.makeV9KeyMaterialProvider()` read each ledger version's key
    material from `https://srs.midnight.network/`, the host the ledger's own data provider reads. `KeyMaterialConfig`'s
    `source` reads the same files from a host of your own, such as a mirror or a browser page's own origin.

### Patch Changes

- 1e0ea94: Fixes and other changes since 1.x

  - The bundled key material providers (`makeDefaultKeyMaterialProvider`, `makeV8KeyMaterialProvider`,
    `makeV9KeyMaterialProvider`) check what they read before it is used. Every file is checked against the SHA-256 its
    ledger release declares, and a mismatch fails with `KeyMaterialIntegrityError`. An error answer from the host is no
    longer taken for key material: it fails with `KeyMaterialFetchError` (5xx and 429 answers are retried first), and an
    unreachable host fails with `KeyMaterialTransferError` (also retried). A parameter size the ledger does not publish
    fails with `UnknownPublicParametersError`. Through `proveTransaction` they surface as a `ClientError` whose `cause`
    is the ledger's own error, which names the key material error in its message. These providers need Web Crypto.
  - The default key material is read from the ledger's public host rather than a development bucket.

- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
  - @midnightntwrk/wallet-sdk-utilities@1.3.0-rc.1

## 2.0.0-rc.0

### Patch Changes

- db9102e: chore: cut the first 2.x release candidate — republish the v2 line under the `rc` dist-tag
- Updated dependencies [db9102e]
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-rc.0

## 2.0.0-beta.4

### Major Changes

- 12ca8b1: fix(prover-client): prove each ledger version with its own key material, checked against the ledger release

  The in-process prover's default key material was circuit generation 9, read from a development bucket, for both ledger
  versions. `@midnightntwrk/ledger-v9` 1.0.0-rc.4 moved its Dust spend circuit to generation 10, so a node rejected
  every Dust spend proved in-process for ledger-v9 with `Invalid Transaction: Custom error: 170`
  (`InvalidDustSpendProof`). Proofs made by a proof server were not affected, and neither was ledger-v8.

  - `WasmProver.makeV9KeyMaterialProvider()` reads ledger-v9's key material (generation 10) and
    `WasmProver.makeV8KeyMaterialProvider()` ledger-v8's (generation 9), both from `https://srs.midnight.network/`, the
    host the ledger's own data provider reads. `WasmProver.makeDefaultKeyMaterialProvider()` is ledger-v9's.
  - Every file is checked against the SHA-256 its ledger release declares before it is used. A mismatch is refused with
    `KeyMaterialIntegrityError`; an error answer from the host with `KeyMaterialFetchError` (5xx and 429 are retried);
    an unreachable host with `KeyMaterialTransferError`; and a parameter size the ledger does not publish with
    `UnknownPublicParametersError`. An error answer used to be taken for key material.
  - `{ source }` reads the same files from a host of your own — a mirror, or a browser page's own origin, since the
    default host sends no CORS headers — and checks them the same way.
  - Capabilities: the in-process backend of each ledger version (`makeV8WasmProvingServiceEffect`,
    `makeV9WasmProvingServiceEffect`, and so the facade's `provers: { v8: { kind: 'wasm' } }` and
    `provers: { v9: { kind: 'wasm' } }`) proves with that ledger version's key material.

  BREAKING CHANGE: `KeyMaterialConfig.circuits` is removed; name the ledger version instead of a circuit generation.
  `makeDefaultKeyMaterialProvider({ circuits: 9 })` used for ledger-v8 becomes `makeV8KeyMaterialProvider()`; for
  ledger-v9 use `makeV9KeyMaterialProvider()`, since generation 9 is rejected for ledger-v9 Dust spends. Generation 8
  never worked with either ledger version. `KeyMaterialConfig` now holds `source`.

### Patch Changes

- ac825c0: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.0-rc.5 (proof server stays at 9.0.0-rc.7, the build
  ledger-v9 rc.5 declares)

## 2.0.0-beta.3

### Minor Changes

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

- Updated dependencies [b9c1150]
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-beta.0

## 2.0.0-beta.2

### Patch Changes

- 3c06af2: chore: upgrade ledger to 1.0.0-rc.3

## 2.0.0-beta.1

### Patch Changes

- 1eaad77: Pin internal `@midnightntwrk/wallet-sdk-*` dependencies to exact versions instead of caret ranges. A caret
  range on a prerelease base (e.g. `^5.0.0-beta.0`) satisfies canary snapshots published on the same `major.minor.patch`
  (`5.0.0-canary.*`), and since `canary` sorts above `beta`/`alpha`, installing a prerelease pulled canary builds of the
  sibling packages. Exact pins make published releases resolve to a single coherent set regardless of what snapshots
  exist on the registry.
- 057701e: fix: pins internal dependencies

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

## 1.2.3

### Patch Changes

- 7111b55: Fix proof-server requests failing with `invalid content-length header` when undici >= 8.2.0 is installed as
  the process-wide fetch dispatcher (which happens transitively by merely importing packages such as testcontainers or
  @effect/platform-node). The HTTP prover client no longer sets an explicit `content-length` request header and lets
  `fetch` derive it from the body instead.

## 1.2.2

### Patch Changes

- 7452e96: Bump `@midnight-ntwrk/ledger-v8` from `^8.0.3` to `^8.1.0`. Internal balancing flows in `dust-wallet`,
  `unshielded-wallet`, and `shielded-wallet` are refactored to use the new ledger 8.1.0 builder API
  (`Transaction.addIntent`, `Transaction.addZswapOffer`) instead of post-construction field mutation on
  `Transaction.fromParts(...)`. No public API changes; consumers must resolve `@midnight-ntwrk/ledger-v8` to `>=8.1.0`.
- 25f58b4: Widen ranges for internal `@midnightntwrk/wallet-sdk-*` dependencies from exact versions to caret ranges so
  consumers can dedupe shared sibling packages into a single installed copy.
- Updated dependencies [6e187fe]
- Updated dependencies [7452e96]
  - @midnightntwrk/wallet-sdk-utilities@1.2.0

## 1.2.1

### Patch Changes

- 0db3290: chore: bump ledger version to 8.0.3
- 7f82432: Introduce a shared transaction history storage layer with support for wallet-specific augmentation.
  Reimplement shielded wallet transaction history and refactor unshielded wallet transaction history to use the new
  shared storage.
- Updated dependencies [0db3290]
- Updated dependencies [7f82432]
  - @midnightntwrk/wallet-sdk-utilities@1.1.1

## 1.2.0

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-utilities@1.1.0

## 1.2.0-rc.0

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-utilities@1.1.0-rc.0

## 1.1.0

### Minor Changes

- aa7ede2: ## Added
  - Implemented WebAssembly (WASM) proving provider as an alternative to server-based proving
  - Added `ProverClient.WasmConfig` interface for WASM prover configuration
  - Introduced Web Worker-based proof generation with message-based communication
  - Added comprehensive test coverage for both server and WASM proving services

  ## Changed
  - Updated proving interface to support custom key material providers
  - Migrated from Filecoin keys to Midnight-specific keys in Wasm prover

  ## Internal
  - Refactored test utilities to support multiple proving backends

- fe57cc3: Expose proving provider for custom prover integration
  - Added `asProvingProvider()` method to `HttpProverClient` and `WasmProver` to expose underlying proving providers
  - Added `create()` factory functions to `HttpProverClient` and `WasmProver` for direct instantiation without Effect
    layers
  - Added `fromProvingProvider()` and `fromProvingProviderEffect()` helper functions to `Proving` module for creating
    proving services from custom providers
  - Refactored `makeServerProvingService()` and `makeWasmProvingService()` to use the new provider-based approach
  - Added comprehensive test coverage for custom prover workflows in both HTTP and WASM configurations

### Patch Changes

- Updated dependencies [55380e5]
- Updated dependencies [330867f]
  - @midnightntwrk/wallet-sdk-utilities@1.0.1

## 1.1.0-rc.3

### Patch Changes

- Updated dependencies [55380e5]
  - @midnightntwrk/wallet-sdk-utilities@1.0.1-rc.1

## 1.1.0-rc.2

### Patch Changes

- Updated dependencies [0f29d01]
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0-rc.1

## 1.1.0-rc.1

### Minor Changes

- fe57cc3: Expose proving provider for custom prover integration
  - Added `asProvingProvider()` method to `HttpProverClient` and `WasmProver` to expose underlying proving providers
  - Added `create()` factory functions to `HttpProverClient` and `WasmProver` for direct instantiation without Effect
    layers
  - Added `fromProvingProvider()` and `fromProvingProviderEffect()` helper functions to `Proving` module for creating
    proving services from custom providers
  - Refactored `makeServerProvingService()` and `makeWasmProvingService()` to use the new provider-based approach
  - Added comprehensive test coverage for custom prover workflows in both HTTP and WASM configurations

### Patch Changes

- Updated dependencies [3843720]
- Updated dependencies [330867f]
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.0.1-rc.0

## 1.1.0-rc.0

### Minor Changes

- aa7ede2: ## Added
  - Implemented WebAssembly (WASM) proving provider as an alternative to server-based proving
  - Added `ProverClient.WasmConfig` interface for WASM prover configuration
  - Introduced Web Worker-based proof generation with message-based communication
  - Added comprehensive test coverage for both server and WASM proving services

  ## Changed
  - Updated proving interface to support custom key material providers
  - Migrated from Filecoin keys to Midnight-specific keys in Wasm prover

  ## Internal
  - Refactored test utilities to support multiple proving backends

## 1.0.0

### Patch Changes

- 3f14055: chore: bump ledger to version 6.1.0-alpha.6
- fb55d52: Provide getBytes to allow browser compliant bytes for Blob
- f7aac06: Update blockchain dependencies to latest versions:
  - Upgrade `@midnight-ntwrk/ledger-v7` from `7.0.0-rc.1` to `7.0.0` (stable release)
  - Update `indexer-standalone` Docker image from `3.0.0-alpha.25` to `3.0.0-rc.1`
  - Update `midnight-node` Docker image from `0.20.0-rc.1` to `0.20.0-rc.6`

- aef8d4b: Performance improvement: Shielded and Dust wallet now send events in batches of 50 or after 10 seconds if
  total events has not reached 50
- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- fb55d52: chore: initialize baseline release after introducing Changesets
- fb55d52: chore: force re-release after workspace failure
- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- fb55d52: chore: bump ledger to version 6.1.0-beta.5
- Updated dependencies [fb55d52]
- Updated dependencies [f7aac06]
- Updated dependencies [a06ccf3]
- Updated dependencies [aef8d4b]
- Updated dependencies [8b8d708]
- Updated dependencies [fb55d52]
- Updated dependencies [fb55d52]
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
- Updated dependencies [fb55d52]
- Updated dependencies [fb55d52]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0

## 1.0.0-beta.14

### Patch Changes

- f7aac06: Update blockchain dependencies to latest versions:
  - Upgrade `@midnight-ntwrk/ledger-v7` from `7.0.0-rc.1` to `7.0.0` (stable release)
  - Update `indexer-standalone` Docker image from `3.0.0-alpha.25` to `3.0.0-rc.1`
  - Update `midnight-node` Docker image from `0.20.0-rc.1` to `0.20.0-rc.6`

- Updated dependencies [f7aac06]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.11

## 1.0.0-beta.13

### Patch Changes

- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- Updated dependencies [8b8d708]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.10

## 1.0.0-beta.12

### Patch Changes

- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.10

## 1.0.0-beta.11

### Patch Changes

- aef8d4b: Performance improvement: Shielded and Dust wallet now send events in batches of 50 or after 10 seconds if
  total events has not reached 50
- Updated dependencies [aef8d4b]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.8

## 1.0.0-beta.10

### Patch Changes

- 3f14055: chore: bump ledger to version 6.1.0-alpha.6

## 1.0.0-beta.9

### Patch Changes

- Updated dependencies [a06ccf3]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.9

## 1.0.0-beta.8

### Patch Changes

- 976628a: Provide getBytes to allow browser compliant bytes for Blob
- 1db4280: chore: bump ledger to version 6.1.0-beta.5
- Updated dependencies [976628a]
- Updated dependencies [1db4280]
- Updated dependencies [646c8df]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.8

## 1.0.0-beta.7

### Patch Changes

- 2a0d132: chore: force re-release after workspace failure
- Updated dependencies [2a0d132]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.6

## 1.0.0-beta.6

### Patch Changes

- ae22baf: chore: initialize baseline release after introducing Changesets
- Updated dependencies [ae22baf]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.6
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.5
