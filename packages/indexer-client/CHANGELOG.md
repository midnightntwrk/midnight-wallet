# @midnightntwrk/wallet-sdk-indexer-client

## 2.0.2-rc.1

### Patch Changes

- 7b20256: fix(indexer-client): sync and query the indexer on React Native

  React Native has no `MessageEvent`, so compressed indexer messages reached the client still compressed and sync never
  completed. Its `fetch` gives responses no `body` property, so every HTTP query failed. Neither needs a polyfill any
  more. Nothing changes on Node or in browsers.

- dccc9f9: fix(indexer-client,node-client): add the `main` entry that every other SDK package has

  Both packages offered only an `import` condition in `exports`. React Native's bundler stops seeing an import once
  Babel has rewritten `export * as`, matches no condition, and falls back to `main`; without one, bundling an app that
  uses the SDK failed. `main` names the same file as `exports`, so other bundlers and Node resolve the packages as
  before.

## 2.0.2-rc.0

### Patch Changes

- 9cb2369: fix(dust-wallet,shielded-wallet): notice an event subscription that stays open but stops delivering

  A dust or zswap event subscription that an indexer stopped writing to, with its socket still open, left a wallet that
  was behind waiting for as long as the connection lasted. Both wallets, on both variants, now give up on it: when a
  wallet is behind the highest event id it knows of and nothing arrives for 30 seconds, the sync fails and the existing
  retry reconnects and resubscribes from the last event applied. A wallet level with the timeline, or on a chain with no
  such events, is left alone. `DustWallet.stepSync` has no retry of its own, so a step waiting on such a subscription
  now rejects after those 30 seconds. `indexerClientConnection.stallTimeout`, in milliseconds, changes the 30 seconds
  for an indexer that needs longer.

  In the indexer client, `BackpressureOptions` takes an optional `stall` (`tip`, `knownTip`, `timeout`); a subscription
  given up on fails with a `ServerError`.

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

- Updated dependencies [9be9a24]
  - @midnightntwrk/wallet-sdk-utilities@1.3.2-rc.0

## 2.0.1

### Patch Changes

- Updated dependencies [970bc1d]
  - @midnightntwrk/wallet-sdk-utilities@1.3.1

## 2.0.1-rc.0

### Patch Changes

- Updated dependencies [6bf13d8]
  - @midnightntwrk/wallet-sdk-utilities@1.3.1-rc.0

## 2.0.0

### Major Changes

- 1e0ea94: Breaking changes since 1.x

  - The generated GraphQL types are scoped to the operations the client runs: the bare schema types are no longer
    exported (87 names, among them `Maybe`, `InputMaybe`, `Scalars`, `Exact`, object types such as `Block`,
    `Transaction` and `TransactionResult`, and the `Query*Args` and `Subscription*Args` types). Use the operation types,
    such as `TransactionStatusQuery`, instead.
  - The transaction unions in `TransactionStatusQuery`, `TransactionHistoryDetailQuery` and
    `UnshieldedTransactionsSubscription` gain a `BridgeClaimTransaction` member, so an exhaustive match on `__typename`
    or `type` must handle it.
  - The client is generated from a newer indexer schema and selects fields an older indexer does not serve, among them
    `protocolVersion` on the unshielded transactions' progress frame. The SDK is tested against indexer `4.4.0-rc.6`.
  - Depends on `graphql` `^17` (was `^16`), and on `fflate` for subscription compression.

### Minor Changes

- 1e0ea94: Additions since 1.x

  - New operations: `ZswapEventTip` and `DustLedgerEventTip`, which read only the newest event id, for watching the
    chain's protocol version, and `DustNullifierTransactions`, `DustGenerationEvents` (its types are named
    `DustGenerations*`) and `DustCommitmentMerkleTreeUpdate`, which the Dust wallet's projections sync uses; each comes
    with its document and result types. `BlockHash` returns the block's `protocolVersion`, its zswap and Dust end
    indices and the two Dust Merkle roots; `DustLedgerEvents` and the unshielded transactions' progress frame carry
    `protocolVersion`; `TransactionHistoryDetail` returns the block hash and height, the transaction's identifiers and
    its paid fees, and unshielded transactions their block hash and height.
  - Subscriptions negotiate the indexer's `graphql-transport-ws+deflate` subprotocol and inflate the compressed frames,
    falling back to plain `graphql-transport-ws` against an indexer that does not offer it. There is nothing to
    configure.

### Patch Changes

- 1e0ea94: Fixes and other changes since 1.x

  - The subscription WebSocket stays open for the client's lifetime, so a subscription that pauses for backpressure
    resumes on the same connection instead of reconnecting; disposing the client closes the socket and cancels its
    keep-alive timer.

- Updated dependencies [9907a64]
- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
  - @midnightntwrk/wallet-sdk-utilities@1.3.0

## 2.0.0-rc.2

### Major Changes

- 1e0ea94: Breaking changes since 1.x

  - The generated GraphQL types are scoped to the operations the client runs: the bare schema types are no longer
    exported (87 names, among them `Maybe`, `InputMaybe`, `Scalars`, `Exact`, object types such as `Block`,
    `Transaction` and `TransactionResult`, and the `Query*Args` and `Subscription*Args` types). Use the operation types,
    such as `TransactionStatusQuery`, instead.
  - The transaction unions in `TransactionStatusQuery`, `TransactionHistoryDetailQuery` and
    `UnshieldedTransactionsSubscription` gain a `BridgeClaimTransaction` member, so an exhaustive match on `__typename`
    or `type` must handle it.
  - The client is generated from a newer indexer schema and selects fields an older indexer does not serve, among them
    `protocolVersion` on the unshielded transactions' progress frame. The SDK is tested against indexer `4.4.0-rc.6`.
  - Depends on `graphql` `^17` (was `^16`), and on `fflate` for subscription compression.

### Minor Changes

- 1e0ea94: Additions since 1.x

  - New operations: `ZswapEventTip` and `DustLedgerEventTip`, which read only the newest event id, for watching the
    chain's protocol version, and `DustNullifierTransactions`, `DustGenerationEvents` (its types are named
    `DustGenerations*`) and `DustCommitmentMerkleTreeUpdate`, which the Dust wallet's projections sync uses; each comes
    with its document and result types. `BlockHash` returns the block's `protocolVersion`, its zswap and Dust end
    indices and the two Dust Merkle roots; `DustLedgerEvents` and the unshielded transactions' progress frame carry
    `protocolVersion`; `TransactionHistoryDetail` returns the block hash and height, the transaction's identifiers and
    its paid fees, and unshielded transactions their block hash and height.
  - Subscriptions negotiate the indexer's `graphql-transport-ws+deflate` subprotocol and inflate the compressed frames,
    falling back to plain `graphql-transport-ws` against an indexer that does not offer it. There is nothing to
    configure.

### Patch Changes

- 1e0ea94: Fixes and other changes since 1.x

  - The subscription WebSocket stays open for the client's lifetime, so a subscription that pauses for backpressure
    resumes on the same connection instead of reconnecting; disposing the client closes the socket and cancels its
    keep-alive timer.

- Updated dependencies [1e0ea94]
- Updated dependencies [1e0ea94]
  - @midnightntwrk/wallet-sdk-utilities@1.3.0-rc.1

## 2.0.0-rc.1

### Minor Changes

- 7ee351c: feat(indexer-client): adopt the indexer's `graphql-transport-ws+deflate` subscription compression (#462)

  Subscriptions now negotiate the indexer's deflate subprotocol (indexer >= 4.4.0), so payloads at or above the server's
  256 B threshold arrive as zlib binary frames and are inflated client-side. Compression is always on with no public
  configuration; against an indexer that predates the subprotocol the client silently falls back to standard
  `graphql-transport-ws`.

  The WebSocket connection is also now held open for the client's entire lifetime (`lazy: false`), so backpressure
  pause/resume cycles reuse a single physical connection instead of reconnecting each time, and disposing the client
  leaves nothing pending — no timers survive to delay the exit of a short-lived process.

## 2.0.0-rc.0

### Patch Changes

- db9102e: chore: cut the first 2.x release candidate — republish the v2 line under the `rc` dist-tag
- Updated dependencies [db9102e]
  - @midnightntwrk/wallet-sdk-utilities@1.2.2-rc.0

## 2.0.0-beta.2

### Major Changes

- 5d25685: feat(indexer-client): automate the GraphQL schema sync and bump to indexer v4.3.2 (#305)

  A new `schema:sync` script keeps the committed schema (`indexer.gql`) and its generated types locked to a pinned
  indexer release, replacing the manual copy that used to drift. The pinned schema is bumped to v4.3.2.

  BREAKING CHANGE: the generated types are now produced by graphql-codegen's operation-scoped `client` preset, so the
  package no longer re-exports bare schema types. Names like `Maybe`, `InputMaybe`, `Scalars`, and object types such as
  `Block` and `TransactionResult` are no longer exported — use the operation types (e.g. `TransactionStatusQuery`)
  instead.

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

## 1.3.0-beta.1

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

## 1.2.4-beta.0

### Patch Changes

- 44bbcae: Remove unused devDependencies `@graphql-codegen/typescript` and `@graphql-codegen/typescript-operations`.
  They are bundled transitively by `@graphql-codegen/client-preset` (used via `preset: 'client'` in `codegen.ts`), so
  dropping them as direct dependencies has no effect on code generation or the published package.

## 1.2.3

### Patch Changes

- 417d042: Fix a fiber/memory leak in the WebSocket subscription stream. At the indexer's sustained ~1k msg/sec push
  rate, `Stream.async` was forking a top-level fiber per emit (via `Runtime.runPromiseExit`) and accumulating them in
  Effect's `Global.roots`. Switched to `Stream.asyncPush`, which writes straight to an internal queue and ties teardown
  to the surrounding scope via `Effect.acquireRelease`. Also preserves the full GraphQL error array as `cause` on
  `ClientError` and joins all error messages instead of dropping all but the first.

## 1.2.2

### Patch Changes

- 25f58b4: Widen ranges for internal `@midnightntwrk/wallet-sdk-*` dependencies from exact versions to caret ranges so
  consumers can dedupe shared sibling packages into a single installed copy.
- Updated dependencies [6e187fe]
- Updated dependencies [7452e96]
  - @midnightntwrk/wallet-sdk-utilities@1.2.0

## 1.2.1

### Patch Changes

- e57a94b: Unify Simulator into capabilities package with proper fee payment and block production model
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

- 9d71d25: feat: expose Terms and Conditions via `WalletFacade.fetchTermsAndConditions`

  Adds a new `FetchTermsAndConditions` GraphQL query to `@midnightntwrk/wallet-sdk-indexer-client` that retrieves the
  current Terms and Conditions (URL and SHA-256 hash) from the network indexer.

  Exposes a new static method `WalletFacade.fetchTermsAndConditions(configuration)` in
  `@midnightntwrk/wallet-sdk-facade` that wallet builders can call before or independently of wallet initialization to
  obtain the T&C URL for display and the hash for content verification. The method accepts any configuration that
  includes `indexerClientConnection.indexerHttpUrl`, so the shared wallet configuration can be passed directly without
  adaptation.

- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-utilities@1.1.0

## 1.2.0-rc.0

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

- Updated dependencies [ea55591]
- Updated dependencies [aa7b1f4]
  - @midnightntwrk/wallet-sdk-utilities@1.1.0-rc.0

## 1.1.0

### Minor Changes

- f52d01d: - Create a pending transactions service in the `@midnightntwrk/wallet-sdk-capabilities` package. The service
  checks TTL and status of transactions against indexer in order to report failures. The service state is also meant to
  be serialized and restored in order to not loose track of pending transactions in case of wallet restarts
  - Integrate the pending transactions service into the `WalletFacade`. It registers transactions as soon as they are
    finalized (it can't happen earlier because unproven transactions contain copies of secret keys for proving
    purposes). Whenever a pending transaction is reported as failed - it is reverted. The pending transactions service
    state is also reported in the facade state for serialization purposes and to enable UI reporting.

### Patch Changes

- 6c359b8: Expose promise-based QueryRunner utility for executing GraphQL queries without Effect boilerplate
- dd004db: Add optional `keepAlive` config param to `SubscriptionClient.ServerConfig` and to `IndexerClientConnection`
  in all wallet packages. The value is forwarded to the underlying `graphql-ws` client and defaults to `15_000` ms when
  not provided.
- Updated dependencies [55380e5]
- Updated dependencies [330867f]
  - @midnightntwrk/wallet-sdk-utilities@1.0.1

## 1.1.0-rc.4

### Patch Changes

- dd004db: Add optional `keepAlive` config param to `SubscriptionClient.ServerConfig` and to `IndexerClientConnection`
  in all wallet packages. The value is forwarded to the underlying `graphql-ws` client and defaults to `15_000` ms when
  not provided.

## 1.1.0-rc.3

### Patch Changes

- Updated dependencies [55380e5]
  - @midnightntwrk/wallet-sdk-utilities@1.0.1-rc.1

## 1.1.0-rc.2

### Patch Changes

- Updated dependencies [0f29d01]
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0-rc.1

## 1.1.0-rc.1

### Patch Changes

- Updated dependencies [3843720]
- Updated dependencies [330867f]
  - @midnightntwrk/wallet-sdk-abstractions@2.0.0-rc.0
  - @midnightntwrk/wallet-sdk-utilities@1.0.1-rc.0

## 1.1.0-rc.0

### Minor Changes

- f52d01d: - Create a pending transactions service in the `@midnightntwrk/wallet-sdk-capabilities` package. The service
  checks TTL and status of transactions against indexer in order to report failures. The service state is also meant to
  be serialized and restored in order to not loose track of pending transactions in case of wallet restarts
  - Integrate the pending transactions service into the `WalletFacade`. It registers transactions as soon as they are
    finalized (it can't happen earlier because unproven transactions contain copies of secret keys for proving
    purposes). Whenever a pending transaction is reported as failed - it is reverted. The pending transactions service
    state is also reported in the facade state for serialization purposes and to enable UI reporting.

## 1.0.0

### Patch Changes

- 94a39ef: Adjust WebSocket client configuration to prevent unnecessary reconnections and data requests
- fb55d52: chore: initialize baseline release after introducing Changesets
- fb55d52: chore: force re-release after workspace failure
- bcef7d8: Allow TX creation with no own outputs
- fb55d52: chore: bump ledger to version 6.1.0-beta.5
- b9865cf: feat: rewrite unshielded wallet runtime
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

## 1.0.0-beta.17

### Patch Changes

- Updated dependencies [f7aac06]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.11

## 1.0.0-beta.16

### Patch Changes

- Updated dependencies [8b8d708]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.10

## 1.0.0-beta.15

### Patch Changes

- 94a39ef: Adjust WebSocket client configuration to prevent unnecessary reconnections and data requests
- bcef7d8: Allow TX creation with no own outputs
- Updated dependencies [dae514d]
- Updated dependencies [bcef7d8]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.9
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.10

## 1.0.0-beta.14

### Patch Changes

- Updated dependencies [aef8d4b]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.8

## 1.0.0-beta.13

### Patch Changes

- b9865cf: feat: rewrite unshielded wallet runtime

## 1.0.0-beta.12

### Patch Changes

- Updated dependencies [a06ccf3]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.9

## 1.0.0-beta.11

### Patch Changes

- 1db4280: chore: bump ledger to version 6.1.0-beta.5
- Updated dependencies [976628a]
- Updated dependencies [1db4280]
- Updated dependencies [646c8df]
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.8

## 1.0.0-beta.10

### Patch Changes

- 2a0d132: chore: force re-release after workspace failure
- Updated dependencies [2a0d132]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.7
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.6

## 1.0.0-beta.9

### Patch Changes

- ae22baf: chore: initialize baseline release after introducing Changesets
- Updated dependencies [ae22baf]
  - @midnightntwrk/wallet-sdk-abstractions@1.0.0-beta.6
  - @midnightntwrk/wallet-sdk-utilities@1.0.0-beta.5
