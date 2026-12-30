# @midnightntwrk/wallet-sdk-capabilities

## 5.0.0-rc.1

### Patch Changes

- Updated dependencies [7b20256]
- Updated dependencies [dccc9f9]
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.1
  - @midnightntwrk/wallet-sdk-node-client@3.0.0-rc.1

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

- Updated dependencies [9cb2369]
- Updated dependencies [9be9a24]
- Updated dependencies [c419aa8]
- Updated dependencies [0e5f095]
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.0
  - @midnightntwrk/wallet-sdk-abstractions@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-prover-client@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-node-client@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.2-rc.0

## 4.0.1

### Patch Changes

- 5932cd8: fix(facade): keep a submitted transaction's coins and Dust booked unless the failure proves no block holds it

  `WalletFacade.submitTransaction` used to release every booking on any submission error, including errors raised after
  the transaction was already in a block (finality timeout, unparseable block number, stream ending early), so the
  wallets offered spent coins and Dust until sync caught up.

  Now it releases only when the failure proves this send is in no block (usurped, invalid, a pool refusal code, never
  sent, or a simulator discard) and it was the only send of the transaction: no other send in flight, no earlier send,
  end or revert in its lifecycle record, and its TTL not passed. Everything else, `Dropped` included, keeps the bookings
  until sync or the TTL settles them. The error still reaches the caller.

  When the release itself fails, `submitTransaction` rejects with an `AggregateError` (the submission error first, then
  each failed release or record update). An application `SubmissionService` that rejects with its own error keeps its
  bookings until sync or the TTL settles them.

  Capabilities exports `classifySubmissionFailure`, `SubmissionFailure` and `Lifecycle.isCoveredBy`.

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

- Updated dependencies [970bc1d]
- Updated dependencies [a81da4c]
- Updated dependencies [6b9607d]
  - @midnightntwrk/wallet-sdk-prover-client@2.0.1
  - @midnightntwrk/wallet-sdk-node-client@2.0.1
  - @midnightntwrk/wallet-sdk-utilities@1.3.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1

## 4.0.1-rc.0

### Patch Changes

- 5932cd8: fix(facade): keep a submitted transaction's coins and Dust booked unless the failure proves no block holds it

  `WalletFacade.submitTransaction` used to release every booking on any submission error, including errors raised after
  the transaction was already in a block (finality timeout, unparseable block number, stream ending early), so the
  wallets offered spent coins and Dust until sync caught up.

  Now it releases only when the failure proves this send is in no block (usurped, invalid, a pool refusal code, never
  sent, or a simulator discard) and it was the only send of the transaction: no other send in flight, no earlier send,
  end or revert in its lifecycle record, and its TTL not passed. Everything else, `Dropped` included, keeps the bookings
  until sync or the TTL settles them. The error still reaches the caller.

  When the release itself fails, `submitTransaction` rejects with an `AggregateError` (the submission error first, then
  each failed release or record update). An application `SubmissionService` that rejects with its own error keeps its
  bookings until sync or the TTL settles them.

  Capabilities exports `classifySubmissionFailure`, `SubmissionFailure` and `Lifecycle.isCoveredBy`.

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

- Updated dependencies [6bf13d8]
- Updated dependencies [a81da4c]
- Updated dependencies [6b9607d]
  - @midnightntwrk/wallet-sdk-prover-client@2.0.1-rc.0
  - @midnightntwrk/wallet-sdk-node-client@2.0.1-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.1-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1-rc.0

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

  In 3.x this package served ledger-v8 alone. It now serves `@midnightntwrk/ledger-v8` and `@midnightntwrk/ledger-v9`
  side by side, and its proving, simulation and submission names say which ledger version they serve.

  - **Proving.** `ProvingService<TProven, TUnproven>` and `ProvingServiceEffect<TProven, TUnproven>` name the unproven
    transaction they accept as well as the one they return, with no defaults, and fail with `ProvingFailure`. The 3.x
    factories, all of them ledger-v8, are renamed:

    | 3.x                                   | Now                                     |
    | ------------------------------------- | --------------------------------------- |
    | `fromProvingProvider(Effect)`         | `fromV8ProvingProvider(Effect)`         |
    | `makeServerProvingServiceEffect`      | `makeV8ServerProvingServiceEffect`      |
    | `makeWasmProvingServiceEffect`        | `makeV8WasmProvingServiceEffect`        |
    | `makeSimulatorProvingService(Effect)` | `makeV8SimulatorProvingService(Effect)` |
    | `UnboundTransaction`                  | `V8UnboundTransaction`                  |

    `makeDefaultProvingService(Effect)`, `makeServerProvingService` and `makeWasmProvingService` are removed: use
    `makeDefaultVersionedProvingService(configuration, forks)`, which routes each transaction to its ledger version's
    backend, or a ledger-v9 factory such as `makeV9ServerProvingService`. `DefaultProvingConfiguration` is
    `{ provingServerUrl?, provers? }`.

  - **Pending transactions become transaction lifecycle records.** `./pendingTransactions` is replaced by
    `./transactionLifecycle`, and `PendingTransactionsService`, `PendingTransactionsServiceImpl`,
    `PendingTransactionsServiceEffect` and `PendingTransactionsServiceEffectImpl` by `TransactionLifecycleService`,
    `TransactionLifecycleServiceImpl`, `TransactionLifecycleServiceEffect` and `TransactionLifecycleServiceEffectImpl`,
    which keep one record per transaction (see the additions). `addPendingTransaction(tx)` becomes `submitted(facts)`
    and `clear(tx)` becomes `reverted(identifiers)`; `state()` returns `{ records }`. `init` and `restore` take
    `txTraits`, a trait per ledger version (wrap a single trait with `TransactionTraits.singleTrait`), and an optional
    clock. A custom service implements the whole interface, `serializeState()` included. `PendingTransactions` and its
    state functions are replaced by the `Lifecycle`, `TransactionTraits` and `LifecycleFormat` namespaces, and
    `InitParams` and `DefaultPendingTransactionsServiceConfiguration` by `TransactionLifecycleServiceInitParams` and
    `DefaultTransactionLifecycleServiceConfiguration`.
  - **Transaction traits.** A `TransactionTrait` provides `intentHashes`, `inputs` and `ttl`, and no longer
    `hasTTLExpired` or `isOneIncludedInOther`. It may add `formOf`, and `deserialize` takes an optional form.
  - **Stored format.** The service saves format `v2`. A `v1` store saved by 3.x is read and upgraded; 3.x cannot read
    `v2`.
  - **Simulation.** The simulators are exported per ledger version: 3.x's `Simulator` and its helpers are now under
    `V8`, ledger-v9's under `V9`, and no single-ledger simulator is exported unqualified. The deprecated
    `getBlockEventsSince` is removed (use `getBlockEventsFrom`). `makeSimulatorSubmissionService` and
    `SimulatorSubmissionConfiguration` are now `makeV9SimulatorSubmissionService` and
    `V9SimulatorSubmissionConfiguration`, over the ledger-v9 simulator.
  - **Submission.** `makeDefaultSubmissionService(Effect)` submits either ledger version's finalized transaction
    (`AnyVersionFinalizedTransaction`) when no transaction type is named.
  - **Dependencies.** Depends on `@midnightntwrk/ledger-v9` `^1.0.0` beside `@midnightntwrk/ledger-v8`, and on
    `@midnightntwrk/zkir-v2` `^2.2.0`.

### Minor Changes

- 1e0ea94: Additions since 3.x

  - **Proving by ledger version.** A `VersionedProvingService` routes each transaction to the backend of the ledger
    version it was built for. `makeDefaultVersionedProvingService(Effect)(configuration, forks)` builds one from
    `provers: { v8?, v9 }` (each `{ kind: 'server', url }` or `{ kind: 'wasm' }`) or from `provingServerUrl`, a proof
    server under both keys; `provers` wins when both are given. It returns an `Either` that fails with
    `ProvingConfigurationError` when neither is given. A version with no backend fails with
    `UnsupportedProvingVersionError`, and a backend handed the other ledger version's transaction fails with
    `ProvingEpochMismatchError`. Ledger-v9 backends: `fromV9ProvingProvider(Effect)`,
    `makeV9ServerProvingService(Effect)`, `makeV9WasmProvingService(Effect)`, `makeV9WasmProvingServices` and
    `makeV9SimulatorProvingService(Effect)`, with the `V8`, `V9` and `AnyVersion` transaction types. The in-process
    backend proves each ledger version with that version's key material.
  - **Transaction lifecycle.** `TransactionLifecycleService` keeps one record per transaction from balancing to its
    final state: `Balanced`, `Finalized` and `Submitted`, ending `Confirmed`, `Rejected`, `Orphaned`, `Expired` or
    `Reverted`. The wallet reports each step (`balanced`, `finalized`, `submitted`, `reverted`, and `included` for an
    inclusion its own sync sees first), and the service settles submitted transactions against the indexer;
    `orphanBeyond(chainNow)` ends every live record a protocol upgrade stranded. `balanced(facts)` expects the
    transaction with its proofs erased, so a saved store holds no proof. An ended record stays until its TTL passes
    (`Lifecycle.isLive`). `serializeState()` saves the store and `TransactionLifecycleServiceImpl.restore` reads it
    back, keeping fields it does not declare. `stop()` guarantees that no indexer query runs after it resolves.
  - **Validation** (`./validation`). A well-formedness check per ledger version, routed by
    `makeDefaultVersionedValidationService(Effect)(dependencies, forks.v9)`:
    `validateTx(tx, protocolVersion, { flags, blockData? })`. It validates against real ledger parameters, taken from
    `blockData` when given and fetched otherwise (`makeDefaultBlockDataFetcher`), and refuses the other ledger version's
    parameters with `LedgerParametersMismatchError`. Failures are tagged errors: `WellFormedError`,
    `ValidationFetchError`. `withLedgerParameters` types block data whose parameters arrive as `unknown`.
  - **New subpaths.** `./chainVersion` (`makeIndexerChainVersionProbe`, which asks the indexer the protocol version of
    the chain's first block), `./codecs` (`LedgerParametersCodec`) and `./signatures` (`Signing`, the SDK's own
    signature, signing-key and verifying-key shapes, with converters to and from ledger-v8's).
  - **Fork simulation.** `ForkSimulator` drives one simulated chain across a protocol boundary, and the `V8` and `V9`
    simulators schedule protocol versions (`scheduleFork`, `setProtocolVersion`).
  - **Indexer liveness.** `LivenessServiceImpl` and `makeDefaultLivenessReads` cross-check an indexer's reported tip
    against a node's finalized head, with `DEFAULT_LIVENESS_CONFIGURATION`, `DEFAULT_POLL_INTERVAL` (30 s) and
    `DEFAULT_POLL_TIMEOUT` (20 s).

### Patch Changes

- 1e0ea94: Fixes and other changes since 3.x

  - Closing the default submission service no longer waits for a node that never connected: `close()` interrupts a
    connection still in progress, and a submission made after that fails with a `SubmissionError`.
  - The stored transaction set keeps the top-level fields this build does not declare, and writes them back.

- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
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
  - @midnightntwrk/wallet-sdk-node-client@2.0.0
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0

## 4.0.0-rc.2

### Major Changes

- 1e0ea94: Breaking changes since 3.x

  In 3.x this package served ledger-v8 alone. It now serves `@midnight-ntwrk/ledger-v8` and `@midnightntwrk/ledger-v9`
  side by side, and its proving, simulation and submission names say which ledger version they serve.

  - **Proving.** `ProvingService<TProven, TUnproven>` and `ProvingServiceEffect<TProven, TUnproven>` name the unproven
    transaction they accept as well as the one they return, with no defaults, and fail with `ProvingFailure`. The 3.x
    factories, all of them ledger-v8, are renamed:

    | 3.x                                   | Now                                     |
    | ------------------------------------- | --------------------------------------- |
    | `fromProvingProvider(Effect)`         | `fromV8ProvingProvider(Effect)`         |
    | `makeServerProvingServiceEffect`      | `makeV8ServerProvingServiceEffect`      |
    | `makeWasmProvingServiceEffect`        | `makeV8WasmProvingServiceEffect`        |
    | `makeSimulatorProvingService(Effect)` | `makeV8SimulatorProvingService(Effect)` |
    | `UnboundTransaction`                  | `V8UnboundTransaction`                  |

    `makeDefaultProvingService(Effect)`, `makeServerProvingService` and `makeWasmProvingService` are removed: use
    `makeDefaultVersionedProvingService(configuration, forks)`, which routes each transaction to its ledger version's
    backend, or a ledger-v9 factory such as `makeV9ServerProvingService`. `DefaultProvingConfiguration` is
    `{ provingServerUrl?, provers? }`.

  - **Pending transactions become transaction lifecycle records.** `./pendingTransactions` is replaced by
    `./transactionLifecycle`, and `PendingTransactionsService`, `PendingTransactionsServiceImpl`,
    `PendingTransactionsServiceEffect` and `PendingTransactionsServiceEffectImpl` by `TransactionLifecycleService`,
    `TransactionLifecycleServiceImpl`, `TransactionLifecycleServiceEffect` and `TransactionLifecycleServiceEffectImpl`,
    which keep one record per transaction (see the additions). `addPendingTransaction(tx)` becomes `submitted(facts)`
    and `clear(tx)` becomes `reverted(identifiers)`; `state()` returns `{ records }`. `init` and `restore` take
    `txTraits`, a trait per ledger version (wrap a single trait with `TransactionTraits.singleTrait`), and an optional
    clock. A custom service implements the whole interface, `serializeState()` included. `PendingTransactions` and its
    state functions are replaced by the `Lifecycle`, `TransactionTraits` and `LifecycleFormat` namespaces, and
    `InitParams` and `DefaultPendingTransactionsServiceConfiguration` by `TransactionLifecycleServiceInitParams` and
    `DefaultTransactionLifecycleServiceConfiguration`.
  - **Transaction traits.** A `TransactionTrait` provides `intentHashes`, `inputs` and `ttl`, and no longer
    `hasTTLExpired` or `isOneIncludedInOther`. It may add `formOf`, and `deserialize` takes an optional form.
  - **Stored format.** The service saves format `v2`. A `v1` store saved by 3.x is read and upgraded; 3.x cannot read
    `v2`.
  - **Simulation.** The simulators are exported per ledger version: 3.x's `Simulator` and its helpers are now under
    `V8`, ledger-v9's under `V9`, and no single-ledger simulator is exported unqualified. The deprecated
    `getBlockEventsSince` is removed (use `getBlockEventsFrom`). `makeSimulatorSubmissionService` and
    `SimulatorSubmissionConfiguration` are now `makeV9SimulatorSubmissionService` and
    `V9SimulatorSubmissionConfiguration`, over the ledger-v9 simulator.
  - **Submission.** `makeDefaultSubmissionService(Effect)` submits either ledger version's finalized transaction
    (`AnyVersionFinalizedTransaction`) when no transaction type is named.
  - **Dependencies.** Depends on `@midnightntwrk/ledger-v9` `1.0.0-rc.7` beside `@midnight-ntwrk/ledger-v8`, and on
    `@midnight-ntwrk/zkir-v2` `2.2.0-rc.6`.

### Minor Changes

- 1e0ea94: Additions since 3.x

  - **Proving by ledger version.** A `VersionedProvingService` routes each transaction to the backend of the ledger
    version it was built for. `makeDefaultVersionedProvingService(Effect)(configuration, forks)` builds one from
    `provers: { v8?, v9 }` (each `{ kind: 'server', url }` or `{ kind: 'wasm' }`) or from `provingServerUrl`, a proof
    server under both keys; `provers` wins when both are given. It returns an `Either` that fails with
    `ProvingConfigurationError` when neither is given. A version with no backend fails with
    `UnsupportedProvingVersionError`, and a backend handed the other ledger version's transaction fails with
    `ProvingEpochMismatchError`. Ledger-v9 backends: `fromV9ProvingProvider(Effect)`,
    `makeV9ServerProvingService(Effect)`, `makeV9WasmProvingService(Effect)`, `makeV9WasmProvingServices` and
    `makeV9SimulatorProvingService(Effect)`, with the `V8`, `V9` and `AnyVersion` transaction types. The in-process
    backend proves each ledger version with that version's key material.
  - **Transaction lifecycle.** `TransactionLifecycleService` keeps one record per transaction from balancing to its
    final state: `Balanced`, `Finalized` and `Submitted`, ending `Confirmed`, `Rejected`, `Orphaned`, `Expired` or
    `Reverted`. The wallet reports each step (`balanced`, `finalized`, `submitted`, `reverted`, and `included` for an
    inclusion its own sync sees first), and the service settles submitted transactions against the indexer;
    `orphanBeyond(chainNow)` ends every live record a protocol upgrade stranded. `balanced(facts)` expects the
    transaction with its proofs erased, so a saved store holds no proof. An ended record stays until its TTL passes
    (`Lifecycle.isLive`). `serializeState()` saves the store and `TransactionLifecycleServiceImpl.restore` reads it
    back, keeping fields it does not declare. `stop()` guarantees that no indexer query runs after it resolves.
  - **Validation** (`./validation`). A well-formedness check per ledger version, routed by
    `makeDefaultVersionedValidationService(Effect)(dependencies, forks.v9)`:
    `validateTx(tx, protocolVersion, { flags, blockData? })`. It validates against real ledger parameters, taken from
    `blockData` when given and fetched otherwise (`makeDefaultBlockDataFetcher`), and refuses the other ledger version's
    parameters with `LedgerParametersMismatchError`. Failures are tagged errors: `WellFormedError`,
    `ValidationFetchError`. `withLedgerParameters` types block data whose parameters arrive as `unknown`.
  - **New subpaths.** `./chainVersion` (`makeIndexerChainVersionProbe`, which asks the indexer the protocol version of
    the chain's first block), `./codecs` (`LedgerParametersCodec`) and `./signatures` (`Signing`, the SDK's own
    signature, signing-key and verifying-key shapes, with converters to and from ledger-v8's).
  - **Fork simulation.** `ForkSimulator` drives one simulated chain across a protocol boundary, and the `V8` and `V9`
    simulators schedule protocol versions (`scheduleFork`, `setProtocolVersion`).
  - **Indexer liveness.** `LivenessServiceImpl` and `makeDefaultLivenessReads` cross-check an indexer's reported tip
    against a node's finalized head, with `DEFAULT_LIVENESS_CONFIGURATION`, `DEFAULT_POLL_INTERVAL` (30 s) and
    `DEFAULT_POLL_TIMEOUT` (20 s).

### Patch Changes

- 1e0ea94: Fixes and other changes since 3.x

  - Closing the default submission service no longer waits for a node that never connected: `close()` interrupts a
    connection still in progress, and a submission made after that fails with a `SubmissionError`.
  - The stored transaction set keeps the top-level fields this build does not declare, and writes them back.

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
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-rc.1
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

### Patch Changes

- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [7ee351c]
- Updated dependencies [1660f24]
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.1

## 4.0.0-rc.0

### Patch Changes

- db9102e: chore: cut the first 2.x release candidate — republish the v2 line under the `rc` dist-tag
- Updated dependencies [db9102e]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-rc.0

## 4.0.0-beta.4

### Patch Changes

- ac825c0: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.0-rc.5 (proof server stays at 9.0.0-rc.7, the build
  ledger-v9 rc.5 declares)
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

- Updated dependencies [7025e69]
- Updated dependencies [ac825c0]
- Updated dependencies [3ccc26e]
- Updated dependencies [12ca8b1]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-beta.2
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.4
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.4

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
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.3
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.3
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-beta.0

## 4.0.0-beta.2

### Patch Changes

- 3c06af2: chore: upgrade ledger to 1.0.0-rc.3
- Updated dependencies [3c06af2]
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.2
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.2

## 4.0.0-beta.1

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
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.1
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.1

## 4.0.0-beta.0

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

### Minor Changes

- ef16433: Add `WalletFacade.validateTransaction` for pre-submission well-formedness checks. Validation logic lives in a
  new `ValidationService` (in `@midnightntwrk/wallet-sdk-capabilities/validation`); the facade method is a thin
  delegate.

  The signature accepts an options bag — `validateTransaction(tx, { flags, blockData? })` — supporting
  `FinalizedTransaction`, `UnboundTransaction`, and `UnprovenTransaction`. Validation always uses real on-chain ledger
  parameters; if `blockData` is provided it is reused, otherwise the service fetches via the configured
  `fetchBlockData`. Recipes returned by balancing methods (`FinalizedTransactionRecipe`, `UnboundTransactionRecipe`,
  `UnprovenTransactionRecipe`) now expose an optional `blockData` field, carried through `signRecipe`, so callers can
  chain `balance → validate → submit` without a redundant fetch.

  Errors are now typed: `WellFormedError` and `ValidationFetchError` (both `Data.TaggedError`), exported from the
  facade.

  New `InitParams` factories:

  - `validationService` — override the default validation service.
  - `fetchBlockData` — override the default indexer-backed block-data fetcher (use `makeSimulatorBlockDataFetcher` for
    simulator-based tests).

### Patch Changes

- Updated dependencies [44bbcae]
- Updated dependencies [ce4cd19]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.4-beta.0
  - @midnightntwrk/wallet-sdk-node-client@2.0.0-beta.0
  - @midnightntwrk/wallet-sdk-prover-client@2.0.0-beta.0

## 3.3.1

### Patch Changes

- 7452e96: Bump `@midnight-ntwrk/ledger-v8` from `^8.0.3` to `^8.1.0`. Internal balancing flows in `dust-wallet`,
  `unshielded-wallet`, and `shielded-wallet` are refactored to use the new ledger 8.1.0 builder API
  (`Transaction.addIntent`, `Transaction.addZswapOffer`) instead of post-construction field mutation on
  `Transaction.fromParts(...)`. No public API changes; consumers must resolve `@midnight-ntwrk/ledger-v8` to `>=8.1.0`.
- Updated dependencies [6e187fe]
- Updated dependencies [7452e96]
- Updated dependencies [25f58b4]
  - @midnightntwrk/wallet-sdk-utilities@1.2.0
  - @midnightntwrk/wallet-sdk-node-client@1.1.2
  - @midnightntwrk/wallet-sdk-prover-client@1.2.2
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.2

## 3.3.0

### Minor Changes

- e57a94b: Unify Simulator into capabilities package with proper fee payment and block production model

### Patch Changes

- 0db3290: chore: bump ledger version to 8.0.3
- 7f82432: Introduce a shared transaction history storage layer with support for wallet-specific augmentation.
  Reimplement shielded wallet transaction history and refactor unshielded wallet transaction history to use the new
  shared storage.
- Updated dependencies [e57a94b]
- Updated dependencies [c1ae369]
- Updated dependencies [0db3290]
- Updated dependencies [7f82432]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.1
  - @midnightntwrk/wallet-sdk-abstractions@2.1.0
  - @midnightntwrk/wallet-sdk-prover-client@1.2.1
  - @midnightntwrk/wallet-sdk-node-client@1.1.1
  - @midnightntwrk/wallet-sdk-utilities@1.1.1

## 3.2.0

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- Updated dependencies [9d71d25]
- Updated dependencies [1fa7e03]
- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.0
  - @midnightntwrk/wallet-sdk-node-client@1.1.0
  - @midnightntwrk/wallet-sdk-utilities@1.1.0
  - @midnightntwrk/wallet-sdk-prover-client@1.2.0

## 3.2.0-rc.0

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- Updated dependencies [9d71d25]
- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.1.0-rc.0
  - @midnightntwrk/wallet-sdk-prover-client@1.2.0-rc.0
  - @midnightntwrk/wallet-sdk-node-client@1.1.0-rc.0

## 3.1.0

### Minor Changes

- f52d01d: - expose functions for reverting pending coins (booked for a pending transaction) from a provided transaction
  - extract submission into `@midnightntwrk/wallet-sdk-capabilities` package as a standalone service and integrate it
    into the `WalletFacade`
  - make `WalletFacade` revert transaction upon submission failure
  - change initialization of `WalletFacade` to a static async method `WalletFacade.init` taking a configuration object.
    This will allow non-breaking future initialization changes when e.g. new services are being integrated into the
    facade.
- f52d01d: - Create a pending transactions service in the `@midnightntwrk/wallet-sdk-capabilities` package. The service
  checks TTL and status of transactions against indexer in order to report failures. The service state is also meant to
  be serialized and restored in order to not loose track of pending transactions in case of wallet restarts
  - Integrate the pending transactions service into the `WalletFacade`. It registers transactions as soon as they are
    finalized (it can't happen earlier because unproven transactions contain copies of secret keys for proving
    purposes). Whenever a pending transaction is reported as failed - it is reverted. The pending transactions service
    state is also reported in the facade state for serialization purposes and to enable UI reporting.

### Patch Changes

- d3422bc: - Extract proving into a standalone `ProvingService` in the `@midnightntwrk/wallet-sdk-capabilities` package,
  decoupling it from the shielded and dust wallet builders. The new service supports server (HTTP prover), WASM, and
  simulator proving modes via a unified configuration.
  - Remove `withProving` / `withProvingDefaults` and the `provingService` dependency from the V1 builders in both the
    shielded and dust wallet packages. Proving is no longer a wallet-level concern.
  - Integrate the `ProvingService` into `WalletFacade`, which now owns transaction proving and finalization. On proving
    failure the facade reverts the transaction across all three wallet types (shielded, unshielded, dust).

  ### Breaking changes
  - **`@midnightntwrk/wallet-sdk-shielded`**: Removed `finalizeTransaction` from `ShieldedWalletAPI`. Removed `Proving`
    export from `@midnightntwrk/wallet-sdk-shielded/v1`. Removed `provingService` from the V1 builder and
    `RunningV1Variant.Context`. Removed `withProving` / `withProvingDefaults` from `V1Builder`. `DefaultV1Configuration`
    no longer includes `DefaultProvingConfiguration`.
  - **`@midnightntwrk/wallet-sdk-dust-wallet`**: Removed `proveTransaction` from `DustWalletAPI`. Removed
    `provingService` from the V1 builder and `RunningV1Variant.Context`. Removed `withProving` / `withProvingDefaults`
    from `V1Builder`.
  - **`@midnightntwrk/wallet-sdk-facade`**: Removed the `UnboundTransaction` type export (now re-exported from
    `@midnightntwrk/wallet-sdk-capabilities/proving`). `WalletFacade` now requires a `ProvingService` and
    `DefaultConfiguration` includes `DefaultProvingConfiguration`.

- Updated dependencies [3843720]
- Updated dependencies [6c359b8]
- Updated dependencies [7ef6ff9]
- Updated dependencies [f52d01d]
- Updated dependencies [aa7ede2]
- Updated dependencies [dd004db]
- Updated dependencies [0f29d01]
- Updated dependencies [55380e5]
- Updated dependencies [330867f]
- Updated dependencies [fe57cc3]
- Updated dependencies [cef03a5]
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0
  - @midnightntwrk/wallet-sdk-node-client@1.0.1
  - @midnightntwrk/wallet-sdk-prover-client@1.1.0
  - @midnightntwrk/wallet-sdk-utilities@1.0.1

## 3.1.0-rc.2

### Patch Changes

- d3422bc: - Extract proving into a standalone `ProvingService` in the `@midnightntwrk/wallet-sdk-capabilities` package,
  decoupling it from the shielded and dust wallet builders. The new service supports server (HTTP prover), WASM, and
  simulator proving modes via a unified configuration.
  - Remove `withProving` / `withProvingDefaults` and the `provingService` dependency from the V1 builders in both the
    shielded and dust wallet packages. Proving is no longer a wallet-level concern.
  - Integrate the `ProvingService` into `WalletFacade`, which now owns transaction proving and finalization. On proving
    failure the facade reverts the transaction across all three wallet types (shielded, unshielded, dust).

  ### Breaking changes
  - **`@midnightntwrk/wallet-sdk-shielded`**: Removed `finalizeTransaction` from `ShieldedWalletAPI`. Removed `Proving`
    export from `@midnightntwrk/wallet-sdk-shielded/v1`. Removed `provingService` from the V1 builder and
    `RunningV1Variant.Context`. Removed `withProving` / `withProvingDefaults` from `V1Builder`. `DefaultV1Configuration`
    no longer includes `DefaultProvingConfiguration`.
  - **`@midnightntwrk/wallet-sdk-dust-wallet`**: Removed `proveTransaction` from `DustWalletAPI`. Removed
    `provingService` from the V1 builder and `RunningV1Variant.Context`. Removed `withProving` / `withProvingDefaults`
    from `V1Builder`.
  - **`@midnightntwrk/wallet-sdk-facade`**: Removed the `UnboundTransaction` type export (now re-exported from
    `@midnightntwrk/wallet-sdk-capabilities/proving`). `WalletFacade` now requires a `ProvingService` and
    `DefaultConfiguration` includes `DefaultProvingConfiguration`.
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.2
  - @midnightntwrk/wallet-sdk-prover-client@1.1.0-rc.2

## 3.1.0-rc.1

### Patch Changes

- Updated dependencies [330867f]
  - @midnightntwrk/wallet-sdk-utilities@1.0.1-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.1

## 3.1.0-rc.0

### Minor Changes

- f52d01d: - expose functions for reverting pending coins (booked for a pending transaction) from a provided transaction
  - extract submission into `@midnightntwrk/wallet-sdk-capabilities` package as a standalone service and integrate it
    into the `WalletFacade`
  - make `WalletFacade` revert transaction upon submission failure
  - change initialization of `WalletFacade` to a static async method `WalletFacade.init` taking a configuration object.
    This will allow non-breaking future initialization changes when e.g. new services are being integrated into the
    facade.
- f52d01d: - Create a pending transactions service in the `@midnightntwrk/wallet-sdk-capabilities` package. The service
  checks TTL and status of transactions against indexer in order to report failures. The service state is also meant to
  be serialized and restored in order to not loose track of pending transactions in case of wallet restarts
  - Integrate the pending transactions service into the `WalletFacade`. It registers transactions as soon as they are
    finalized (it can't happen earlier because unproven transactions contain copies of secret keys for proving
    purposes). Whenever a pending transaction is reported as failed - it is reverted. The pending transactions service
    state is also reported in the facade state for serialization purposes and to enable UI reporting.

### Patch Changes

- Updated dependencies [f52d01d]
  - @midnightntwrk/wallet-sdk-indexer-client@1.1.0-rc.0

## 3.0.0

### Patch Changes

- 3f14055: chore: bump ledger to version 6.1.0-alpha.6
- f7aac06: Update blockchain dependencies to latest versions:
  - Upgrade `@midnight-ntwrk/ledger-v7` from `7.0.0-rc.1` to `7.0.0` (stable release)
  - Update `indexer-standalone` Docker image from `3.0.0-alpha.25` to `3.0.0-rc.1`
  - Update `midnight-node` Docker image from `0.20.0-rc.1` to `0.20.0-rc.6`

- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- fb55d52: chore: initialize baseline release after introducing Changesets
- fb55d52: chore: force re-release after workspace failure
- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- fb55d52: chore: bump ledger to version 6.1.0-beta.5
- Updated dependencies [3f14055]
- Updated dependencies [fb55d52]
- Updated dependencies [f7aac06]
- Updated dependencies [8b8d708]
- Updated dependencies [fb55d52]
- Updated dependencies [fb55d52]
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
- Updated dependencies [fb55d52]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0
  - @midnightntwrk/wallet-sdk-hd@3.0.0

## 3.0.0-beta.12

### Patch Changes

- f7aac06: Update blockchain dependencies to latest versions:
  - Upgrade `@midnight-ntwrk/ledger-v7` from `7.0.0-rc.1` to `7.0.0` (stable release)
  - Update `indexer-standalone` Docker image from `3.0.0-alpha.25` to `3.0.0-rc.1`
  - Update `midnight-node` Docker image from `0.20.0-rc.1` to `0.20.0-rc.6`

- Updated dependencies [f7aac06]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.12

## 3.0.0-beta.11

### Patch Changes

- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- Updated dependencies [8b8d708]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.11

## 3.0.0-beta.10

### Patch Changes

- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.10
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.8

## 3.0.0-beta.9

### Patch Changes

- 3f14055: chore: bump ledger to version 6.1.0-alpha.6
- Updated dependencies [3f14055]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.9

## 3.0.0-beta.8

### Patch Changes

- Updated dependencies [fb55d52]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.8
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.7

## 3.0.0-beta.7

### Patch Changes

- 1db4280: chore: bump ledger to version 6.1.0-beta.5
- Updated dependencies [1db4280]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.7

## 3.0.0-beta.6

### Patch Changes

- 2a0d132: chore: force re-release after workspace failure
- Updated dependencies [2a0d132]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.6
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.6

## 3.0.0-beta.5

### Patch Changes

- ae22baf: chore: initialize baseline release after introducing Changesets
- Updated dependencies [ae22baf]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.5
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.5
