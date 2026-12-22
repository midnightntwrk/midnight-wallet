# @midnightntwrk/wallet-sdk-abstractions

## 4.0.0-rc.0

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

## 3.0.0

### Major Changes

- 1e0ea94: Breaking changes since 2.x

  - Transaction history follows each transaction's lifecycle. `TransactionHistoryStorage` replaces `upsert` with
    `gotPending`, `gotFinalized` and `gotRejected`, split across the `TransactionHistoryReader` and
    `TransactionHistoryWriter` interfaces. `TransactionHistoryCommon` and `TransactionHistoryCommonSchema` are now
    `TransactionHistoryEntryCommon` and `TransactionHistoryEntryCommonSchema`, which require a `lifecycle` (`pending`,
    `finalized` or `rejected`) and `identifiers`, while `protocolVersion` and `status` become optional, known once the
    chain has settled the transaction; extend them with `extendEntrySchema`. A recorded inclusion wins over a later
    rejection: `gotRejected` writes nothing for a transaction a finalized entry covers, and `gotFinalized` clears the
    pending and rejected entries it covers under another hash (`coversTransaction` is the test). A custom storage must
    follow the same rules.
  - Histories are saved as `{ version: 'v2', entries }`, which 2.x cannot open. A history saved by 2.x (a bare array)
    still restores, each entry as `finalized`, with empty `identifiers` where it had none.
  - `InMemoryTransactionHistoryStorage.restore` throws `TransactionHistoryFormat.TransactionHistoryRestoreError`, which
    carries a `reason`, instead of the parser's own error; the new `tryRestore` returns it as a `Left`.
    `NoOpTransactionHistoryStorage.serialize` writes an empty `v2` history.
  - `ProtocolState` requires a `variantTag`, naming the variant whose state it holds.

### Minor Changes

- 1e0ea94: Additions since 2.x

  - `WalletTransaction`, a handle that carries a transaction together with the protocol version it was built for and its
    stage, `'Unproven'`, `'Unbound'` or `'Finalized'` (typed `UnprovenTx`, `UnboundTx` and `FinalizedTx`, or `AnyTx` for
    any). Seal a ledger transaction with `WalletTransaction.adopt(stage, tx, protocolVersion)`. Read it back with
    `WalletTransaction.unwrapWithin(handle, range)`, an `Either` that fails with `ProtocolVersionMismatchError` for the
    other ledger version and with `ForeignTransactionHandleError` for a handle sealed by another copy of the package.
    Move it across a process boundary with `toWire` and `fromWire` (`WireFormatError`).
  - `ProtocolVersion.ForkSchedule`, `V9NativeForkVersion` (2000000, the value a 2.x node reports),
    `V9NativeForkSchedule` (`{ v9: V9NativeForkVersion }`) and `epochOf`, and `ProtocolVersion.Registry`, which keys
    values such as codecs, provers or variants by the protocol-version range each serves (`makeRegistry`,
    `makeRegistryFromActivations`, `select`).
  - `IndexerLiveness`, the verdict of cross-checking an indexer against a node (`InSync`, `Ahead`, `Behind`, `Unknown`,
    `WrongNetwork`, `Unavailable` or `Skipped`), with `evaluate`, `evaluateTips`, `blocksSyncCompletion`, `equivalent`
    and `sameBlockHash`.
  - `SnapshotFormat`, `SnapshotRouting` and `TransactionHistoryFormat`, the primitives with which a wallet package
    versions what it saves: it records a snapshot's format `version` and the variant that wrote it (`versionField`,
    `writtenByField`), routes a snapshot to that variant on restore (`routeSnapshot`), and refuses an unknown version
    with `SnapshotRestoreError` (`readSnapshot`). With `readSnapshotWithUnknownFields`, `writeSnapshot` and
    `withUnknownFields` it keeps the fields it does not declare and writes them back, so a field written by a later
    release survives a rollback.
  - `Token.night`, `TokenType`, `parseTokenType` and `InvalidTokenTypeError`, so token types need no ledger import;
    `VariantState`, the sealed state a wallet exposes; `UnshieldedUtxo`; `NetworkId.StageNet`.

### Patch Changes

- 1e0ea94: Fixes and other changes since 2.x

  - `InMemoryTransactionHistoryStorage` keeps the fields of a stored entry, and of the stored history, that its schema
    does not declare, and writes them back on `serialize`; 2.x dropped them on read. A top-level `__proto__` is carried
    as an ordinary field.

## 3.0.0-rc.2

### Major Changes

- 1e0ea94: Breaking changes since 2.x

  - Transaction history follows each transaction's lifecycle. `TransactionHistoryStorage` replaces `upsert` with
    `gotPending`, `gotFinalized` and `gotRejected`, split across the `TransactionHistoryReader` and
    `TransactionHistoryWriter` interfaces. `TransactionHistoryCommon` and `TransactionHistoryCommonSchema` are now
    `TransactionHistoryEntryCommon` and `TransactionHistoryEntryCommonSchema`, which require a `lifecycle` (`pending`,
    `finalized` or `rejected`) and `identifiers`, while `protocolVersion` and `status` become optional, known once the
    chain has settled the transaction; extend them with `extendEntrySchema`. A recorded inclusion wins over a later
    rejection: `gotRejected` writes nothing for a transaction a finalized entry covers, and `gotFinalized` clears the
    pending and rejected entries it covers under another hash (`coversTransaction` is the test). A custom storage must
    follow the same rules.
  - Histories are saved as `{ version: 'v2', entries }`, which 2.x cannot open. A history saved by 2.x (a bare array)
    still restores, each entry as `finalized`, with empty `identifiers` where it had none.
  - `InMemoryTransactionHistoryStorage.restore` throws `TransactionHistoryFormat.TransactionHistoryRestoreError`, which
    carries a `reason`, instead of the parser's own error; the new `tryRestore` returns it as a `Left`.
    `NoOpTransactionHistoryStorage.serialize` writes an empty `v2` history.
  - `ProtocolState` requires a `variantTag`, naming the variant whose state it holds.

### Minor Changes

- 1e0ea94: Additions since 2.x

  - `WalletTransaction`, a handle that carries a transaction together with the protocol version it was built for and its
    stage, `'Unproven'`, `'Unbound'` or `'Finalized'` (typed `UnprovenTx`, `UnboundTx` and `FinalizedTx`, or `AnyTx` for
    any). Seal a ledger transaction with `WalletTransaction.adopt(stage, tx, protocolVersion)`. Read it back with
    `WalletTransaction.unwrapWithin(handle, range)`, an `Either` that fails with `ProtocolVersionMismatchError` for the
    other ledger version and with `ForeignTransactionHandleError` for a handle sealed by another copy of the package.
    Move it across a process boundary with `toWire` and `fromWire` (`WireFormatError`).
  - `ProtocolVersion.ForkSchedule`, `V9NativeForkVersion` (2000000, the value a 2.x node reports),
    `V9NativeForkSchedule` (`{ v9: V9NativeForkVersion }`) and `epochOf`, and `ProtocolVersion.Registry`, which keys
    values such as codecs, provers or variants by the protocol-version range each serves (`makeRegistry`,
    `makeRegistryFromActivations`, `select`).
  - `IndexerLiveness`, the verdict of cross-checking an indexer against a node (`InSync`, `Ahead`, `Behind`, `Unknown`,
    `WrongNetwork`, `Unavailable` or `Skipped`), with `evaluate`, `evaluateTips`, `blocksSyncCompletion`, `equivalent`
    and `sameBlockHash`.
  - `SnapshotFormat`, `SnapshotRouting` and `TransactionHistoryFormat`, the primitives with which a wallet package
    versions what it saves: it records a snapshot's format `version` and the variant that wrote it (`versionField`,
    `writtenByField`), routes a snapshot to that variant on restore (`routeSnapshot`), and refuses an unknown version
    with `SnapshotRestoreError` (`readSnapshot`). With `readSnapshotWithUnknownFields`, `writeSnapshot` and
    `withUnknownFields` it keeps the fields it does not declare and writes them back, so a field written by a later
    release survives a rollback.
  - `Token.night`, `TokenType`, `parseTokenType` and `InvalidTokenTypeError`, so token types need no ledger import;
    `VariantState`, the sealed state a wallet exposes; `UnshieldedUtxo`; `NetworkId.StageNet`.

### Patch Changes

- 1e0ea94: Fixes and other changes since 2.x

  - `InMemoryTransactionHistoryStorage` keeps the fields of a stored entry, and of the stored history, that its schema
    does not declare, and writes them back on `serialize`; 2.x dropped them on read. A top-level `__proto__` is carried
    as an ordinary field.

## 3.0.0-rc.1

### Major Changes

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

## 3.0.0-rc.0

### Patch Changes

- db9102e: chore: cut the first 2.x release candidate — republish the v2 line under the `rc` dist-tag

## 3.0.0-beta.2

### Patch Changes

- 7025e69: Add `WalletFacade.adoptTransaction(bytes, stage)`, for reading a transaction from bytes that name no protocol
  version.

  Bytes that reach a wallet from outside the SDK carry no version stamp — the DApp Connector API passes a serialized
  transaction and nothing else — so, until now, every wallet exposing a connector had to write the same routing by hand:
  read `activeProtocolVersion` off the facade's state, compare it to `forks.v9`, pick `wallet-sdk/ledger/v8` or `/v9`,
  map the handle's stage to the ledger's signature/proof/binding marker triple, deserialize, and seal the result with
  `WalletTransaction.adopt`. The stage-to-markers mapping in particular existed nowhere in the SDK, leaving each
  implementation to re-derive it.

  `adoptTransaction` does that routing with the facade's own current protocol version, and returns the sealed handle:

  ```ts
  // before
  const version = (await firstValueFrom(facade.state())).activeProtocolVersion;
  const markers = { Unproven: [...], Unbound: [...], Finalized: [...] }[stage];
  const transaction =
    version < configuration.forks.v9 ? v8.Transaction.deserialize(...markers, bytes) : v9.Transaction.deserialize(...markers, bytes);
  const handle = WalletTransaction.adopt(stage, transaction, version);

  // after
  const handle = facade.adoptTransaction(bytes, stage);
  ```

  Bytes written by the other ledger version — a dApp that authored on the other side of a protocol boundary — are
  refused with a `WireFormatError` naming the protocol version the wallet is acting at, rather than the ledger's raw
  serialization-tag mismatch. The policy above it stays with the wallet: whether to accept dApp bytes at all, whether to
  refuse while the wallets are still crossing, and how to map the refusal onto the connector's own error codes.

## 3.0.0-beta.1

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

## 3.0.0-beta.0

### Major Changes

- e89ab0b: Track transaction lifecycle in transaction history. Submitted transactions are now recorded as pending,
  transition to finalized once confirmed by the indexer, and to rejected if they are reverted — giving a single,
  consistent view of in-flight and settled transactions.

## 2.1.0

### Minor Changes

- 7f82432: Introduce a shared transaction history storage layer with support for wallet-specific augmentation.
  Reimplement shielded wallet transaction history and refactor unshielded wallet transaction history to use the new
  shared storage.

### Patch Changes

- c1ae369: Fix transaction history race condition by consolidating merge logic in the facade and delegating it to
  storage at construction time.

## 2.0.0

### Major Changes

- 3843720: Replace `SerializedUnprovenTransaction` with `SerializedTransaction`, a simplified type for holding
  serialized transaction bytes

### Patch Changes

- 0f29d01: - Moved `SyncProgress` from `wallet-sdk-shielded/v1` into `wallet-sdk-abstractions` so it can be shared
  across wallet implementations
  - Refactored `CoreWallet` in the dust wallet from a class to a plain object type + namespace, improving composability
  - Added `WalletError` type to the dust wallet for structured error handling
  - Added coin data to unshielded transaction history
  - Removed unused `wallet-sdk-hd` dependency from `wallet-sdk-unshielded-wallet`
  - Cleaned up `ProgressUpdate` type and `progress()` method from `TransactionHistoryCapability` in the shielded wallet
    (superseded by the shared `SyncProgress`)

## 2.0.0-rc.1

### Patch Changes

- 0f29d01: - Moved `SyncProgress` from `wallet-sdk-shielded/v1` into `wallet-sdk-abstractions` so it can be shared
  across wallet implementations
  - Refactored `CoreWallet` in the dust wallet from a class to a plain object type + namespace, improving composability
  - Added `WalletError` type to the dust wallet for structured error handling
  - Added coin data to unshielded transaction history
  - Removed unused `wallet-sdk-hd` dependency from `wallet-sdk-unshielded-wallet`
  - Cleaned up `ProgressUpdate` type and `progress()` method from `TransactionHistoryCapability` in the shielded wallet
    (superseded by the shared `SyncProgress`)

## 2.0.0-rc.0

### Major Changes

- 3843720: Replace `SerializedUnprovenTransaction` with `SerializedTransaction`, a simplified type for holding
  serialized transaction bytes

## 1.0.0

### Minor Changes

- fb55d52: chore: add network id for qanet

### Patch Changes

- a06ccf3: Adds missing main property in the package.json file for the abstractions package
- fb55d52: chore: initialize baseline release after introducing Changesets
- fb55d52: chore: force re-release after workspace failure
- bcef7d8: Allow TX creation with no own outputs
- fb55d52: chore: bump ledger to version 6.1.0-beta.5

## 1.0.0-beta.10

### Patch Changes

- bcef7d8: Allow TX creation with no own outputs

## 1.0.0-beta.9

### Patch Changes

- a06ccf3: Adds missing main property in the package.json file for the abstractions package

## 1.0.0-beta.8

### Minor Changes

- 646c8df: chore: add network id for qanet

### Patch Changes

- 1db4280: chore: bump ledger to version 6.1.0-beta.5

## 1.0.0-beta.7

### Patch Changes

- 2a0d132: chore: force re-release after workspace failure

## 1.0.0-beta.6

### Patch Changes

- ae22baf: chore: initialize baseline release after introducing Changesets
