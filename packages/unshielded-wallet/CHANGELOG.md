# @midnightntwrk/wallet-sdk-unshielded-wallet

## 5.0.0-rc.1

### Patch Changes

- Updated dependencies [7b20256]
- Updated dependencies [dccc9f9]
- Updated dependencies [b0fdc60]
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.2-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@5.0.0-rc.1

## 5.0.0-rc.0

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

- 0e5f095: fix: never lose a transaction history entry

  A history write that failed, or that `stop()` or the v9 hand-over cut off, was lost: nothing wrote it again.

  - Each wallet keeps every transaction it applies owed, in its state and in every snapshot (an optional
    `historyBacklog` field, no format bump), until its write lands. A failed write is tried again about a second later,
    doubling to 30 s apart for 10 minutes, then about once a minute. Shielded and Dust take that window from
    `transactionDetailsRetryWindow`, whose default is now 10 minutes (was 2, with waits capped at 10 s); a lookup the
    indexer refuses (a 4xx other than 429, or a GraphQL error) waits for more of the transaction, a restart or the
    hand-over.
  - `stop()` and the hand-over wait for a write already in storage, however long it takes. What is still owed crosses
    the hand-over, and the V2 variant writes it, transactions the V1 variant applied included. A `stop()` called during
    the hand-over may return before a V1 write lands.
  - A restored wallet writes what its snapshot owes at once, before `start()`; shielded and Dust look each transaction
    up at the indexer to do so. A snapshot taken after `stop()` may still owe what was written during it; writing that
    again records nothing twice. Store the history before the snapshots: see `serializeState()`.
  - Shielded and Dust: `TransactionHistoryService` gains an optional `write(change, metadata)` taking a ledger-free
    `HistoryChange`; `put` is deprecated, and called only on a service without `write`.
  - `@midnightntwrk/wallet-sdk-capabilities`: adds `HistoryBacklog` and `HistoryDrainer`.
  - `@midnightntwrk/wallet-sdk-facade`: `WalletFacade.stop()` waits for the wallets' history writes already in storage,
    and a restored facade writes what its wallets owe before `start()`, looking shielded and Dust transactions up at the
    indexer.
  - `@midnightntwrk/wallet-sdk-indexer-client`: a 429 now fails as `ServerError`, not `ClientError`.
  - `@midnightntwrk/wallet-sdk-abstractions`: `gotFinalized` states what a storage must do with repeated writes; the
    in-memory storage's default merge does not, `mergeWalletEntries` does.

### Patch Changes

- Updated dependencies [38c7ac3]
- Updated dependencies [9cb2369]
- Updated dependencies [9be9a24]
- Updated dependencies [0e5f095]
- Updated dependencies [0e5f095]
  - @midnightntwrk/wallet-sdk-address-format@4.0.2-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.0
  - @midnightntwrk/wallet-sdk-abstractions@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.2-rc.0
  - @midnightntwrk/wallet-sdk-runtime@2.0.2-rc.0

## 4.0.1

### Patch Changes

- 970bc1d: chore: upgrade `@midnightntwrk/ledger-v9` from `^1.0.0` to `1.0.2` and run proof server 9.0.2; ledger-v9's
  key material is unchanged (circuit generation 10). Test stacks move to node 2.1.101 and indexer 4.4.101.
- Updated dependencies [5932cd8]
- Updated dependencies [970bc1d]
- Updated dependencies [a81da4c]
  - @midnightntwrk/wallet-sdk-capabilities@4.0.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.1
  - @midnightntwrk/wallet-sdk-utilities@1.3.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1
  - @midnightntwrk/wallet-sdk-runtime@2.0.1

## 4.0.1-rc.0

### Patch Changes

- 6bf13d8: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.2-rc.0 and `@midnightntwrk/zkir-v3` to 3.2.1, and run proof
  server 9.0.2-rc.1, the build that carries both; ledger-v9's key material is unchanged (circuit generation 10). Test
  stacks move to node 2.1.101 and indexer 4.4.101.
- Updated dependencies [5932cd8]
- Updated dependencies [6bf13d8]
- Updated dependencies [a81da4c]
  - @midnightntwrk/wallet-sdk-capabilities@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.1-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1-rc.0
  - @midnightntwrk/wallet-sdk-runtime@2.0.1-rc.0

## 4.0.0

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

- 1e0ea94: Breaking changes since 3.x

  - **Two ledger versions.** `UnshieldedWallet(configuration)` runs a ledger-v8 variant (V1) below `forks.v9` and a
    ledger-v9 variant (V2) from it, and hands the wallet over when the chain crosses. `forks` is required, and
    `DefaultUnshieldedConfiguration` is declared by the package. `startWithPublicKey` returns a `Promise`: a fresh start
    asks the chain the protocol version of its first block (`chainVersionProbe`, by default the indexer) to pick the
    variant, falling back to V1 if the probe fails, and an ECDSA key always starts on V2.
  - **Keys and signatures.** `createKeystore` takes an `UnshieldedSecretKey`, `{ kind: 'schnorr' | 'ecdsa', secret }`,
    instead of a bare `Uint8Array` secret key, and keys and signatures are tagged `{ tag, value }` objects rather than
    strings (`PublicKey.publicKey`, `getPublicKey()`). The ledger-v8 keystore, which takes a `Uint8Array` and has no
    ECDSA, moves from the package root to `./v1`.
  - **Asynchronous signing.** `signUnprovenTransaction` and `signUnboundTransaction` take a `SignSegment`,
    `(data: Uint8Array) => Promise<Signature>`, so a signer whose secret never enters the process, such as an MPC
    coordinator or an HSM, can sign. Keystores keep `signData` and add `signDataAsync`, which can be passed as the
    signer directly: `wallet.signUnprovenTransaction(tx, keystore.signDataAsync)`. A signer that rejects fails with
    `SignError`. Signing has moved off `TransactingCapability` into a per-variant `SigningService`.
  - **Transactions.** Methods take and return `WalletTransaction` handles stamped with the protocol version they were
    built for. A handle for the other ledger version is refused with `ProtocolVersionMismatchError`, except by
    `revertTransaction` and `revertFailedSegments`, which ignore it.
  - **Sync completion waits for indexer liveness.** The wallet cross-checks the indexer's reported tip against the
    node's finalized head, polling `nodeClientConnection`, or else `relayURL`, every 30 seconds; a wallet that names
    neither is not checked. `isStrictlyComplete()`, `isCompleteWithin()` and `waitForSyncedState()` also need a first
    verdict that does not block: `Behind`, `Unknown` and `WrongNetwork` block, `InSync`, `Ahead`, `Unavailable` and
    `Skipped` do not. A failed poll keeps a `Behind` or `WrongNetwork` verdict, so a node outage cannot release a caller
    waiting on a stale indexer. Against a stale indexer `waitForSyncedState()` neither rejects nor times out: race it
    against your own deadline and read `progress.indexerLiveness`. Tune the check with `livenessConfiguration` and
    `livenessPollInterval`. `SyncProgressData` gains a required `indexerLiveness`, defaulted by `createSyncProgress()`.
  - **API types.** `UnshieldedWalletState.state` is sealed: read it with `coreStateOf` from `./v1` or `./v2`. The state
    loses `capabilities`, `services` and `mapState` (use `fromVariant`), and its constructor takes
    `(protocolVersion, state, projections)` in place of `(state, capabilities, services)`.
    `UnshieldedWalletCapabilities` and `UnshieldedWalletServices` are removed. `UnshieldedWalletAPI` requires
    `revertFailedSegments`, `revertUtxos` and `releaseRestoredPending`.
  - **Errors.** The `WalletError` union of `./v1` and `./v2` gains `SnapshotRestoreError` and
    `OutOfOrderSyncUpdateError`, and that of `./v2` also `SchemeMismatchError`, so an exhaustive match over it must
    handle them.
  - **`CustomUnshieldedWallet`** composes one ledger-v9 variant, from a V2 builder, instead of a ledger-v8 one; its
    start stays synchronous, and it cannot cross a fork.
  - **Custom implementations.** `SyncService.livenessUpdates` is required: a source with nothing to check emits one
    `IndexerLiveness.Skipped({ reason: 'no-liveness-feed' })` and ends. The sync update union gains `VersionSignal` and
    indexer-liveness members, and `applyUpdate` receives the protocol-version range its variant owns.
    `UnshieldedState.spend` and `spendByUtxo`, and `CoreWallet.spend` and `spendUtxos`, take the transaction's TTL, and
    pending entries are `{ utxo, ttl, restored }`. `TransactingCapability` requires `revertFailedSegments`,
    `revertUtxos` and `releaseRestoredPending`, and `TransactionOps` requires `collectSignableData`, `attachSignatures`
    and `extractOwnFailedFallibleInputs`. The `./v1` `Simulator` is the capabilities `V8` simulator, without
    `getBlockEventsSince`.
  - **Transaction history.** `txHistoryStorage` is an `UnshieldedHistoryStorage`. An entry's `unshielded` section is
    optional, and unshielded entries no longer record `fees`.
  - **Snapshots.** V1 writes format `v1` and V2 writes `v2` (with a tagged key), each recording `writtenBy`; a 3.x
    snapshot restores on V1 and crosses as schnorr. An unreadable snapshot is refused with `SnapshotRestoreError`, and
    `restore` throws that tagged error. A snapshot whose stored address does not derive from its key is refused.
  - **Indexer.** The sync reads `protocolVersion` from the indexer's progress frames and the block hash and height of
    each transaction, so it needs an indexer that serves them. The SDK is tested against indexer `4.4.0-rc.6`.
  - **Dependencies.** Depends on `@midnightntwrk/ledger-v9` `^1.0.0` beside `@midnightntwrk/ledger-v8`.

### Minor Changes

- 1e0ea94: Additions since 3.x

  - **ECDSA unshielded keys** on ledger-v9 (the V2 variant), beside schnorr. A wallet's scheme is enforced: a signature
    in the other scheme is refused before it is attached (`SchemeMismatchError` on V2), so no partially signed
    transaction reaches the network. `UnshieldedWalletState.verifyingKey` reports the wallet's key in the SDK's
    `{ tag, value }` shape on either variant.
  - **Following the chain across the v9 fork.** At the crossing every UTxO is carried, and bookings of transactions
    still pending return to the available balance. Night UTxOs cross with `registeredForDustGeneration: false`, matching
    what the indexer reports, so re-register them on ledger-v9. The protocol version is read off the sync's progress and
    only increases.
  - **Restoring.** A snapshot restores on the variant that wrote it. `UnshieldedWallet(configuration).tryRestore`
    returns an `Either` instead of throwing, and the `UnshieldedRestore` namespace inspects a snapshot. Snapshot fields
    this build does not declare are kept and written back.
  - **Bookings.** A booking carries its transaction's TTL. `revertUtxos(ids)` releases booked coins by id,
    `releaseRestoredPending(coveredIds)` releases bookings restored from a snapshot that no live transaction covers, and
    `revertFailedSegments(tx, failedSegments)` releases the failed segments of a partially successful transaction.
    `makeDefaultV1SerializationCapability` and `makeDefaultV2SerializationCapability` take an optional `{ clock }`.
  - **`BridgeClaimTransaction`** is synced, as an implicitly successful transaction.
  - **Composition and configuration.** A `./v2` subpath (the ledger-v9 variant) beside `./v1`; both export `Migration`,
    `Signing` and `coreStateOf`, and their builders gain `withMigration(Defaults)` and `withSigning(Defaults)`.
    `CustomForkingUnshieldedWallet` composes both variants from your own builders. The root exports
    `UnshieldedWalletTypes`, `SignSegment`, `UnshieldedSecretKey`, `DefaultUnshieldedSyncConfiguration`,
    `NodeClientConnection` and `resolveNodeEndpoint`.

### Patch Changes

- 1e0ea94: Fixes and other changes since 3.x

  - A booked UTxO is no longer re-admitted as available on resync, which doubled the balance and was saved that way. A
    snapshot that holds one coin as both available and pending loads it as pending only, so such a wallet repairs itself
    on its next start.
  - Bookings are released once sync has caught up and their transaction's TTL has passed; a booking for a transaction
    that was never submitted used to stay for good. Bookings restored from a 3.x snapshot, which carry no TTL, get one
    hour from loading.
  - Balancing a transaction in place books the coins it selects, and does not select one coin for two segments.
  - A partially successful transaction releases only the coins booked in its failed fallible segments.
  - Sync refuses a transaction delivered below its position (`OutOfOrderSyncUpdateError`), and the spend of a UTxO the
    wallet does not hold, instead of applying them, and then retries from the same position. A boundary transaction the
    indexer delivers again is ignored rather than applied and recorded twice.
  - The wallet reports itself synced as soon as it applies a new transaction, rather than waiting for the indexer's next
    progress message, which comes on a timer that backs off while the address is idle; a progress message older than an
    applied transaction no longer holds it back.
  - `isConnected` clears when the indexer subscription drops or ends, and the subscription is rebuilt in both cases; it
    used to stay `true`. The sync's retry back-off is really capped at two minutes.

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
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0
  - @midnightntwrk/wallet-sdk-runtime@2.0.0

## 4.0.0-rc.3

### Patch Changes

- Updated dependencies [2e933df]
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-rc.2

## 4.0.0-rc.2

### Major Changes

- 1e0ea94: Breaking changes since 3.x

  - **Two ledger versions.** `UnshieldedWallet(configuration)` runs a ledger-v8 variant (V1) below `forks.v9` and a
    ledger-v9 variant (V2) from it, and hands the wallet over when the chain crosses. `forks` is required, and
    `DefaultUnshieldedConfiguration` is declared by the package. `startWithPublicKey` returns a `Promise`: a fresh start
    asks the chain the protocol version of its first block (`chainVersionProbe`, by default the indexer) to pick the
    variant, falling back to V1 if the probe fails, and an ECDSA key always starts on V2.
  - **Keys and signatures.** `createKeystore` takes an `UnshieldedSecretKey`, `{ kind: 'schnorr' | 'ecdsa', secret }`,
    instead of a bare `Uint8Array` secret key, and keys and signatures are tagged `{ tag, value }` objects rather than
    strings (`PublicKey.publicKey`, `getPublicKey()`). The ledger-v8 keystore, which takes a `Uint8Array` and has no
    ECDSA, moves from the package root to `./v1`.
  - **Asynchronous signing.** `signUnprovenTransaction` and `signUnboundTransaction` take a `SignSegment`,
    `(data: Uint8Array) => Promise<Signature>`, so a signer whose secret never enters the process, such as an MPC
    coordinator or an HSM, can sign. Keystores keep `signData` and add `signDataAsync`, which can be passed as the
    signer directly: `wallet.signUnprovenTransaction(tx, keystore.signDataAsync)`. A signer that rejects fails with
    `SignError`. Signing has moved off `TransactingCapability` into a per-variant `SigningService`.
  - **Transactions.** Methods take and return `WalletTransaction` handles stamped with the protocol version they were
    built for. A handle for the other ledger version is refused with `ProtocolVersionMismatchError`, except by
    `revertTransaction` and `revertFailedSegments`, which ignore it.
  - **Sync completion waits for indexer liveness.** The wallet cross-checks the indexer's reported tip against the
    node's finalized head, polling `nodeClientConnection`, or else `relayURL`, every 30 seconds; a wallet that names
    neither is not checked. `isStrictlyComplete()`, `isCompleteWithin()` and `waitForSyncedState()` also need a first
    verdict that does not block: `Behind`, `Unknown` and `WrongNetwork` block, `InSync`, `Ahead`, `Unavailable` and
    `Skipped` do not. A failed poll keeps a `Behind` or `WrongNetwork` verdict, so a node outage cannot release a caller
    waiting on a stale indexer. Against a stale indexer `waitForSyncedState()` neither rejects nor times out: race it
    against your own deadline and read `progress.indexerLiveness`. Tune the check with `livenessConfiguration` and
    `livenessPollInterval`. `SyncProgressData` gains a required `indexerLiveness`, defaulted by `createSyncProgress()`.
  - **API types.** `UnshieldedWalletState.state` is sealed: read it with `coreStateOf` from `./v1` or `./v2`. The state
    loses `capabilities`, `services` and `mapState` (use `fromVariant`), and its constructor takes
    `(protocolVersion, state, projections)` in place of `(state, capabilities, services)`.
    `UnshieldedWalletCapabilities` and `UnshieldedWalletServices` are removed. `UnshieldedWalletAPI` requires
    `revertFailedSegments`, `revertUtxos` and `releaseRestoredPending`.
  - **Errors.** The `WalletError` union of `./v1` and `./v2` gains `SnapshotRestoreError` and
    `OutOfOrderSyncUpdateError`, and that of `./v2` also `SchemeMismatchError`, so an exhaustive match over it must
    handle them.
  - **`CustomUnshieldedWallet`** composes one ledger-v9 variant, from a V2 builder, instead of a ledger-v8 one; its
    start stays synchronous, and it cannot cross a fork.
  - **Custom implementations.** `SyncService.livenessUpdates` is required: a source with nothing to check emits one
    `IndexerLiveness.Skipped({ reason: 'no-liveness-feed' })` and ends. The sync update union gains `VersionSignal` and
    indexer-liveness members, and `applyUpdate` receives the protocol-version range its variant owns.
    `UnshieldedState.spend` and `spendByUtxo`, and `CoreWallet.spend` and `spendUtxos`, take the transaction's TTL, and
    pending entries are `{ utxo, ttl, restored }`. `TransactingCapability` requires `revertFailedSegments`,
    `revertUtxos` and `releaseRestoredPending`, and `TransactionOps` requires `collectSignableData`, `attachSignatures`
    and `extractOwnFailedFallibleInputs`. The `./v1` `Simulator` is the capabilities `V8` simulator, without
    `getBlockEventsSince`.
  - **Transaction history.** `txHistoryStorage` is an `UnshieldedHistoryStorage`. An entry's `unshielded` section is
    optional, and unshielded entries no longer record `fees`.
  - **Snapshots.** V1 writes format `v1` and V2 writes `v2` (with a tagged key), each recording `writtenBy`; a 3.x
    snapshot restores on V1 and crosses as schnorr. An unreadable snapshot is refused with `SnapshotRestoreError`, and
    `restore` throws that tagged error. A snapshot whose stored address does not derive from its key is refused.
  - **Indexer.** The sync reads `protocolVersion` from the indexer's progress frames and the block hash and height of
    each transaction, so it needs an indexer that serves them. The SDK is tested against indexer `4.4.0-rc.6`.
  - **Dependencies.** Depends on `@midnightntwrk/ledger-v9` `1.0.0-rc.7` beside `@midnight-ntwrk/ledger-v8`.

### Minor Changes

- 1e0ea94: Additions since 3.x

  - **ECDSA unshielded keys** on ledger-v9 (the V2 variant), beside schnorr. A wallet's scheme is enforced: a signature
    in the other scheme is refused before it is attached (`SchemeMismatchError` on V2), so no partially signed
    transaction reaches the network. `UnshieldedWalletState.verifyingKey` reports the wallet's key in the SDK's
    `{ tag, value }` shape on either variant.
  - **Following the chain across the v9 fork.** At the crossing every UTxO is carried, and bookings of transactions
    still pending return to the available balance. Night UTxOs cross with `registeredForDustGeneration: false`, matching
    what the indexer reports, so re-register them on ledger-v9. The protocol version is read off the sync's progress and
    only increases.
  - **Restoring.** A snapshot restores on the variant that wrote it. `UnshieldedWallet(configuration).tryRestore`
    returns an `Either` instead of throwing, and the `UnshieldedRestore` namespace inspects a snapshot. Snapshot fields
    this build does not declare are kept and written back.
  - **Bookings.** A booking carries its transaction's TTL. `revertUtxos(ids)` releases booked coins by id,
    `releaseRestoredPending(coveredIds)` releases bookings restored from a snapshot that no live transaction covers, and
    `revertFailedSegments(tx, failedSegments)` releases the failed segments of a partially successful transaction.
    `makeDefaultV1SerializationCapability` and `makeDefaultV2SerializationCapability` take an optional `{ clock }`.
  - **`BridgeClaimTransaction`** is synced, as an implicitly successful transaction.
  - **Composition and configuration.** A `./v2` subpath (the ledger-v9 variant) beside `./v1`; both export `Migration`,
    `Signing` and `coreStateOf`, and their builders gain `withMigration(Defaults)` and `withSigning(Defaults)`.
    `CustomForkingUnshieldedWallet` composes both variants from your own builders. The root exports
    `UnshieldedWalletTypes`, `SignSegment`, `UnshieldedSecretKey`, `DefaultUnshieldedSyncConfiguration`,
    `NodeClientConnection` and `resolveNodeEndpoint`.

### Patch Changes

- 1e0ea94: Fixes and other changes since 3.x

  - A booked UTxO is no longer re-admitted as available on resync, which doubled the balance and was saved that way. A
    snapshot that holds one coin as both available and pending loads it as pending only, so such a wallet repairs itself
    on its next start.
  - Bookings are released once sync has caught up and their transaction's TTL has passed; a booking for a transaction
    that was never submitted used to stay for good. Bookings restored from a 3.x snapshot, which carry no TTL, get one
    hour from loading.
  - Balancing a transaction in place books the coins it selects, and does not select one coin for two segments.
  - A partially successful transaction releases only the coins booked in its failed fallible segments.
  - Sync refuses a transaction delivered below its position (`OutOfOrderSyncUpdateError`), and the spend of a UTxO the
    wallet does not hold, instead of applying them, and then retries from the same position. A boundary transaction the
    indexer delivers again is ignored rather than applied and recorded twice.
  - The wallet reports itself synced as soon as it applies a new transaction, rather than waiting for the indexer's next
    progress message, which comes on a timer that backs off while the address is idle; a progress message older than an
    applied transaction no longer holds it back.
  - `isConnected` clears when the indexer subscription drops or ends, and the subscription is rebuilt in both cases; it
    used to stay `true`. The sync's retry back-off is really capped at two minutes.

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
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-runtime@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-utilities@1.3.0-rc.1

## 4.0.0-rc.1

### Major Changes

- 7ee351c: fix(unshielded-wallet)!: stop a leaked booking duplicating a UTxO and doubling the balance

  A resync could re-admit a booked UTxO as available, and a booking taken while balancing was never released if the
  transaction was abandoned before submission. Both were persisted, so the balance stayed doubled across restarts.

  - Sync no longer re-admits a booked UTxO, and a snapshot holding one coin as both available and pending loads with it
    pending only, so corrupted state repairs itself on the next start.
  - A booking carries its transaction's TTL and is released once sync has caught up and the TTL has passed.
  - The facade records each balanced but unproven transaction as a reservation in the pending-transactions service (ids
    and TTL only, never the transaction). Bookings restored from a snapshot are released at the chain tip unless a
    reservation or a tracked transaction still accounts for them.
  - Balancing in place now books the coins it selects.
  - New `UnshieldedWallet.revertUtxos(ids)` releases booked coins by id.

  Both stored formats gained an optional member, so a store written by this release is still readable by an earlier one.

  BREAKING CHANGE:

  - unshielded-wallet: `UnshieldedState.spend`, `UnshieldedState.spendByUtxo`, `CoreWallet.spend` and
    `CoreWallet.spendUtxos` take the transaction's TTL as a required last argument. `UnshieldedState.restore` and
    `toArrays` exchange pending entries as `{ utxo, ttl, restored }`. `UnshieldedWalletAPI` and `TransactingCapability`
    gain `revertUtxos` and `releaseRestoredPending`, which custom implementations must add.
  - capabilities: `PendingTransactions` gains a required `reservations` field, and `PendingTransactionsService` and
    `PendingTransactionsServiceEffect` gain `addReservation` and `clearReservation`, which custom implementations must
    add.
  - facade: a `pendingTransactionsService` or `unshielded` factory passed to `WalletFacade.init` must return an
    implementation with those new methods.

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

- 1660f24: Version every persisted format, read what earlier releases wrote, refuse the rest with a tagged error.

  ### Breaking
  - `finalizedBlock` is optional on `FinalizedLifecycle` and `FinalizedWalletEntry`; `isFinalizedWalletEntry` no longer
    implies one is present.
  - `InMemoryTransactionHistoryStorage.restore` throws `TransactionHistoryRestoreError` instead of returning an empty
    store; `tryRestore` returns it as a `Left`.
  - An unreadable snapshot is refused with `SnapshotRestoreError` (tag
    `@midnightntwrk/wallet-sdk-abstractions/SnapshotFormat/SnapshotRestoreError`), not `Wallet.Other`.
  - A finalized history entry with no block is reported as `BlocklessFinalizedEntryError` (tag
    `Wallet.BlocklessFinalizedEntry`), not `TransactionHistoryError`.
  - `upgradeV1ToV2` takes `readonly unknown[]`; `upgradeToCurrentFormat` returns an `Either`.

  ### Added
  - Histories are written as `{ version: 'v2', entries }`. Snapshots carry `version: 'v1'`, or `v2` for the unshielded
    V2 variant (key is `{ tag, value }`); a `v1` unshielded snapshot is upgraded on read. Unknown versions are refused
    by name.
  - Snapshots carry `writtenBy: 'v1' | 'v2'`. A snapshot is restored by its writer when that variant is registered and
    the protocol version is not below the writer's activation; otherwise by protocol version. An unshielded snapshot
    with no `writtenBy` and a bare-string key counts as written by V1.
  - Abstractions: `SnapshotFormat` (`versionField`, `writtenByField`, `isSnapshotWriter`, `readSnapshot`,
    `SnapshotRestoreError` with `surface`, `detectedVersion`, `reason`, `cause`), `SnapshotRouting` (`readEnvelope`,
    `routeSnapshot`), `TransactionHistoryFormat.detectVersion`; `TransactionHistoryRestoreError` carries a `reason`.
  - Facade exports `finalizedTransactionTraits`; dust exports `Serialization` from `/v1`.
  - CI gates persisted formats on drift, fixture coverage and frozen fixtures.

  ### Fixed
  - Histories saved by abstractions 2.1.0 or earlier restore; each entry gains a `finalized` lifecycle and, if missing,
    empty `identifiers`.
  - The `txHistory` embedded in a shielded 1.0.0 snapshot, and `coinHashesPending` written by V2, are no longer dropped
    by a reader; both survive the `forks.v9` crossing.
  - A V1 snapshot saved in the fork window now migrates: booked UTXOs released, `registeredForDustGeneration` cleared,
    stranded shielded spends released. Covers earlier snapshots for unshielded, from this release on for shielded and
    dust.
  - A V2 snapshot with a protocol version below V2's activation starts on V1 instead of failing with "No variant to
    init".
  - `restore` throws the tagged error `tryRestore` reports, not `getOrThrow called on a Left`.
  - `hasTTLExpired` applies the dust grace period only to transactions carrying shielded offers, and to transactions
    with no intents.
  - `NoOpTransactionHistoryStorage.serialize` writes `{ version: 'v2', entries: [] }`.

  Nothing saved by this release opens in abstractions 2.1.0.

### Minor Changes

- 7ee351c: feat(unshielded-wallet): export the sync configuration, and let serialization take a clock

  The package exports `DefaultUnshieldedSyncConfiguration`, `NodeClientConnection` and `resolveNodeEndpoint`, so an
  application can type the liveness settings (`nodeClientConnection`, `livenessConfiguration`, `livenessPollInterval`)
  it passes to the wallet.

  `makeDefaultV1SerializationCapability` and `makeDefaultV2SerializationCapability` take an optional `{ clock }`. It
  dates a booking restored from a snapshot written before bookings carried an expiry; the default is system time, as
  before.

### Patch Changes

- d0f38b3: fix: report the protocol version a restored or probe-started wallet's state records (#774)

  A wallet started from a state it already held (every `restore`/`tryRestore`, and every fresh start with a
  `chainVersionProbe` configured) reported its variant's lower bound instead of the chain's version, and never corrected
  it: on ledger-v8 it reported `0`, on ledger-v9 `forks.v9`. The wrong value reached
  `WalletFacade.activeProtocolVersion` and the `protocolVersion` stamped on every recipe and transaction the facade
  built. Such a wallet now reports the version its state records, as a wallet that crossed the boundary by hand-over
  always did.

  **Breaking (runtime):** `Variant` requires `protocolVersionOf(state)`, returning the protocol version a state of the
  variant records. The runtime reads it when it starts a variant from existing state, and never reports a version below
  the variant's activation range. A variant whose state keeps no version answers `ProtocolVersion.MinSupportedVersion`,
  which starts it at its lower bound as before. The variants of the unshielded, shielded and dust wallets implement it.

- 56542fa: fix: keep a transaction's stamp when a wallet signs or balances it in place (#797)

  A wallet that changed a transaction it was handed re-stamped it at the lowest version of its epoch (`0` below
  `forks.v9`, `forks.v9` from it), whatever the transaction came in with. So a transaction adopted at the version the
  chain reports, as `WalletFacade.adoptTransaction` does, came back from `signRecipe` with a different
  `protocolVersion`, and a recipe with nothing to sign no longer equalled the one handed over. The side of the fork
  never changed, so nothing was routed differently.

  Methods that change the transaction they are handed now return it with the stamp it came in with: the unshielded
  wallet's `signUnprovenTransaction`, `signUnboundTransaction`, `balanceUnprovenTransaction` and
  `balanceUnboundTransaction`, and the dust wallet's `attachDustRegistration`, `addDustGenerationSignature` and
  `addDustRegistrationSignature`, on both variants and in the single-variant `CustomUnshieldedWallet` /
  `CustomDustWallet`. Transactions a wallet builds itself are stamped as before.

- 7ee351c: fix(unshielded-wallet): keep a blocking liveness verdict across the hand-over to the next ledger version

  The migration from the V1 to the V2 variant restarted the indexer liveness verdict at `Unknown`, so a node outage
  right after the hand-over turned a `Behind` or `WrongNetwork` the wallet had already proven into `Unavailable`, which
  does not block completion: `isStrictlyComplete`, `waitForSyncedState` and the facade's `isSynced` opened over an
  indexer known to be stale. The verdict is about the one indexer and node the wallet polls whichever variant runs, so
  `Behind` and `WrongNetwork` now cross the hand-over as a failed poll would keep them. Every other verdict still
  restarts at `Unknown`.

- Updated dependencies [d0f38b3]
- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [1660f24]
  - @midnightntwrk/wallet-sdk-runtime@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.1

## 4.0.0-rc.0

### Patch Changes

- db9102e: chore: cut the first 2.x release candidate — republish the v2 line under the `rc` dist-tag
- Updated dependencies [db9102e]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-runtime@1.1.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-rc.0

## 4.0.0-beta.4

### Patch Changes

- 59e9260: fix(unshielded): reject out-of-order sync updates and unknown spends instead of applying them

  Addresses the Least Authority audit suggestion "Handle Sync Updates Defensively" (25 March 2026) for the unshielded
  wallet. The sync capability now classifies every delivered transaction against the applied cursor before touching
  state:

  - an id below the cursor is refused with the new tagged `OutOfOrderSyncUpdateError` (`Wallet.OutOfOrderSyncUpdate`,
    carrying `expected` and `received`);
  - an id equal to the cursor is a re-delivered boundary transaction and a no-op: no UTXO change, no cursor move, no
    transaction-history write;
  - a spend of a UTXO the wallet holds neither as available nor as pending is refused (`UtxoNotFoundError`, wrapped in
    `ApplyTransactionError`) instead of being silently ignored, on the success and the failure path alike, so a spend
    delivered ahead of its create can no longer leave the UTXO available.

  On refusal the state and cursor are left untouched; the running variant logs the error and retries from the same
  cursor. Applies to both the V1 and V2 variants.

- ac825c0: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.0-rc.5 (proof server stays at 9.0.0-rc.7, the build
  ledger-v9 rc.5 declares)
- Updated dependencies [7025e69]
- Updated dependencies [ac825c0]
- Updated dependencies [12ca8b1]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-beta.2
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-runtime@1.1.0-beta.2

## 4.0.0-beta.3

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
- Updated dependencies [b9c1150]
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-beta.2
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-beta.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.3
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.3
  - @midnightntwrk/wallet-sdk-runtime@1.1.0-beta.1
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-beta.0

## 4.0.0-beta.2

### Major Changes

- 1f7aaca: Support asynchronous signers (MPC, HSM) on every signing entry point. The signer callback is now
  `(data: Uint8Array) => Promise<ledger.Signature>` (exported as `SignSegment`) instead of a synchronous
  `(data) => ledger.Signature`, so out-of-process backends whose secret never materializes in-process — threshold-MPC
  coordinators and HSM/PKCS#11 devices — can be plugged into the normal signing path without event-loop-blocking hacks.

  Async signing is performed by a new `SigningService` (the Effect/imperative-shell layer, alongside the proving and
  submission services); the pure transformations stay in `TransactionOps` (`collectSignableData`, `attachSignatures`),
  and the `Transacting` capability no longer carries `signUnprovenTransaction`/`signUnboundTransaction`. A signer
  rejection surfaces as a typed `SignError`; a signature-scheme mismatch is still rejected before anything is attached.

  `UnshieldedKeystore` keeps its synchronous `signData(data): Signature` primitive and gains a
  `signDataAsync(data): Promise<Signature>` counterpart that conforms to the async callback shape, so the keystore can
  be passed straight to a signing entry point without wrapping at each call site.

  BREAKING CHANGE — every caller of `signRecipe`, `signUnprovenTransaction`, `signUnboundTransaction`,
  `registerNightUtxosForDustGeneration`, or `deregisterFromDustGeneration` must return a `Promise` from its signer
  callback. The in-process keystore exposes `signDataAsync` for exactly this:

  ```ts
  // before
  wallet.signRecipe(recipe, (data) => keystore.signData(data));
  // after — pass the keystore's async signer directly
  wallet.signRecipe(recipe, keystore.signDataAsync);
  // or, for a custom signer, return a Promise: (data) => myBackend.sign(data)
  ```

### Patch Changes

- 3c06af2: chore: upgrade ledger to 1.0.0-rc.3
- Updated dependencies [3c06af2]
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.2

## 4.0.0-beta.1

### Minor Changes

- e89ab0b: Track transaction lifecycle in transaction history. Submitted transactions are now recorded as pending,
  transition to finalized once confirmed by the indexer, and to rejected if they are reverted — giving a single,
  consistent view of in-flight and settled transactions.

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
  - @midnightntwrk/wallet-sdk-indexer-client@1.3.0-beta.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-runtime@1.0.6-beta.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.1

## 4.0.0-beta.0

### Major Changes

- 2e616b1: feat: support BridgeClaimTransaction type in unshielded wallet sync schemaw
- 3ee8186: fix: treat BridgeClaimTransaction as successful implicitly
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

### Minor Changes

- 89d54b6: Enforce signature-scheme consistency (schnorr vs ecdsa) for unshielded wallets. A new `SchemeMismatchError`
  and pure guards reject mixed schemes early: signing rejects a signature whose scheme differs from the input owners
  before it is attached (no partially-signed transaction reaches the network), and deserialization rejects a snapshot
  whose stored address does not derive from its verifying key (a relabelled key whose encoding does not match its tag
  fails to decode).

### Patch Changes

- Updated dependencies [44bbcae]
- Updated dependencies [ce4cd19]
- Updated dependencies [ef16433]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.4-beta.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.0

## 3.1.0

### Minor Changes

- 6e187fe: Fix a race where Dust registration / deregistration would double-use Night UTxOs that another in-flight
  transaction was already trying to spend. The build flow now books the chosen Night UTxOs (available → pending) at
  build time, so a conflicting concurrent build fails immediately with `SpendUtxoError` instead of only at submission.
  Adds new methods on `UnshieldedWallet` (`rotateUtxos`) and `DustWallet` (`splitNightUtxosForDustRegistration`,
  `attachDustRegistration`) to support the split build.

### Patch Changes

- 7452e96: Bump `@midnight-ntwrk/ledger-v8` from `^8.0.3` to `^8.1.0`. Internal balancing flows in `dust-wallet`,
  `unshielded-wallet`, and `shielded-wallet` are refactored to use the new ledger 8.1.0 builder API
  (`Transaction.addIntent`, `Transaction.addZswapOffer`) instead of post-construction field mutation on
  `Transaction.fromParts(...)`. No public API changes; consumers must resolve `@midnight-ntwrk/ledger-v8` to `>=8.1.0`.
- 25f58b4: Widen ranges for internal `@midnightntwrk/wallet-sdk-*` dependencies from exact versions to caret ranges so
  consumers can dedupe shared sibling packages into a single installed copy.
- Updated dependencies [6e187fe]
- Updated dependencies [7452e96]
- Updated dependencies [25f58b4]
  - @midnightntwrk/wallet-sdk-utilities@1.2.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.2
  - @midnightntwrk/wallet-sdk-capabilities@3.3.1
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.2
  - @midnightntwrk/wallet-sdk-runtime@1.0.4

## 3.0.0

### Major Changes

- 7f82432: Introduce a shared transaction history storage layer with support for wallet-specific augmentation.
  Reimplement shielded wallet transaction history and refactor unshielded wallet transaction history to use the new
  shared storage.

### Patch Changes

- e57a94b: Unify Simulator into capabilities package with proper fee payment and block production model
- c1ae369: Fix transaction history race condition by consolidating merge logic in the facade and delegating it to
  storage at construction time.
- 1f794fa: feat: deterministically set balancing tx segment id

  Replaced `Transaction.fromPartsRandomized` with `Transaction.fromParts` + explicit `intents.set(segmentId, intent)`
  when building balancing transactions, where `segmentId` is the lowest unused fallible segment in `[1, 65535]`. This
  makes segment placement deterministic and reproducible instead of random.
  - **dust-wallet**: `dryRunFee` and `balanceTransactions` now merge the existing (proof-erased) transactions first,
    then pick a segment that doesn't collide with any of them before constructing the balancing tx. A new exported
    `findAvailableSegmentId` helper in `Transacting.ts` drives the lookup.
  - **unshielded-wallet**: `balanceFinalizedTransaction` picks a segment that doesn't collide with the passed-in
    `FinalizedTransaction` before constructing the balancing tx. `findAvailableSegmentId` was added as a method on
    `TransactionOps`.

- 0db3290: chore: bump ledger version to 8.0.3
- aaa0bf1: In certain cases valid transactions won't contain any intents, which would cause the
  `WalletFacade.prototype.signRecipe` fail. Now it won't fail and return same recipe
- Updated dependencies [e57a94b]
- Updated dependencies [c1ae369]
- Updated dependencies [0db3290]
- Updated dependencies [7f82432]
  - @midnightntwrk/wallet-sdk-capabilities@3.3.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.1
  - @midnightntwrk/wallet-sdk-abstractions@2.1.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.1
  - @midnightntwrk/wallet-sdk-utilities@1.1.1
  - @midnightntwrk/wallet-sdk-runtime@1.0.3

## 2.1.0

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- Updated dependencies [9d71d25]
- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.0
  - @midnightntwrk/wallet-sdk-utilities@1.1.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.0
  - @midnightntwrk/wallet-sdk-capabilities@3.2.0
  - @midnightntwrk/wallet-sdk-runtime@1.0.2

## 2.1.0-rc.0

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- Updated dependencies [9d71d25]
- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.1.0-rc.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@3.2.0-rc.0
  - @midnightntwrk/wallet-sdk-runtime@1.0.2-rc.0

## 2.0.0

### Major Changes

- f52d01d: - expose functions for reverting pending coins (booked for a pending transaction) from a provided transaction
  - extract submission into `@midnightntwrk/wallet-sdk-capabilities` package as a standalone service and integrate it
    into the `WalletFacade`
  - make `WalletFacade` revert transaction upon submission failure
  - change initialization of `WalletFacade` to a static async method `WalletFacade.init` taking a configuration object.
    This will allow non-breaking future initialization changes when e.g. new services are being integrated into the
    facade.

### Minor Changes

- 1409b6b: Standardize wallet APIs across shielded, unshielded, and dust wallets

  ### Breaking Changes

  **Dust Wallet:**
  - Rename `DustCoreWallet` to `CoreWallet` for consistency
  - Rename `walletBalance()` to `balance()` on `DustWalletState`
  - Rename `dustPublicKey` to `publicKey` and `dustAddress` to `address` on state objects
  - Rename `getDustPublicKey()` to `getPublicKey()` and `getDustAddress()` to `getAddress()` on `KeysCapability`
  - Add `getAddress(): Promise<DustAddress>` method to `DustWalletAPI`
  - Change `dustReceiverAddress` parameter type from `string` to `DustAddress` in transaction methods

  **Shielded Wallet:**
  - Rename `startWithShieldedSeed()` to `startWithSeed()` for consistency
  - Add `getAddress(): Promise<ShieldedAddress>` method
  - Change `receiverAddress` parameter type from `string` to `ShieldedAddress` in transfer methods
  - Transaction history getter now throws "not yet implemented" error

  **Facade:**
  - `TokenTransfer` interface now requires typed addresses (`ShieldedAddress` or `UnshieldedAddress`) instead of strings
  - Split `CombinedTokenTransfer` into `ShieldedTokenTransfer` and `UnshieldedTokenTransfer` types
  - Address encoding/decoding is now handled internally - consumers pass address objects directly

  ### Migration Guide

  **Before:**

  ```typescript
  const address = MidnightBech32m.encode('undeployed', state.shielded.address).toString();
  wallet.transferTransaction([{ type: 'shielded', outputs: [{ receiverAddress: address, ... }] }]);
  ```

  **After:**

  ```typescript
  const address = await wallet.shielded.getAddress();
  wallet.transferTransaction([{ type: 'shielded', outputs: [{ receiverAddress: address, ... }] }]);
  ```

### Patch Changes

- 323e0e0: Fix `rollbackSpendByUtxo` to handle missing UTXOs gracefully instead of throwing an error. This resolves a
  race condition between sync and revert operations where `rollbackSpendByUtxo` could be called on a UTXO that's no
  longer in the pending state. The function now returns the state unchanged when a UTXO is not found, consistent with
  the behavior of `rollbackSpend`. Additionally, updated return types to `Either.Either<UnshieldedState, never>` for
  both `rollbackSpend` and `rollbackSpendByUtxo` to accurately reflect that these functions never return errors.
- c6f6f3e: fix: add generic to addSignature function, remove intent cloning
  - Add generic type parameter to `addSignature` to preserve transaction type instead of always returning
    `UnprovenTransaction`
  - Remove intent cloning via serialization/deserialization

- 79fb7ba: Extends the unshielded transaction history entry to include the UTXOs created and spent by each transaction.

  Each `TransactionHistoryEntry` now carries `createdUtxos` and `spentUtxos` arrays. Every UTXO exposes its `value`,
  `owner`, `tokenType`, `intentHash`, and `outputIndex`, giving callers full visibility into which coins were received
  and which were consumed in a given transaction.

- dd004db: Add optional `keepAlive` config param to `SubscriptionClient.ServerConfig` and to `IndexerClientConnection`
  in all wallet packages. The value is forwarded to the underlying `graphql-ws` client and defaults to `15_000` ms when
  not provided.
- 0f29d01: - Moved `SyncProgress` from `wallet-sdk-shielded/v1` into `wallet-sdk-abstractions` so it can be shared
  across wallet implementations
  - Refactored `CoreWallet` in the dust wallet from a class to a plain object type + namespace, improving composability
  - Added `WalletError` type to the dust wallet for structured error handling
  - Added coin data to unshielded transaction history
  - Removed unused `wallet-sdk-hd` dependency from `wallet-sdk-unshielded-wallet`
  - Cleaned up `ProgressUpdate` type and `progress()` method from `TransactionHistoryCapability` in the shielded wallet
    (superseded by the shared `SyncProgress`)
- Updated dependencies [f52d01d]
- Updated dependencies [3843720]
- Updated dependencies [6c359b8]
- Updated dependencies [7ef6ff9]
- Updated dependencies [d3422bc]
- Updated dependencies [f52d01d]
- Updated dependencies [dd004db]
- Updated dependencies [0f29d01]
- Updated dependencies [55380e5]
- Updated dependencies [330867f]
  - @midnightntwrk/wallet-sdk-capabilities@3.1.0
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0
  - @midnightntwrk/wallet-sdk-address-format@3.0.1
  - @midnightntwrk/wallet-sdk-utilities@1.0.1
  - @midnightntwrk/wallet-sdk-runtime@1.0.1

## 2.0.0-rc.4

### Patch Changes

- dd004db: Add optional `keepAlive` config param to `SubscriptionClient.ServerConfig` and to `IndexerClientConnection`
  in all wallet packages. The value is forwarded to the underlying `graphql-ws` client and defaults to `15_000` ms when
  not provided.
- Updated dependencies [dd004db]
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.4

## 2.0.0-rc.3

### Patch Changes

- Updated dependencies [55380e5]
  - @midnightntwrk/wallet-sdk-utilities@1.0.1-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.3

## 2.0.0-rc.2

### Patch Changes

- 323e0e0: Fix `rollbackSpendByUtxo` to handle missing UTXOs gracefully instead of throwing an error. This resolves a
  race condition between sync and revert operations where `rollbackSpendByUtxo` could be called on a UTXO that's no
  longer in the pending state. The function now returns the state unchanged when a UTXO is not found, consistent with
  the behavior of `rollbackSpend`. Additionally, updated return types to `Either.Either<UnshieldedState, never>` for
  both `rollbackSpend` and `rollbackSpendByUtxo` to accurately reflect that these functions never return errors.
- 79fb7ba: Extends the unshielded transaction history entry to include the UTXOs created and spent by each transaction.

  Each `TransactionHistoryEntry` now carries `createdUtxos` and `spentUtxos` arrays. Every UTXO exposes its `value`,
  `owner`, `tokenType`, `intentHash`, and `outputIndex`, giving callers full visibility into which coins were received
  and which were consumed in a given transaction.

- 0f29d01: - Moved `SyncProgress` from `wallet-sdk-shielded/v1` into `wallet-sdk-abstractions` so it can be shared
  across wallet implementations
  - Refactored `CoreWallet` in the dust wallet from a class to a plain object type + namespace, improving composability
  - Added `WalletError` type to the dust wallet for structured error handling
  - Added coin data to unshielded transaction history
  - Removed unused `wallet-sdk-hd` dependency from `wallet-sdk-unshielded-wallet`
  - Cleaned up `ProgressUpdate` type and `progress()` method from `TransactionHistoryCapability` in the shielded wallet
    (superseded by the shared `SyncProgress`)
- Updated dependencies [d3422bc]
- Updated dependencies [0f29d01]
  - @midnightntwrk/wallet-sdk-capabilities@3.1.0-rc.2
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.2

## 2.0.0-rc.1

### Patch Changes

- Updated dependencies [3843720]
- Updated dependencies [330867f]
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.0.1-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@3.1.0-rc.1

## 2.0.0-rc.0

### Major Changes

- f52d01d: - expose functions for reverting pending coins (booked for a pending transaction) from a provided transaction
  - extract submission into `@midnightntwrk/wallet-sdk-capabilities` package as a standalone service and integrate it
    into the `WalletFacade`
  - make `WalletFacade` revert transaction upon submission failure
  - change initialization of `WalletFacade` to a static async method `WalletFacade.init` taking a configuration object.
    This will allow non-breaking future initialization changes when e.g. new services are being integrated into the
    facade.

### Minor Changes

- 1409b6b: Standardize wallet APIs across shielded, unshielded, and dust wallets

  ### Breaking Changes

  **Dust Wallet:**
  - Rename `DustCoreWallet` to `CoreWallet` for consistency
  - Rename `walletBalance()` to `balance()` on `DustWalletState`
  - Rename `dustPublicKey` to `publicKey` and `dustAddress` to `address` on state objects
  - Rename `getDustPublicKey()` to `getPublicKey()` and `getDustAddress()` to `getAddress()` on `KeysCapability`
  - Add `getAddress(): Promise<DustAddress>` method to `DustWalletAPI`
  - Change `dustReceiverAddress` parameter type from `string` to `DustAddress` in transaction methods

  **Shielded Wallet:**
  - Rename `startWithShieldedSeed()` to `startWithSeed()` for consistency
  - Add `getAddress(): Promise<ShieldedAddress>` method
  - Change `receiverAddress` parameter type from `string` to `ShieldedAddress` in transfer methods
  - Transaction history getter now throws "not yet implemented" error

  **Facade:**
  - `TokenTransfer` interface now requires typed addresses (`ShieldedAddress` or `UnshieldedAddress`) instead of strings
  - Split `CombinedTokenTransfer` into `ShieldedTokenTransfer` and `UnshieldedTokenTransfer` types
  - Address encoding/decoding is now handled internally - consumers pass address objects directly

  ### Migration Guide

  **Before:**

  ```typescript
  const address = MidnightBech32m.encode('undeployed', state.shielded.address).toString();
  wallet.transferTransaction([{ type: 'shielded', outputs: [{ receiverAddress: address, ... }] }]);
  ```

  **After:**

  ```typescript
  const address = await wallet.shielded.getAddress();
  wallet.transferTransaction([{ type: 'shielded', outputs: [{ receiverAddress: address, ... }] }]);
  ```

### Patch Changes

- c6f6f3e: fix: add generic to addSignature function, remove intent cloning
  - Add generic type parameter to `addSignature` to preserve transaction type instead of always returning
    `UnprovenTransaction`
  - Remove intent cloning via serialization/deserialization

- Updated dependencies [f52d01d]
- Updated dependencies [f52d01d]
  - @midnightntwrk/wallet-sdk-capabilities@3.1.0-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.0

## 1.0.0

### Patch Changes

- 3f14055: chore: bump ledger to version 6.1.0-alpha.6
- 390c797: Adds optional balancing support and refactors wallet facade API methods.

  **Breaking Changes:**
  - All balancing methods (`balanceFinalizedTransaction`, `balanceUnboundTransaction`, `balanceUnprovenTransaction`) now
    accept parameters as grouped objects (`secretKeys` and `options`) instead of individual parameters
  - The `transferTransaction` and `initSwap` methods now group parameters into `secretKeys` and `options` objects
  - Renamed `signTransaction` to `signUnprovenTransaction`

  **New Features:**
  - Add `options.tokenKindsToBalance` parameter to balancing methods, allowing selective balancing of specific token
    types (dust, shielded, unshielded) instead of always balancing all types
  - Add `options.payFees` parameter to `transferTransaction` and `initSwap` methods to control fee payment
  - Add new `signUnboundTransaction` method

  **Internal Changes:**
  - `balancingTransaction` is now optional in `UnboundTransactionRecipe` when only unshielded balancing is performed

- eec1ddb: feat: rewrite balancing recipes
- f7aac06: Update blockchain dependencies to latest versions:
  - Upgrade `@midnight-ntwrk/ledger-v7` from `7.0.0-rc.1` to `7.0.0` (stable release)
  - Update `indexer-standalone` Docker image from `3.0.0-alpha.25` to `3.0.0-rc.1`
  - Update `midnight-node` Docker image from `0.20.0-rc.1` to `0.20.0-rc.6`

- aef8d4b: Performance improvement: Shielded and Dust wallet now send events in batches of 50 or after 10 seconds if
  total events has not reached 50
- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- fb55d52: chore: initialize baseline release after introducing Changesets
- fb55d52: chore: force re-release after workspace failure
- a768341: Use fallible section to enable usage of more than 1 pair of Night input/output
- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- fb55d52: chore: bump ledger to version 6.1.0-beta.5
- 283ff55: fix: unshielded state update bug
- 446331c: feat: adds tx revert option to unshielded wallet
- b9865cf: feat: rewrite unshielded wallet runtime
- Updated dependencies [3f14055]
- Updated dependencies [fb55d52]
- Updated dependencies [fb55d52]
- Updated dependencies [94a39ef]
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
- Updated dependencies [b9865cf]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0
  - @midnightntwrk/wallet-sdk-utilities@1.0.0
  - @midnightntwrk/wallet-sdk-hd@3.0.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0

## 1.0.0-beta.19

### Patch Changes

- 390c797: Adds optional balancing support and refactors wallet facade API methods.

  **Breaking Changes:**
  - All balancing methods (`balanceFinalizedTransaction`, `balanceUnboundTransaction`, `balanceUnprovenTransaction`) now
    accept parameters as grouped objects (`secretKeys` and `options`) instead of individual parameters
  - The `transferTransaction` and `initSwap` methods now group parameters into `secretKeys` and `options` objects
  - Renamed `signTransaction` to `signUnprovenTransaction`

  **New Features:**
  - Add `options.tokenKindsToBalance` parameter to balancing methods, allowing selective balancing of specific token
    types (dust, shielded, unshielded) instead of always balancing all types
  - Add `options.payFees` parameter to `transferTransaction` and `initSwap` methods to control fee payment
  - Add new `signUnboundTransaction` method

  **Internal Changes:**
  - `balancingTransaction` is now optional in `UnboundTransactionRecipe` when only unshielded balancing is performed

- f7aac06: Update blockchain dependencies to latest versions:
  - Upgrade `@midnight-ntwrk/ledger-v7` from `7.0.0-rc.1` to `7.0.0` (stable release)
  - Update `indexer-standalone` Docker image from `3.0.0-alpha.25` to `3.0.0-rc.1`
  - Update `midnight-node` Docker image from `0.20.0-rc.1` to `0.20.0-rc.6`

- 446331c: feat: adds tx revert option to unshielded wallet
- Updated dependencies [f7aac06]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.12
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.12
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.11
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.17

## 1.0.0-beta.18

### Patch Changes

- eec1ddb: feat: rewrite balancing recipes
- a768341: Use fallible section to enable usage of more than 1 pair of Night input/output

## 1.0.0-beta.17

### Patch Changes

- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- Updated dependencies [8b8d708]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.11
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.11
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.10
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.16

## 1.0.0-beta.16

### Patch Changes

- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- Updated dependencies [94a39ef]
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.15
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.10
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.10
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.10
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.8

## 1.0.0-beta.15

### Patch Changes

- aef8d4b: Performance improvement: Shielded and Dust wallet now send events in batches of 50 or after 10 seconds if
  total events has not reached 50
- Updated dependencies [aef8d4b]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.8
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.14

## 1.0.0-beta.14

### Patch Changes

- 283ff55: fix: unshielded state update bug
- b9865cf: feat: rewrite unshielded wallet runtime
- Updated dependencies [b9865cf]
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.13

## 1.0.0-beta.13

### Patch Changes

- 3f14055: chore: bump ledger to version 6.1.0-alpha.6
- Updated dependencies [3f14055]
- Updated dependencies [2c4a115]
  - @midnightntwrk/wallet-sdk-unshielded-state@1.0.0-beta.11
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.9
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.9

## 1.0.0-beta.12

### Patch Changes

- Updated dependencies [fb55d52]
- Updated dependencies [a06ccf3]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.8
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.7
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.8
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.12

## 1.0.0-beta.11

### Patch Changes

- 1db4280: chore: bump ledger to version 6.1.0-beta.5
- Updated dependencies [976628a]
- Updated dependencies [1db4280]
- Updated dependencies [646c8df]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-unshielded-state@1.0.0-beta.10
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.7
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.11
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.8
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.7

## 1.0.0-beta.10

### Patch Changes

- 2a0d132: chore: force re-release after workspace failure
- Updated dependencies [2a0d132]
  - @midnightntwrk/wallet-sdk-unshielded-state@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.6
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.10
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.6
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.6
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.6

## 1.0.0-beta.9

### Patch Changes

- ae22baf: chore: initialize baseline release after introducing Changesets
- Updated dependencies [ae22baf]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.6
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.5
  - @midnightntwrk/wallet-sdk-capabilities@3.0.0-beta.5
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.5
  - @midnightntwrk/wallet-sdk-indexer-client@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-unshielded-state@1.0.0-beta.8
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.5
