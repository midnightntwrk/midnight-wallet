# @midnightntwrk/wallet-sdk-facade

## 6.0.0-rc.1

### Patch Changes

- Updated dependencies [7b20256]
- Updated dependencies [dccc9f9]
- Updated dependencies [b0fdc60]
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.2-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@5.0.0-rc.1
  - @midnightntwrk/wallet-sdk-dust-wallet@6.0.0-rc.1
  - @midnightntwrk/wallet-sdk-shielded@5.0.0-rc.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@5.0.0-rc.1

## 6.0.0-rc.0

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

- Updated dependencies [38c7ac3]
- Updated dependencies [9cb2369]
- Updated dependencies [9be9a24]
- Updated dependencies [413431a]
- Updated dependencies [0e5f095]
  - @midnightntwrk/wallet-sdk-address-format@4.0.2-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.2-rc.0
  - @midnightntwrk/wallet-sdk-dust-wallet@6.0.0-rc.0
  - @midnightntwrk/wallet-sdk-shielded@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-abstractions@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.2-rc.0

## 5.0.1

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
- Updated dependencies [408947a]
- Updated dependencies [8bb4e6b]
- Updated dependencies [aaad829]
- Updated dependencies [5932cd8]
- Updated dependencies [970bc1d]
- Updated dependencies [a81da4c]
- Updated dependencies [173e4d8]
  - @midnightntwrk/wallet-sdk-dust-wallet@5.1.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.1
  - @midnightntwrk/wallet-sdk-shielded@4.0.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.1
  - @midnightntwrk/wallet-sdk-utilities@1.3.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1

## 5.0.1-rc.0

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
- Updated dependencies [408947a]
- Updated dependencies [8bb4e6b]
- Updated dependencies [aaad829]
- Updated dependencies [5932cd8]
- Updated dependencies [6bf13d8]
- Updated dependencies [a81da4c]
- Updated dependencies [173e4d8]
  - @midnightntwrk/wallet-sdk-dust-wallet@5.1.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.1-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.1-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.1-rc.0

## 5.0.0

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

- 1e0ea94: Breaking changes since 4.x

  The facade runs `@midnightntwrk/ledger-v8` below the chain's `forks.v9` and `@midnightntwrk/ledger-v9` from it, and
  follows a live chain across that boundary: balances, coins and transaction history survive the crossing, and a wallet
  restored from a snapshot crosses too.

  - **Configuration.** `forks: { v9 }` is the protocol version from which ledger-v9 reads the chain. Left out, the
    facade presets `DefaultForkSchedule` (`ProtocolVersion.V9NativeForkSchedule`, whose `v9` is 2000000, the value a 2.x
    node reports) and hands the completed configuration to every `InitParams` factory; code outside a factory gets the
    same from `WalletFacade.resolveConfiguration(configuration)`. Proving names a backend per ledger version,
    `provers: { v8?, v9 }` (each `{ kind: 'server', url }` or `{ kind: 'wasm' }`), or one proof server under both with
    `provingServerUrl`; with neither, and no `provingService` factory, `init` throws. A custom
    `InitParams.provingService` must prove both ledger versions. No published proof-server image serves both, so a chain
    with ledger-v8 history wants a server per key; the in-process prover serves both.
  - **Starting.** `start(material, options?)` takes `WalletSeeds` or `FacadeKeysByEpoch`
    (`{ v8: { shielded, dust }, v9: { shielded, dust } }`) in place of `start(shieldedSecretKeys, dustSecretKey)`. The
    `secretKeys` argument is gone from `transferTransaction`, `initSwap` and the `balance*Transaction` methods, and
    `secretKey` from `estimateTransactionFee`. A stopped facade drops its key material, so transacting after `stop()`
    fails, with `MissingStartAuxError` (from `StartMaterial` in `@midnightntwrk/wallet-sdk/runtime/abstractions`) as the
    cause. `InitParams.shielded` and `InitParams.dust` return `ShieldedWalletAPI<ShieldedKeysByEpoch>` and
    `DustWalletAPI<DustKeysByEpoch>`. A shielded or unshielded wallet passed to `init` must implement
    `revertFailedSegments` (the unshielded one also `revertUtxos` and `releaseRestoredPending`), and a Dust wallet
    `stepSync` and `ensureFeeCoverage`. `InitParams.submissionService` submits `FinalizedTx` handles rather than ledger
    transactions.
  - **Transactions carry the version that built them.** Every method that took or returned a ledger transaction uses a
    `WalletTransaction` handle (`UnprovenTx`, `UnboundTx`, `FinalizedTx`, `AnyTx`), and the methods that build, sign,
    prove or submit refuse a handle for the other ledger version (`ProtocolVersionMismatchError`). As in 4.x, an error
    raised inside a wallet reaches the caller wrapped in Effect's `FiberFailure`; the facade's own checks, in
    `submitTransaction`, `finalizeTransaction` and `finalizeRecipe`, reject with the error itself. An application that
    builds its own transactions imports `@midnightntwrk/wallet-sdk/ledger/v8` or `/ledger/v9`, by the protocol version
    the wallets are acting at, and seals the result with `WalletTransaction.adopt(stage, tx, protocolVersion)`, or reads
    bytes with `adoptTransaction`. Recipes require `protocolVersion`. `finalizeTransaction` and `finalizeRecipe` keep
    the version a transaction was built at: if the chain moves to the other ledger version while it is proved, they fail
    with `ProtocolVersionMismatchError` and release what it booked.
  - **Asynchronous signers.** `signRecipe`, `signUnprovenTransaction`, `signUnboundTransaction`,
    `registerNightUtxosForDustGeneration` and `deregisterFromDustGeneration` take a `SignSegment`,
    `(data: Uint8Array) => Promise<Signature>`, so a signer whose secret never enters the process (MPC, HSM) plugs in; a
    keystore's `signDataAsync` is one. Verifying keys and signatures are tagged `{ tag, value }` objects.
  - **One lifecycle record per transaction.** `facade.pendingTransactionsService` is now
    `facade.transactionLifecycleService`, built by `InitParams.transactionLifecycleService(config, { clock })`.
    `FacadeState.pending` is replaced by `FacadeState.lifecycle`: one `LifecycleEntry` per transaction, carrying its
    `identifiers`, the protocol version it was authored for (`authoredFor`, an `Option`), and a `status` of `Balanced`,
    `Finalized`, `Submitted`, `Confirmed`, `PartialSuccess` (with `segments`), `Rejected` (with a `reason`: `Refused`
    with `segments`, or `TTLPassed`), `Orphaned`, `Expired` or `Reverted`. Its `transaction` is an `Option` that is
    `Some` once the transaction is finalized, and stays `none` for one that ended without being finalized or was read
    from an older store that did not hold it; `submittedAt` is `Some` once it is submitted. Ended entries stay listed
    until their TTL passes, so wait with `isAwaiting` rather than for an empty list. `FacadeState`'s constructor takes
    `(shielded, unshielded, dust, lifecycle, forkVersion?)` in place of `(shielded, unshielded, dust, pending)`. The
    service saves format `v2`: a store saved by 4.x is read and upgraded, and 4.x cannot read `v2`. A custom
    `TransactionTrait` provides `intentHashes`, `inputs` and `ttl`, and no longer `hasTTLExpired` or
    `isOneIncludedInOther`.
  - **Rejections.** A first-time Dust registration whose generated Dust cannot yet pay its own fee rejects with
    `InsufficientDustForFeeError` rather than a plain `Error`. A builder (`transferTransaction`, `initSwap`, the
    `balance*Transaction` methods), `finalizeTransaction` or `finalizeRecipe` that fails part-way releases what it
    booked and rethrows the original error. If a release fails as well, it rejects with an `AggregateError` whose
    `errors[0]` is the original error, so an `instanceof` check on the rejection must look there too.
  - **Sync.** `FacadeState.isSynced` and `waitForSyncedState()` also wait for the unshielded wallet's indexer-liveness
    verdict, on by default: against an indexer known to be stale they keep waiting (see the unshielded wallet's notes).
  - **Transaction history.** `submitTransaction` records a pending entry, the wallets' sync records it finalized, and a
    revert, a refusal, a passed TTL or a protocol upgrade records it rejected: an orphaned one with reason
    `orphaned-by-protocol-upgrade`, a reverted one with the reason given to `revert` or `revertTransaction`, if any.
    Entries carry a `lifecycle`, and a recorded inclusion wins over a later rejection. `mergeWalletEntries` keeps a
    finalized entry over a rejected one, keeps the first writer's facts, unions `identifiers` and keeps the fields it
    does not declare.
  - **Dependencies.** Depends on `@midnightntwrk/ledger-v9` `^1.0.0` beside `@midnightntwrk/ledger-v8`, so a browser
    bundle loads both ledgers' WASM modules.

  Migrating from 4.x:

  1. Name the proving backends (`provers`, or keep `provingServerUrl`) and, on a chain whose nodes do not report the 2.x
     fork version, `forks`.
  2. Start from seeds. Derive the three wallet seeds once and start every wallet, and the facade, from them:

     ```ts
     const seeds = WalletSeeds.fromMasterSeed(masterSeed);
     const keystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, configuration.networkId);
     const facade = await WalletFacade.init({
       configuration,
       shielded: (config) => ShieldedWallet(config).startWithSeed(seeds.shielded),
       unshielded: (config) => UnshieldedWallet(config).startWithPublicKey(PublicKey.fromKeyStore(keystore)),
       dust: (config) => DustWallet(config).startWithSeed(seeds.dust),
     });
     await facade.start(seeds); // 4.x: facade.start(shieldedSecretKeys, dustSecretKey)
     ```

  3. Drop the secret keys from transacting calls, and sign asynchronously:

     ```ts
     // 4.x
     const recipe = await facade.transferTransaction(outputs, { shieldedSecretKeys, dustSecretKey }, { ttl });
     const signed = await facade.signRecipe(recipe, (data) => keystore.signData(data));
     // 5.x
     const recipe = await facade.transferTransaction(outputs, { ttl });
     const signed = await facade.signRecipe(recipe, keystore.signDataAsync);
     ```

  4. Read `state.lifecycle` instead of `state.pending`, and wait with `isAwaiting`:

     ```ts
     // 4.x
     await firstValueFrom(facade.state().pipe(filter((state) => state.pending.all.length === 0)));
     // 5.x
     await firstValueFrom(facade.state().pipe(filter((state) => !state.lifecycle.some(isAwaiting))));
     ```

  5. Save the lifecycle store with the service, and hand it back on the next start (`TransactionLifecycleServiceImpl`
     comes from `@midnightntwrk/wallet-sdk/capabilities/transactionLifecycle`):

     ```ts
     const stored = await facade.transactionLifecycleService.serializeState();

     await WalletFacade.init({
       // ...
       transactionLifecycleService: (config, { clock }) =>
         TransactionLifecycleServiceImpl.restore(stored, lifecycleTransactionTraits(config.forks.v9), config, clock),
     });
     ```

### Minor Changes

- 1e0ea94: Additions since 4.x

  - `validateTransaction(tx, { flags, blockData? })` checks that a transaction is well formed before it is submitted,
    against real ledger parameters, at the protocol version its handle carries. Recipes from the balancing methods carry
    the `blockData` they were priced with through `signRecipe`, so `balance → validate → submit` fetches no block twice.
    A ledger-v8 transaction validated without `blockData` once the chain is past `forks.v9` is refused with
    `LedgerParametersMismatchError`. Failures are tagged errors: `WellFormedError`, `ValidationFetchError`. `InitParams`
    gains `validationService` and `fetchBlockData`.
  - `adoptTransaction(bytes, stage)` reads a transaction from bytes that name no protocol version, such as those the
    DApp Connector API passes, at the version the facade is acting at, and returns the sealed handle. Bytes written by
    the other ledger version are refused with a `WireFormatError` that names the version.
  - `FacadeState.protocolVersion`, `activeProtocolVersion` and `protocol` report where the wallets are: `Settled`
    (`{ version }`) or `Crossing` (`{ from, to, behind }`).
  - `start(material, { manualSync: true })` leaves the Dust wallet to be synchronized by hand, one pass per
    `doSync(material)`; this needs a Dust wallet built with the projections sync. Below `forks.v9`, where that sync
    cannot run, `start` refuses the option before starting anything, and `doSync` rejects, with
    `ManualSyncUnsupportedError` (`isManualSyncUnsupportedError`).
  - Lifecycle records cover every transaction the facade balances, finalizes, submits or reverts, Dust (de)registrations
    included. A balanced transaction is saved with its proofs erased, so the store holds no secret key. A transaction
    still pending when the chain crosses the v9 fork can never be included: it is orphaned, its coins are released, and
    history records the rejection with reason `orphaned-by-protocol-upgrade`. `revert` and `revertTransaction` take an
    optional reason.
  - New exports include `DefaultForkSchedule`, `ResolvedConfiguration`, `FacadeKeysByEpoch`, `FacadeStartMaterial`,
    `FacadeStartOptions`, `SignSegment`, `LifecycleEntry`, `LifecycleStatus`, `lifecycleEntriesOf`, `isAwaiting` and
    `lifecycleTransactionTraits`.

### Patch Changes

- d898335: fix(dust-wallet): date a Dust spend only at a block whose roots the wallet holds

  Paying a fee with Dust no longer dates the spend at a block whose Dust events the wallet has not applied, which the
  node rejected with `Custom error: 170`. Without a `currentTime`, `balanceTransactions` dates the spend at the newest
  block when the wallet's Dust tree roots match that block's. A wallet on the event-less sync otherwise dates it at the
  block its last pass verified, when that block is no more than ten minutes behind the newest and its Dust grace period
  lasts until the transaction's TTL. When neither holds, balancing reads the newest block again every second, reserving
  nothing, and after two minutes fails with `SyncWalletError`, whose cause names the wallet's roots, the block's, and
  why the wallet's own block was refused. A `currentTime` the caller passes is used at once. When the newest block
  reports no roots at all, as the simulator's do, the spend is dated at it at once and a warning is logged. The V1
  variant's `BlockData` gains the optional `dustCommitmentMerkleTreeRoot` and `dustGenerationMerkleTreeRoot` the indexer
  reports. The facade's balancing and transfer methods document the possible wait.

- 1e0ea94: Fixes and other changes since 4.x

  - `initSwap` builds both legs of a mixed shielded/unshielded swap. It built only the leg matching the input kind, so
    the counter-leg's requested output was silently dropped (#554).
  - A builder that fails part-way, for example on too little Dust for the fee, releases the coins it booked in the
    wallets before it; the caller had no transaction to revert them with. Balancing in place releases only the coins the
    wallet added.
  - A partially successful transaction releases only the coins of its failed segments, and no Dust, since every Dust
    spend is in the guaranteed segment. A transaction that failed outright is still released in full.
  - When finalizing a recipe fails, everything the recipe booked is given back.
  - The Dust of a transaction balanced but never submitted is released when its TTL passes, not after the Dust wallet's
    grace period.
  - Unshielded bookings restored from a snapshot are released at the chain tip unless a live transaction still accounts
    for them, and shielded bookings last no longer than the TTL the caller gave.
  - A transaction counts as expired at its earliest intent TTL; only one that spends Dust, carries shielded offers or
    has no intents is held to the Dust grace period after its creation, if that comes first. 4.x held almost every
    transaction to the grace period.
  - `effect`, `@midnightntwrk/wallet-sdk-utilities` and `@midnightntwrk/wallet-sdk-hd` are declared as dependencies, so
    the facade installs on its own under strict package managers.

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
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0
  - @midnightntwrk/wallet-sdk-utilities@1.3.0
  - @midnightntwrk/wallet-sdk-hd@4.0.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0

## 5.0.0-rc.3

### Patch Changes

- d898335: fix(dust-wallet): date a Dust spend only at a block whose roots the wallet holds

  Paying a fee with Dust no longer dates the spend at a block whose Dust events the wallet has not applied, which the
  node rejected with `Custom error: 170`. Without a `currentTime`, `balanceTransactions` dates the spend at the newest
  block when the wallet's Dust tree roots match that block's. A wallet on the event-less sync otherwise dates it at the
  block its last pass verified, when that block is no more than ten minutes behind the newest and its Dust grace period
  lasts until the transaction's TTL. When neither holds, balancing reads the newest block again every second, reserving
  nothing, and after two minutes fails with `SyncWalletError`, whose cause names the wallet's roots, the block's, and
  why the wallet's own block was refused. A `currentTime` the caller passes is used at once. When the newest block
  reports no roots at all, as the simulator's do, the spend is dated at it at once and a warning is logged. The V1
  variant's `BlockData` gains the optional `dustCommitmentMerkleTreeRoot` and `dustGenerationMerkleTreeRoot` the indexer
  reports. The facade's balancing and transfer methods document the possible wait.

- Updated dependencies [2e933df]
- Updated dependencies [d898335]
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-rc.2
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-rc.3
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.3
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.3

## 5.0.0-rc.2

### Major Changes

- 1e0ea94: Breaking changes since 4.x

  The facade runs `@midnight-ntwrk/ledger-v8` below the chain's `forks.v9` and `@midnightntwrk/ledger-v9` from it, and
  follows a live chain across that boundary: balances, coins and transaction history survive the crossing, and a wallet
  restored from a snapshot crosses too.

  - **Configuration.** `forks: { v9 }` is the protocol version from which ledger-v9 reads the chain. Left out, the
    facade presets `DefaultForkSchedule` (`ProtocolVersion.V9NativeForkSchedule`, whose `v9` is 2000000, the value a 2.x
    node reports) and hands the completed configuration to every `InitParams` factory; code outside a factory gets the
    same from `WalletFacade.resolveConfiguration(configuration)`. Proving names a backend per ledger version,
    `provers: { v8?, v9 }` (each `{ kind: 'server', url }` or `{ kind: 'wasm' }`), or one proof server under both with
    `provingServerUrl`; with neither, and no `provingService` factory, `init` throws. A custom
    `InitParams.provingService` must prove both ledger versions. No published proof-server image serves both, so a chain
    with ledger-v8 history wants a server per key; the in-process prover serves both.
  - **Starting.** `start(material, options?)` takes `WalletSeeds` or `FacadeKeysByEpoch`
    (`{ v8: { shielded, dust }, v9: { shielded, dust } }`) in place of `start(shieldedSecretKeys, dustSecretKey)`. The
    `secretKeys` argument is gone from `transferTransaction`, `initSwap` and the `balance*Transaction` methods, and
    `secretKey` from `estimateTransactionFee`. A stopped facade drops its key material, so transacting after `stop()`
    fails, with `MissingStartAuxError` (from `StartMaterial` in `@midnightntwrk/wallet-sdk/runtime/abstractions`) as the
    cause. `InitParams.shielded` and `InitParams.dust` return `ShieldedWalletAPI<ShieldedKeysByEpoch>` and
    `DustWalletAPI<DustKeysByEpoch>`. A shielded or unshielded wallet passed to `init` must implement
    `revertFailedSegments` (the unshielded one also `revertUtxos` and `releaseRestoredPending`), and a Dust wallet
    `stepSync` and `ensureFeeCoverage`. `InitParams.submissionService` submits `FinalizedTx` handles rather than ledger
    transactions.
  - **Transactions carry the version that built them.** Every method that took or returned a ledger transaction uses a
    `WalletTransaction` handle (`UnprovenTx`, `UnboundTx`, `FinalizedTx`, `AnyTx`), and the methods that build, sign,
    prove or submit refuse a handle for the other ledger version (`ProtocolVersionMismatchError`). As in 4.x, an error
    raised inside a wallet reaches the caller wrapped in Effect's `FiberFailure`; the facade's own checks, in
    `submitTransaction`, `finalizeTransaction` and `finalizeRecipe`, reject with the error itself. An application that
    builds its own transactions imports `@midnightntwrk/wallet-sdk/ledger/v8` or `/ledger/v9`, by the protocol version
    the wallets are acting at, and seals the result with `WalletTransaction.adopt(stage, tx, protocolVersion)`, or reads
    bytes with `adoptTransaction`. Recipes require `protocolVersion`. `finalizeTransaction` and `finalizeRecipe` keep
    the version a transaction was built at: if the chain moves to the other ledger version while it is proved, they fail
    with `ProtocolVersionMismatchError` and release what it booked.
  - **Asynchronous signers.** `signRecipe`, `signUnprovenTransaction`, `signUnboundTransaction`,
    `registerNightUtxosForDustGeneration` and `deregisterFromDustGeneration` take a `SignSegment`,
    `(data: Uint8Array) => Promise<Signature>`, so a signer whose secret never enters the process (MPC, HSM) plugs in; a
    keystore's `signDataAsync` is one. Verifying keys and signatures are tagged `{ tag, value }` objects.
  - **One lifecycle record per transaction.** `facade.pendingTransactionsService` is now
    `facade.transactionLifecycleService`, built by `InitParams.transactionLifecycleService(config, { clock })`.
    `FacadeState.pending` is replaced by `FacadeState.lifecycle`: one `LifecycleEntry` per transaction, carrying its
    `identifiers`, the protocol version it was authored for (`authoredFor`, an `Option`), and a `status` of `Balanced`,
    `Finalized`, `Submitted`, `Confirmed`, `PartialSuccess` (with `segments`), `Rejected` (with a `reason`: `Refused`
    with `segments`, or `TTLPassed`), `Orphaned`, `Expired` or `Reverted`. Its `transaction` is an `Option` that is
    `Some` once the transaction is finalized, and stays `none` for one that ended without being finalized or was read
    from an older store that did not hold it; `submittedAt` is `Some` once it is submitted. Ended entries stay listed
    until their TTL passes, so wait with `isAwaiting` rather than for an empty list. `FacadeState`'s constructor takes
    `(shielded, unshielded, dust, lifecycle, forkVersion?)` in place of `(shielded, unshielded, dust, pending)`. The
    service saves format `v2`: a store saved by 4.x is read and upgraded, and 4.x cannot read `v2`. A custom
    `TransactionTrait` provides `intentHashes`, `inputs` and `ttl`, and no longer `hasTTLExpired` or
    `isOneIncludedInOther`.
  - **Rejections.** A first-time Dust registration whose generated Dust cannot yet pay its own fee rejects with
    `InsufficientDustForFeeError` rather than a plain `Error`. A builder (`transferTransaction`, `initSwap`, the
    `balance*Transaction` methods), `finalizeTransaction` or `finalizeRecipe` that fails part-way releases what it
    booked and rethrows the original error. If a release fails as well, it rejects with an `AggregateError` whose
    `errors[0]` is the original error, so an `instanceof` check on the rejection must look there too.
  - **Sync.** `FacadeState.isSynced` and `waitForSyncedState()` also wait for the unshielded wallet's indexer-liveness
    verdict, on by default: against an indexer known to be stale they keep waiting (see the unshielded wallet's notes).
  - **Transaction history.** `submitTransaction` records a pending entry, the wallets' sync records it finalized, and a
    revert, a refusal, a passed TTL or a protocol upgrade records it rejected: an orphaned one with reason
    `orphaned-by-protocol-upgrade`, a reverted one with the reason given to `revert` or `revertTransaction`, if any.
    Entries carry a `lifecycle`, and a recorded inclusion wins over a later rejection. `mergeWalletEntries` keeps a
    finalized entry over a rejected one, keeps the first writer's facts, unions `identifiers` and keeps the fields it
    does not declare.
  - **Dependencies.** Depends on `@midnightntwrk/ledger-v9` `1.0.0-rc.7` beside `@midnight-ntwrk/ledger-v8`, so a
    browser bundle loads both ledgers' WASM modules.

  Migrating from 4.x:

  1. Name the proving backends (`provers`, or keep `provingServerUrl`) and, on a chain whose nodes do not report the 2.x
     fork version, `forks`.
  2. Start from seeds. Derive the three wallet seeds once and start every wallet, and the facade, from them:

     ```ts
     const seeds = WalletSeeds.fromMasterSeed(masterSeed);
     const keystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, configuration.networkId);
     const facade = await WalletFacade.init({
       configuration,
       shielded: (config) => ShieldedWallet(config).startWithSeed(seeds.shielded),
       unshielded: (config) => UnshieldedWallet(config).startWithPublicKey(PublicKey.fromKeyStore(keystore)),
       dust: (config) => DustWallet(config).startWithSeed(seeds.dust),
     });
     await facade.start(seeds); // 4.x: facade.start(shieldedSecretKeys, dustSecretKey)
     ```

  3. Drop the secret keys from transacting calls, and sign asynchronously:

     ```ts
     // 4.x
     const recipe = await facade.transferTransaction(outputs, { shieldedSecretKeys, dustSecretKey }, { ttl });
     const signed = await facade.signRecipe(recipe, (data) => keystore.signData(data));
     // 5.x
     const recipe = await facade.transferTransaction(outputs, { ttl });
     const signed = await facade.signRecipe(recipe, keystore.signDataAsync);
     ```

  4. Read `state.lifecycle` instead of `state.pending`, and wait with `isAwaiting`:

     ```ts
     // 4.x
     await firstValueFrom(facade.state().pipe(filter((state) => state.pending.all.length === 0)));
     // 5.x
     await firstValueFrom(facade.state().pipe(filter((state) => !state.lifecycle.some(isAwaiting))));
     ```

  5. Save the lifecycle store with the service, and hand it back on the next start (`TransactionLifecycleServiceImpl`
     comes from `@midnightntwrk/wallet-sdk/capabilities/transactionLifecycle`):

     ```ts
     const stored = await facade.transactionLifecycleService.serializeState();

     await WalletFacade.init({
       // ...
       transactionLifecycleService: (config, { clock }) =>
         TransactionLifecycleServiceImpl.restore(stored, lifecycleTransactionTraits(config.forks.v9), config, clock),
     });
     ```

### Minor Changes

- 1e0ea94: Additions since 4.x

  - `validateTransaction(tx, { flags, blockData? })` checks that a transaction is well formed before it is submitted,
    against real ledger parameters, at the protocol version its handle carries. Recipes from the balancing methods carry
    the `blockData` they were priced with through `signRecipe`, so `balance → validate → submit` fetches no block twice.
    A ledger-v8 transaction validated without `blockData` once the chain is past `forks.v9` is refused with
    `LedgerParametersMismatchError`. Failures are tagged errors: `WellFormedError`, `ValidationFetchError`. `InitParams`
    gains `validationService` and `fetchBlockData`.
  - `adoptTransaction(bytes, stage)` reads a transaction from bytes that name no protocol version, such as those the
    DApp Connector API passes, at the version the facade is acting at, and returns the sealed handle. Bytes written by
    the other ledger version are refused with a `WireFormatError` that names the version.
  - `FacadeState.protocolVersion`, `activeProtocolVersion` and `protocol` report where the wallets are: `Settled`
    (`{ version }`) or `Crossing` (`{ from, to, behind }`).
  - `start(material, { manualSync: true })` leaves the Dust wallet to be synchronized by hand, one pass per
    `doSync(material)`; this needs a Dust wallet built with the projections sync. Below `forks.v9`, where that sync
    cannot run, `start` refuses the option before starting anything, and `doSync` rejects, with
    `ManualSyncUnsupportedError` (`isManualSyncUnsupportedError`).
  - Lifecycle records cover every transaction the facade balances, finalizes, submits or reverts, Dust (de)registrations
    included. A balanced transaction is saved with its proofs erased, so the store holds no secret key. A transaction
    still pending when the chain crosses the v9 fork can never be included: it is orphaned, its coins are released, and
    history records the rejection with reason `orphaned-by-protocol-upgrade`. `revert` and `revertTransaction` take an
    optional reason.
  - New exports include `DefaultForkSchedule`, `ResolvedConfiguration`, `FacadeKeysByEpoch`, `FacadeStartMaterial`,
    `FacadeStartOptions`, `SignSegment`, `LifecycleEntry`, `LifecycleStatus`, `lifecycleEntriesOf`, `isAwaiting` and
    `lifecycleTransactionTraits`.

### Patch Changes

- 1e0ea94: Fixes and other changes since 4.x

  - `initSwap` builds both legs of a mixed shielded/unshielded swap. It built only the leg matching the input kind, so
    the counter-leg's requested output was silently dropped (#554).
  - A builder that fails part-way, for example on too little Dust for the fee, releases the coins it booked in the
    wallets before it; the caller had no transaction to revert them with. Balancing in place releases only the coins the
    wallet added.
  - A partially successful transaction releases only the coins of its failed segments, and no Dust, since every Dust
    spend is in the guaranteed segment. A transaction that failed outright is still released in full.
  - When finalizing a recipe fails, everything the recipe booked is given back.
  - The Dust of a transaction balanced but never submitted is released when its TTL passes, not after the Dust wallet's
    grace period.
  - Unshielded bookings restored from a snapshot are released at the chain tip unless a live transaction still accounts
    for them, and shielded bookings last no longer than the TTL the caller gave.
  - A transaction counts as expired at its earliest intent TTL; only one that spends Dust, carries shielded offers or
    has no intents is held to the Dust grace period after its creation, if that comes first. 4.x held almost every
    transaction to the grace period.
  - `effect`, `@midnightntwrk/wallet-sdk-utilities` and `@midnightntwrk/wallet-sdk-hd` are declared as dependencies, so
    the facade installs on its own under strict package managers.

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
  - @midnightntwrk/wallet-sdk-hd@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.2
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.2
  - @midnightntwrk/wallet-sdk-utilities@1.3.0-rc.1

## 5.0.0-rc.1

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

- f1d84a7: feat: reject an underfunded dust registration with a typed `InsufficientDustForFeeError`

  `WalletFacade.registerNightUtxosForDustGeneration` used to reject a first-time registration whose generated dust could
  not yet pay its own fee with a plain `Error`, the amounts only in its message. It now rejects with
  `InsufficientDustForFeeError` (`_tag` `'Wallet.InsufficientDustForFee'`), part of the dust wallet's `WalletError`
  union in both variants. It carries `claimableFeePayment` (the fee payment the transaction was built with), `fee` and
  `shortfall` in Specks, and an `estimate` of when generation will cover the fee: `Reachable` with the seconds and the
  moment, or `Unreachable` with the reason (`NoGeneration`, `ExceedsCap`). The message keeps its old opening and always
  names `waitForGeneratedDust`: with a timeout long enough to see the estimate out when the fee is reachable, or saying
  it will not help when it is not. The booked Night UTxOs are still released before the rejection.

  Recognise it with `isInsufficientDustForFeeError(error)`, exported from the dust wallet package root: each variant
  declares its own class, so `instanceof` against one alone misses the other.

  The dust wallet gains `ensureFeeCoverage(currentTime, nightUtxos, feePayment, fee)`, which judges the attached fee
  payment and rejects with the error itself rather than a fiber wrapper, and `feeCoverageEstimate` on its
  coins-and-balances capability.

### Patch Changes

- 7ee351c: fix(facade): record the reservation for a transaction balanced in place

  `balanceUnprovenTransaction` and `balanceUnboundTransaction` now record the coins they book. The coins are read off
  the transaction before and after balancing rather than off the wallet's published state, which can lag the balancing
  call and left the booking unrecorded.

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
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-rc.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-rc.1
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.1
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.1

## 5.0.0-rc.0

### Patch Changes

- db9102e: chore: cut the first 2.x release candidate — republish the v2 line under the `rc` dist-tag
- Updated dependencies [db9102e]
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-rc.0
  - @midnightntwrk/wallet-sdk-indexer-client@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-rc.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-rc.0

## 5.0.0-beta.4

### Minor Changes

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

### Patch Changes

- 3ccc26e: fix(facade): build both legs of a mixed shielded/unshielded swap in `initSwap` (#554)

  `WalletFacade.initSwap` only built the leg matching the _input_ kind, so a mixed swap (e.g. shielded input →
  unshielded output) silently dropped the counter-leg's requested output and returned a one-legged transaction that
  still signed, proved, balanced and submitted. Each leg is now built whenever its part is present — a leg may be all
  give (inputs) or all want (outputs) — so mixed swaps carry both the give and want sides.

- ac825c0: chore: upgrade `@midnightntwrk/ledger-v9` to 1.0.0-rc.5 (proof server stays at 9.0.0-rc.7, the build
  ledger-v9 rc.5 declares)
- Updated dependencies [83eb454]
- Updated dependencies [94c69ec]
- Updated dependencies [7025e69]
- Updated dependencies [0bf816a]
- Updated dependencies [a621abc]
- Updated dependencies [a12155a]
- Updated dependencies [59e9260]
- Updated dependencies [ac825c0]
- Updated dependencies [12ca8b1]
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.4
  - @midnightntwrk/wallet-sdk-abstractions@3.0.0-beta.2
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.4
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.4

## 5.0.0-beta.3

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
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.3

## 5.0.0-beta.2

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
- Updated dependencies [1f7aaca]
- Updated dependencies [3c06af2]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.2
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.2

## 5.0.0-beta.1

### Major Changes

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
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.1
  - @midnightntwrk/wallet-sdk-indexer-client@1.3.0-beta.1
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.1
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.1

## 5.0.0-beta.0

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

- 44bbcae: Declare `effect` as a direct dependency. The facade imports from `effect` in its source (`src/index.ts`,
  `src/transaction.ts`) but previously relied on the dependency being hoisted from another workspace package, which
  could fail for consumers that install the facade in isolation.
- Updated dependencies [2e616b1]
- Updated dependencies [3ee8186]
- Updated dependencies [44bbcae]
- Updated dependencies [ef16433]
- Updated dependencies [ce4cd19]
- Updated dependencies [89d54b6]
- Updated dependencies [ef16433]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@4.0.0-beta.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.4-beta.0
  - @midnightntwrk/wallet-sdk-dust-wallet@5.0.0-beta.0
  - @midnightntwrk/wallet-sdk-address-format@4.0.0-beta.0
  - @midnightntwrk/wallet-sdk-capabilities@4.0.0-beta.0
  - @midnightntwrk/wallet-sdk-shielded@4.0.0-beta.0

## 4.1.0

### Minor Changes

- dff5706: Fix a race in `WalletFacade.registerNightUtxosForDustGeneration` where the registration's `allow_fee_payment`
  could be below its own fee, causing the chain to reject submission with `BalanceCheckOverspend`. The wallet now
  estimates the fee at build time, reverts the booking, and throws before submission. Adds
  `WalletFacade.waitForGeneratedDust(utxos, requiredAmount, opts?)` so callers can defer registration until enough dust
  has accrued — pair with `estimateRegistration` to pick the threshold.

### Patch Changes

- Updated dependencies [dff5706]
- Updated dependencies [54a9c4d]
- Updated dependencies [417d042]
  - @midnightntwrk/wallet-sdk-dust-wallet@4.2.0
  - @midnightntwrk/wallet-sdk-shielded@3.0.2
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.3

## 4.0.1

### Patch Changes

- 6e187fe: Fix a race where Dust registration / deregistration would double-use Night UTxOs that another in-flight
  transaction was already trying to spend. The build flow now books the chosen Night UTxOs (available → pending) at
  build time, so a conflicting concurrent build fails immediately with `SpendUtxoError` instead of only at submission.
  Adds new methods on `UnshieldedWallet` (`rotateUtxos`) and `DustWallet` (`splitNightUtxosForDustRegistration`,
  `attachDustRegistration`) to support the split build.
- 8004393: Fix `@midnightntwrk/wallet-sdk-abstractions` being declared as a devDependency despite being imported at
  runtime from `src/index.ts`. Consumers of the facade now correctly receive `wallet-sdk-abstractions` on install,
  resolving Vite/esbuild dep-optimization failures with `No matching export ... for import "TransactionHistoryStorage"`.
- 7452e96: Bump `@midnight-ntwrk/ledger-v8` from `^8.0.3` to `^8.1.0`. Internal balancing flows in `dust-wallet`,
  `unshielded-wallet`, and `shielded-wallet` are refactored to use the new ledger 8.1.0 builder API
  (`Transaction.addIntent`, `Transaction.addZswapOffer`) instead of post-construction field mutation on
  `Transaction.fromParts(...)`. No public API changes; consumers must resolve `@midnight-ntwrk/ledger-v8` to `>=8.1.0`.
- 25f58b4: Widen ranges for internal `@midnightntwrk/wallet-sdk-*` dependencies from exact versions to caret ranges so
  consumers can dedupe shared sibling packages into a single installed copy.
- Updated dependencies [0fd0062]
- Updated dependencies [6e187fe]
- Updated dependencies [7452e96]
- Updated dependencies [25f58b4]
  - @midnightntwrk/wallet-sdk-dust-wallet@4.1.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@3.1.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.2
  - @midnightntwrk/wallet-sdk-capabilities@3.3.1
  - @midnightntwrk/wallet-sdk-shielded@3.0.1
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.2

## 4.0.0

### Major Changes

- 3763803: Add txHistory functionality to the dust wallet
- 7f82432: Introduce a shared transaction history storage layer with support for wallet-specific augmentation.
  Reimplement shielded wallet transaction history and refactor unshielded wallet transaction history to use the new
  shared storage.

### Minor Changes

- e57a94b: Unify Simulator into capabilities package with proper fee payment and block production model

### Patch Changes

- c1ae369: Fix transaction history race condition by consolidating merge logic in the facade and delegating it to
  storage at construction time.
- 8383f7b: Remove the double exporting of TransactionHistory.js
- 0db3290: chore: bump ledger version to 8.0.3
- aaa0bf1: In certain cases valid transactions won't contain any intents, which would cause the
  `WalletFacade.prototype.signRecipe` fail. Now it won't fail and return same recipe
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
  - @midnightntwrk/wallet-sdk-dust-wallet@4.0.0
  - @midnightntwrk/wallet-sdk-shielded@3.0.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@3.0.0
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.1
  - @midnightntwrk/wallet-sdk-address-format@3.1.1

## 3.0.0

### Major Changes

- 07ea767: fix: dynamic fee calculation including balancing transaction costs
  - Split `calculateFee` into two methods:
    - `calculateFee` — estimates the fee for a given transaction only (no balancing transaction costs)
    - `estimateFee` — calculates the total fee including the balancing transaction, requiring a secret key, wallet
      state, and TTL
  - Updated `WalletFacade` to expose `calculateTransactionFee` and an updated `estimateTransactionFee` that accepts a
    secret key and optional TTL/currentTime
  - Removed fee overhead constant; fees are now dynamically calculated based on actual coin selection
  - Updated `CoinSelection` type to return a single coin (smallest available) instead of multiple coins summed to a
    target amount
  - Added `InsufficientFundsError` to `WalletError` for cases where balancing cannot cover the fee

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- 9d71d25: feat: expose Terms and Conditions via `WalletFacade.fetchTermsAndConditions`

  Adds a new `FetchTermsAndConditions` GraphQL query to `@midnightntwrk/wallet-sdk-indexer-client` that retrieves the
  current Terms and Conditions (URL and SHA-256 hash) from the network indexer.

  Exposes a new static method `WalletFacade.fetchTermsAndConditions(configuration)` in
  `@midnightntwrk/wallet-sdk-facade` that wallet builders can call before or independently of wallet initialization to
  obtain the T&C URL for display and the hash for content verification. The method accepts any configuration that
  includes `indexerClientConnection.indexerHttpUrl`, so the shared wallet configuration can be passed directly without
  adaptation.

- Updated dependencies [9d71d25]
- Updated dependencies [372d964]
- Updated dependencies [aa7b1f4]
- Updated dependencies [1ad34a9]
- Updated dependencies [07ea767]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.0
  - @midnightntwrk/wallet-sdk-dust-wallet@3.0.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@2.1.0
  - @midnightntwrk/wallet-sdk-shielded@2.1.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.0
  - @midnightntwrk/wallet-sdk-capabilities@3.2.0

## 3.0.0-rc.0

### Major Changes

- 07ea767: fix: dynamic fee calculation including balancing transaction costs
  - Split `calculateFee` into two methods:
    - `calculateFee` — estimates the fee for a given transaction only (no balancing transaction costs)
    - `estimateFee` — calculates the total fee including the balancing transaction, requiring a secret key, wallet
      state, and TTL
  - Updated `WalletFacade` to expose `calculateTransactionFee` and an updated `estimateTransactionFee` that accepts a
    secret key and optional TTL/currentTime
  - Removed fee overhead constant; fees are now dynamically calculated based on actual coin selection
  - Updated `CoinSelection` type to return a single coin (smallest available) instead of multiple coins summed to a
    target amount
  - Added `InsufficientFundsError` to `WalletError` for cases where balancing cannot cover the fee

### Minor Changes

- aa7b1f4: chore: update ledger to v8

### Patch Changes

- 9d71d25: feat: expose Terms and Conditions via `WalletFacade.fetchTermsAndConditions`

  Adds a new `FetchTermsAndConditions` GraphQL query to `@midnightntwrk/wallet-sdk-indexer-client` that retrieves the
  current Terms and Conditions (URL and SHA-256 hash) from the network indexer.

  Exposes a new static method `WalletFacade.fetchTermsAndConditions(configuration)` in
  `@midnightntwrk/wallet-sdk-facade` that wallet builders can call before or independently of wallet initialization to
  obtain the T&C URL for display and the hash for content verification. The method accepts any configuration that
  includes `indexerClientConnection.indexerHttpUrl`, so the shared wallet configuration can be passed directly without
  adaptation.

- Updated dependencies [9d71d25]
- Updated dependencies [372d964]
- Updated dependencies [aa7b1f4]
- Updated dependencies [07ea767]
  - @midnightntwrk/wallet-sdk-indexer-client@1.2.0-rc.0
  - @midnightntwrk/wallet-sdk-dust-wallet@3.0.0-rc.0
  - @midnightntwrk/wallet-sdk-unshielded-wallet@2.1.0-rc.0
  - @midnightntwrk/wallet-sdk-shielded@2.1.0-rc.0
  - @midnightntwrk/wallet-sdk-address-format@3.1.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@3.2.0-rc.0

## 2.0.0

### Major Changes

- f52d01d: - expose functions for reverting pending coins (booked for a pending transaction) from a provided transaction
  - extract submission into `@midnightntwrk/wallet-sdk-capabilities` package as a standalone service and integrate it
    into the `WalletFacade`
  - make `WalletFacade` revert transaction upon submission failure
  - change initialization of `WalletFacade` to a static async method `WalletFacade.init` taking a configuration object.
    This will allow non-breaking future initialization changes when e.g. new services are being integrated into the
    facade.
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

### Minor Changes

- f52d01d: - Create a pending transactions service in the `@midnightntwrk/wallet-sdk-capabilities` package. The service
  checks TTL and status of transactions against indexer in order to report failures. The service state is also meant to
  be serialized and restored in order to not loose track of pending transactions in case of wallet restarts
  - Integrate the pending transactions service into the `WalletFacade`. It registers transactions as soon as they are
    finalized (it can't happen earlier because unproven transactions contain copies of secret keys for proving
    purposes). Whenever a pending transaction is reported as failed - it is reverted. The pending transactions service
    state is also reported in the facade state for serialization purposes and to enable UI reporting.

### Patch Changes

- eb1e4c3: feat: add fee payment option to dust registration and handle deregistration
  - Filter coins already registered for dust generation from fee payment calculations
  - Add `registeredForDustGeneration` flag to `UtxoWithMeta` type
  - Add docs snippets for deregistration and redesignation flows

- 0f29d01: - Moved `SyncProgress` from `wallet-sdk-shielded/v1` into `wallet-sdk-abstractions` so it can be shared
  across wallet implementations
  - Refactored `CoreWallet` in the dust wallet from a class to a plain object type + namespace, improving composability
  - Added `WalletError` type to the dust wallet for structured error handling
  - Added coin data to unshielded transaction history
  - Removed unused `wallet-sdk-hd` dependency from `wallet-sdk-unshielded-wallet`
  - Cleaned up `ProgressUpdate` type and `progress()` method from `TransactionHistoryCapability` in the shielded wallet
    (superseded by the shared `SyncProgress`)
- Updated dependencies [323e0e0]
- Updated dependencies [f52d01d]
- Updated dependencies [c6f6f3e]
- Updated dependencies [7ef6ff9]
- Updated dependencies [d3422bc]
- Updated dependencies [f52d01d]
- Updated dependencies [71b1324]
- Updated dependencies [aa7ede2]
- Updated dependencies [79fb7ba]
- Updated dependencies [eb1e4c3]
- Updated dependencies [dd004db]
- Updated dependencies [0f29d01]
- Updated dependencies [fe57cc3]
- Updated dependencies [1409b6b]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@2.0.0
  - @midnightntwrk/wallet-sdk-shielded@2.0.0
  - @midnightntwrk/wallet-sdk-capabilities@3.1.0
  - @midnightntwrk/wallet-sdk-dust-wallet@2.0.0
  - @midnightntwrk/wallet-sdk-address-format@3.0.1

## 2.0.0-rc.3

### Patch Changes

- eb1e4c3: feat: add fee payment option to dust registration and handle deregistration
  - Filter coins already registered for dust generation from fee payment calculations
  - Add `registeredForDustGeneration` flag to `UtxoWithMeta` type
  - Add docs snippets for deregistration and redesignation flows

- Updated dependencies [eb1e4c3]
  - @midnightntwrk/wallet-sdk-dust-wallet@2.0.0-rc.3

## 2.0.0-rc.2

### Major Changes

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

### Patch Changes

- 0f29d01: - Moved `SyncProgress` from `wallet-sdk-shielded/v1` into `wallet-sdk-abstractions` so it can be shared
  across wallet implementations
  - Refactored `CoreWallet` in the dust wallet from a class to a plain object type + namespace, improving composability
  - Added `WalletError` type to the dust wallet for structured error handling
  - Added coin data to unshielded transaction history
  - Removed unused `wallet-sdk-hd` dependency from `wallet-sdk-unshielded-wallet`
  - Cleaned up `ProgressUpdate` type and `progress()` method from `TransactionHistoryCapability` in the shielded wallet
    (superseded by the shared `SyncProgress`)
- Updated dependencies [323e0e0]
- Updated dependencies [d3422bc]
- Updated dependencies [79fb7ba]
- Updated dependencies [0f29d01]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-shielded@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-dust-wallet@2.0.0-rc.2
  - @midnightntwrk/wallet-sdk-capabilities@3.1.0-rc.2

## 2.0.0-rc.1

### Patch Changes

- Updated dependencies [3843720]
- Updated dependencies [fe57cc3]
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-shielded@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-dust-wallet@2.0.0-rc.1
  - @midnightntwrk/wallet-sdk-unshielded-wallet@2.0.0-rc.1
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

### Minor Changes

- f52d01d: - Create a pending transactions service in the `@midnightntwrk/wallet-sdk-capabilities` package. The service
  checks TTL and status of transactions against indexer in order to report failures. The service state is also meant to
  be serialized and restored in order to not loose track of pending transactions in case of wallet restarts
  - Integrate the pending transactions service into the `WalletFacade`. It registers transactions as soon as they are
    finalized (it can't happen earlier because unproven transactions contain copies of secret keys for proving
    purposes). Whenever a pending transaction is reported as failed - it is reverted. The pending transactions service
    state is also reported in the facade state for serialization purposes and to enable UI reporting.

### Patch Changes

- Updated dependencies [f52d01d]
- Updated dependencies [c6f6f3e]
- Updated dependencies [f52d01d]
- Updated dependencies [aa7ede2]
- Updated dependencies [1409b6b]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-shielded@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-capabilities@3.1.0-rc.0
  - @midnightntwrk/wallet-sdk-dust-wallet@2.0.0-rc.0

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

- fb55d52: Introduce more convenient API for Bech32m address encoding/decoding Remove network id from Dust wallet
  initialization methods (so they are read from the configuration) Introduce FacadeState and add a getter to check for
  sync status of whole facade wallet Introduce CompositeDerivation for HD wallet, so that it is possible to derive keys
  for multiple roles at once
- eec1ddb: feat: rewrite balancing recipes
- f7aac06: Update blockchain dependencies to latest versions:
  - Upgrade `@midnight-ntwrk/ledger-v7` from `7.0.0-rc.1` to `7.0.0` (stable release)
  - Update `indexer-standalone` Docker image from `3.0.0-alpha.25` to `3.0.0-rc.1`
  - Update `midnight-node` Docker image from `0.20.0-rc.1` to `0.20.0-rc.6`

- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- fb55d52: chore: initialize baseline release after introducing Changesets
- fb55d52: chore: force re-release after workspace failure
- a768341: Expose a method enabling to estimate requirements for issuing a Dust designation tx
- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- fb55d52: chore: bump ledger to version 6.1.0-beta.5
- 2c4a115: fix: fixes unshielded state sync update
- b9865cf: feat: rewrite unshielded wallet runtime
- Updated dependencies [3f14055]
- Updated dependencies [390c797]
- Updated dependencies [fb55d52]
- Updated dependencies [fb55d52]
- Updated dependencies [eec1ddb]
- Updated dependencies [f7aac06]
- Updated dependencies [fb55d52]
- Updated dependencies [a06ccf3]
- Updated dependencies [aef8d4b]
- Updated dependencies [8b8d708]
- Updated dependencies [fb55d52]
- Updated dependencies [fb55d52]
- Updated dependencies [aa3c5d7]
- Updated dependencies [a768341]
- Updated dependencies [fb55d52]
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
- Updated dependencies [fb55d52]
- Updated dependencies [fb55d52]
- Updated dependencies [283ff55]
- Updated dependencies [446331c]
- Updated dependencies [b9865cf]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0
  - @midnightntwrk/wallet-sdk-shielded@1.0.0
  - @midnightntwrk/wallet-sdk-address-format@3.0.0
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0
  - @midnightntwrk/wallet-sdk-hd@3.0.0
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0

## 1.0.0-beta.17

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

- Updated dependencies [390c797]
- Updated dependencies [f7aac06]
- Updated dependencies [446331c]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.19
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.17
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.12
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.16

## 1.0.0-beta.16

### Patch Changes

- eec1ddb: feat: rewrite balancing recipes
- a768341: Expose a method enabling to estimate requirements for issuing a Dust designation tx
- Updated dependencies [eec1ddb]
- Updated dependencies [aa3c5d7]
- Updated dependencies [a768341]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.18
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.16
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.15

## 1.0.0-beta.15

### Patch Changes

- 8b8d708: chore: update ledger to version 7.0.0-rc.1
- Updated dependencies [8b8d708]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.17
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.15
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.11
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.14

## 1.0.0-beta.14

### Patch Changes

- dae514d: chore: update ledger to 7.0.0-alpha.1
- bcef7d8: Allow TX creation with no own outputs
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.16
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.14
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.10
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.13
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.10
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.8

## 1.0.0-beta.13

### Patch Changes

- Updated dependencies [aef8d4b]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.15
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.13
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.12

## 1.0.0-beta.12

### Patch Changes

- b9865cf: feat: rewrite unshielded wallet runtime
- Updated dependencies [283ff55]
- Updated dependencies [b9865cf]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.14
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.11
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.12

## 1.0.0-beta.11

### Patch Changes

- 3f14055: chore: bump ledger to version 6.1.0-alpha.6
- 2c4a115: fix: fixes unshielded state sync update
- Updated dependencies [3f14055]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.13
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.11
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.9
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.10

## 1.0.0-beta.10

### Patch Changes

- fb55d52: Introduce more convenient API for Bech32m address encoding/decoding Remove network id from Dust wallet
  initialization methods (so they are read from the configuration) Introduce FacadeState and add a getter to check for
  sync status of whole facade wallet Introduce CompositeDerivation for HD wallet, so that it is possible to derive keys
  for multiple roles at once
- Updated dependencies [fb55d52]
- Updated dependencies [a06ccf3]
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.8
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.7
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.10
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.12

## 1.0.0-beta.9

### Patch Changes

- 1db4280: chore: bump ledger to version 6.1.0-beta.5
- Updated dependencies [0838f04]
- Updated dependencies [f967d17]
- Updated dependencies [f6618f1]
- Updated dependencies [1db4280]
- Updated dependencies [646c8df]
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.8
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.11
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.7
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.8

## 1.0.0-beta.8

### Patch Changes

- 2a0d132: chore: force re-release after workspace failure
- Updated dependencies [2a0d132]
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.10
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.6
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.8
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.6

## 1.0.0-beta.7

### Patch Changes

- ae22baf: chore: initialize baseline release after introducing Changesets
- Updated dependencies [ae22baf]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.6
  - @midnightntwrk/wallet-sdk-address-format@3.0.0-beta.5
  - @midnightntwrk/wallet-sdk-dust-wallet@1.0.0-beta.6
  - @midnightntwrk/wallet-sdk-hd@3.0.0-beta.5
  - @midnightntwrk/wallet-sdk-unshielded-wallet@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-shielded@1.0.0-beta.7
