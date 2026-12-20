---
'@midnightntwrk/wallet-sdk-abstractions': major
'@midnightntwrk/wallet-sdk-facade': major
'@midnightntwrk/wallet-sdk-shielded': major
'@midnightntwrk/wallet-sdk-unshielded-wallet': major
'@midnightntwrk/wallet-sdk-dust-wallet': major
'@midnightntwrk/wallet-sdk-capabilities': major
'@midnightntwrk/wallet-sdk-prover-client': major
'@midnightntwrk/wallet-sdk-node-client': major
'@midnightntwrk/wallet-sdk-testkit': patch
'@midnightntwrk/wallet-sdk-utilities': patch
'@midnightntwrk/wallet-sdk': major
---

feat!: add the ledger-v10 fork version and require `forks.v10`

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
  ledger-v10 parameters there, and `AnyLedgerParameters` includes them. Adds the ledger-v10 simulator (`V10.Simulator`),
  `makeV10SimulatorSubmissionService` and `makeV10SimulatorBlockDataFetcher`; `AnyVersionFinalizedTransaction` includes
  ledger-v10's. `ForkSimulator` crosses both forks, from ledger-v8 through ledger-v9 to ledger-v10, with `v10()`,
  `awaitV10()` and `v10BlockProducer`.
- `@midnightntwrk/wallet-sdk-shielded`: adds the V3 variant on ledger-v10 (`/v3`), which `ShieldedWallet` runs from
  `forks.v10`, handing over from V2 with the cross-ledger migration; a snapshot it writes names `v3` as its writer.
- `@midnightntwrk/wallet-sdk-unshielded-wallet`: adds the V3 variant on ledger-v10 (`/v3`), which `UnshieldedWallet` runs
  from `forks.v10`, handing over from V2 with every UTXO, its dust registration and the identity's signature scheme as
  they were. An ecdsa identity now asks the chain where to start too, so it starts on V3 on a chain past `forks.v10`.
- `@midnightntwrk/wallet-sdk-dust-wallet`: adds the V3 variant on ledger-v10 (`/v3`), which `DustWallet` runs from
  `forks.v10`, handing over from V2 with the dust it holds, its sync kind and its position as they were, since the v10
  fork keeps dust state. Dust booked by ledger-v9 transactions still in flight is released at the crossing, since none
  of them can land from `forks.v10`. Adds `asV10DustParameters`, and `dustVariantConfigurations` gives
  the V3 variant's configuration as `v3`. A V2 or V3 variant now refuses a migrated position its sync cannot resume
  from, as it refuses a restored one. Projections sync crosses the forks too: a pass that meets a block past its
  variant's range applies nothing, records that block's version and hands over, and V3 reads the dust spends ledger-v9
  recorded. Given `forks`, `dustVariantConfigurations` bounds the V1 and V2 variants' ledger-parameter codecs at
  `forks.v9` and `forks.v10`, so they fail with a named error on a later ledger's block rather than misread it.
- `@midnightntwrk/wallet-sdk-testkit`: `eventLessDustWallet` syncs from projections on the V3 variant too.
- `@midnightntwrk/wallet-sdk-utilities`: the `TestContainers` helpers in `/testing` start the ledger-v10 line: node and
  node toolkit 3.0.0-beta.1, from `ghcr.io/midnightntwrk`, and proof server 10.0.0-rc.1. A dev chain they start runs
  ledger-v10 from genesis, and the proof server proves only ledger-v10 transactions.
- `@midnightntwrk/wallet-sdk`: adds `./ledger/v10` for authoring ledger-v10 transactions, and `./shielded/v3`,
  `./unshielded/v3` and `./dust/v3` for each wallet's V3 variant; the root re-exports every change above.
- `@midnightntwrk/wallet-sdk-node-client`: `TestTransactions` in `/testing` builds, proves and reads its transactions
  with ledger-v10, to match the node and proof server the test containers start.
- `@midnightntwrk/wallet-sdk-prover-client`: `asV10ProvingProvider()` frames proof server requests with ledger-v10, whose
  preimages ledger-v9 refuses. `WasmProver.makeV10KeyMaterialProvider()` reads ledger-v10's key material (circuit
  generation 11), and `WasmProver` proves its ZKIR v4 circuits in process.

BREAKING CHANGE: `ProtocolVersion.ForkSchedule` requires `v10`, so every `forks` given to a wallet, the facade or the
proving services needs it. Add `v10: ProtocolVersion.V10NativeForkVersion`, or pass `ProtocolVersion.NativeForkSchedule`.
`provers` requires `v10`, and `v9` becomes optional like `v8`: add a ledger-v10 backend, such as `v10: { kind: 'wasm' }`.
`ProverClient.Service` adds `asV10ProvingProvider()`, which implementers must provide. `makeDefaultValidationServices`,
`makeDefaultVersionedValidationService(Effect)` and `defaultLedgerParametersCodecs` take `forks` instead of one fork
version: pass `configuration.forks` where you passed `configuration.forks.v9`. So do the facade's
`finalizedTransactionTraits`, `lifecycleTransactionTraits`, `erasedOf`, `lifecycleTxOf`, `protocolPhaseOf` and the
`FacadeState` constructor.
`CustomForkingShieldedWallet` takes its variants as a record, `(configuration, { v1, v2, v3 })`, rather than one argument
per variant, and `ForkingShieldedWallet`, `ForkingShieldedWalletClass` and `ForkingShieldedVariants` take one record of
sync updates, `{ v1, v2, v3 }`, rather than one type parameter per variant. `ShieldedKeysByEpoch` requires `v10`: add
`v10: ledgerV10.ZswapSecretKeys.fromSeed(seed)` to the keys a shielded wallet is started with.
`CustomForkingUnshieldedWallet` takes its variants as the same record, and `ForkingUnshieldedWallet`,
`ForkingUnshieldedWalletClass` and `ForkingUnshieldedVariants` take one record of sync updates.
`CustomForkingDustWallet` takes its variants as the same record, and `ForkingDustWallet`, `ForkingDustWalletClass` and
`ForkingDustVariants` take one record of sync updates. `DustKeysByEpoch` requires `v10`: add
`v10: ledgerV10.DustSecretKey.fromSeed(dustSeed)` to the keys a dust wallet is started with. `FacadeKeysByEpoch` requires
`v10`, ledger-v10's shielded and dust key objects, and a facade started from seeds derives them too.
`ForkSimulator.init` takes `forks: { v9, v10 }`, each `{ block, version, translator }`, instead of `forkBlock`,
`forkVersion` and `translator`, which become `forks.v9`; `forks.v9.block` must be above 0 and `forks.v10.block` above
`forks.v9.block`.
`advanceToFork` takes the fork to advance to, `'v9'` or `'v10'`, and the simulator exposes `forks` instead of `forkBlock`
and `forkVersion`.
The dust wallet's `DustProjectionsUpdate` (V2 and V3) gains a `VersionSignal` member: an exhaustive match over it needs
that case. node-client's `TestTransactions` types are ledger-v10's, and its optional peer dependency is
`@midnightntwrk/ledger-v10` instead of `@midnightntwrk/ledger-v9`.
