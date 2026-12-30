# @midnightntwrk/wallet-sdk-facade

> **Note:** It is recommended to use the [`@midnightntwrk/wallet-sdk`](../wallet-sdk/README.md) barrel package, which
> re-exports this and all other wallet SDK packages through a single dependency.

Unified facade for the Midnight Wallet SDK that combines all wallet types into a single API.

## Installation

```bash
npm install @midnightntwrk/wallet-sdk-facade
```

## Overview

The Wallet Facade provides a high-level unified interface that aggregates the functionality of all wallet types
(shielded, unshielded, and dust). It simplifies wallet operations by providing:

- Combined state management across all wallet types
- Unified transaction balancing for shielded, unshielded, and dust
- Coordinated transfer and swap operations
- Simplified transaction finalization flow
- Dust registration management

## Usage

More detailed and complete examples can be found at [docs snippets](../docs-snippets/src/snippets) (always up-to-date
with the recent changes) or at the
[SDK documentation site](https://docs.midnight.network/sdks/official/wallet-developer-guide) (aligned with the recent
release)

### Initializing the Facade

```typescript
import { WalletFacade } from '@midnightntwrk/wallet-sdk-facade';

const facade = new WalletFacade(shieldedWallet, unshieldedWallet, dustWallet);

// Start all wallets
await facade.start(shieldedSecretKeys, dustSecretKey);
```

### Where the chain forks

Every configuration in the SDK carries `forks`, the protocol version from which each ledger version after the first
reads the chain. The wallet packages require it, because where a chain forks is a fact about the chain. The facade
presets it: left out of the configuration handed to `WalletFacade.init`, `forks` becomes `DefaultForkSchedule` —
`ProtocolVersion.NativeForkSchedule`, ledger-v9 from the version a 2.x node reports and ledger-v10 from the version a
3.x node reports — and every factory in `InitParams` is handed the configuration with it filled in, typed
`ResolvedConfiguration`. That is why `shielded: (config) => ShieldedWallet(config)` compiles against a wallet package
that requires the field. Code outside a factory that needs the same configuration — to build a wallet package directly,
or to read `forks` back — gets it from `WalletFacade.resolveConfiguration(configuration)`, and may hand the result to
`init` as it is. A chain that hands over elsewhere states its own `forks`, which wins.

### Configuring where proving happens

A transaction is proved by the backend for the ledger version that authored its bytes, never by the version the chain
has since reached. Backends are named per ledger version, keyed the way `forks` is, and the range each serves is read
off `forks` rather than restated:

```typescript
const configuration = {
  // ... the rest of the wallet configuration; `forks` may be left out, the facade presets `DefaultForkSchedule`
  provers: {
    // Below `forks.v9`: a proof server built against ledger-v8.
    v8: { kind: 'server', url: new URL('http://localhost:6301') },
    // From `forks.v9` up to `forks.v10`: proving in this process, with ledger-v9's published key material.
    v9: { kind: 'wasm' },
    // From `forks.v10`: a proof server built against ledger-v10.
    v10: { kind: 'server', url: new URL('http://localhost:6302') },
  },
};
```

`v10` is required, because it is what every new transaction is proved with once the chain reaches `forks.v10`. `v8` and
`v9` may be left out on a chain whose history before their next boundary the wallet never authors for; a transaction
stamped there then fails with `UnsupportedProvingVersionError`, naming the version.

One shorthand remains: `provingServerUrl: url` is one proof server under every key, read only when `provers` is absent.
The SDK drives it with each ledger version in its own epoch, so the same URL frames its requests correctly in each. A
proof server, though, is built against one ledger version: no published image serves more than one, so a chain that
spans a fork wants `provers` with a server per epoch. The in-process prover serves every ledger version: under each key
it proves with that ledger version's own key material (ledger-v8's circuits are generation 9, ledger-v9's generation 10,
ledger-v10's generation 11), read from `https://srs.midnight.network/` and checked against the hashes the ledger release
declares.

A `server` backend has at most 10 requests waiting at its proof server at once, the places a proof server has in its
queue as released, and sends again a request the server could not take. A transaction with more proofs than that is
proved a queue's worth at a time. For a proof server run with a larger `--job-capacity`, raise the cap on its backend:
`{ kind: 'server', url, maxConcurrentRequests: 32 }`.

### Observing Combined State

```typescript
facade.state().subscribe((state) => {
  console.log('Shielded:', state.shielded);
  console.log('Unshielded:', state.unshielded);
  console.log('Dust:', state.dust);
  console.log('All synced:', state.isSynced);
});

// Or wait for full sync
const syncedState = await facade.waitForSyncedState();
```

### Creating Transfer Transactions

```typescript
const recipe = await facade.transferTransaction(
  [
    {
      type: 'shielded',
      outputs: [{ type: 'TOKEN_B', receiverAddress: shieldedAddr, amount: 1000n }],
    },
    {
      type: 'unshielded',
      outputs: [{ type: 'TOKEN_A', receiverAddress: unshieldedAddr, amount: 500n }],
    },
  ],
  { shieldedSecretKeys, dustSecretKey },
  { ttl: new Date(Date.now() + 3600000) },
);
```

### Balancing Transactions

```typescript
// Balance a finalized transaction
const recipe = await facade.balanceFinalizedTransaction(
  finalizedTx,
  { shieldedSecretKeys, dustSecretKey },
  { ttl, tokenKindsToBalance: 'all' }, // or ['shielded', 'dust']
);

// Finalize the balanced recipe
const finalTx = await facade.finalizeRecipe(recipe);

// Submit to the network
const txId = await facade.submitTransaction(finalTx);
```

### Creating Swap Offers

```typescript
const swapRecipe = await facade.initSwap(
  { shielded: { NIGHT: 1000n } }, // inputs
  [{ type: 'shielded', outputs: [{ type: 'TOKEN_A', receiverAddress, amount: 100n }] }], // outputs
  { shieldedSecretKeys, dustSecretKey },
  { ttl, payFees: false },
);
```

### Dust Registration

```typescript
// Register Night UTXOs for dust generation
const registrationRecipe = await facade.registerNightUtxosForDustGeneration(
  nightUtxos,
  nightVerifyingKey,
  signDustRegistration,
);

// Estimate registration costs
const { fee, dustGenerationEstimations } = await facade.estimateRegistration(nightUtxos);
```

## Types

### BalancingRecipe

The facade returns different recipe types depending on the input transaction:

- `FinalizedTransactionRecipe` - For finalized transactions
- `UnboundTransactionRecipe` - For unbound transactions
- `UnprovenTransactionRecipe` - For unproven transactions

### TokenKindsToBalance

Control which token types to balance:

```typescript
type TokenKindsToBalance = 'all' | ('dust' | 'shielded' | 'unshielded')[];
```

## License

Apache-2.0
