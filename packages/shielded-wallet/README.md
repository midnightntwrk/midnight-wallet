# @midnightntwrk/wallet-sdk-shielded

Manages shielded tokens on the Midnight network using zero-knowledge proofs.

## Installation

```bash
npm install @midnightntwrk/wallet-sdk-shielded
```

## Overview

The Shielded Wallet handles private token operations where transaction values and addresses are hidden from observers
while maintaining verifiability. It provides:

- Zero-knowledge proof generation
- Coin commitment tracking
- Encrypted output decryption
- Shielded transfer transactions
- Transaction balancing for shielded tokens

## Usage

### Starting the Wallet

```typescript
import { ShieldedWallet } from '@midnightntwrk/wallet-sdk-shielded';
import { InMemoryTransactionHistoryStorage, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { TransactionHistory } from '@midnightntwrk/wallet-sdk-shielded/v2';
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { randomBytes } from 'node:crypto';

// Configuration for the wallet
const configuration = {
  networkId: 'preview',
  indexerClientConnection: {
    indexerHttpUrl: 'http://localhost:8088/api/v4/graphql',
    indexerWsUrl: 'ws://localhost:8088/api/v4/graphql/ws',
  },
  txHistoryStorage: new InMemoryTransactionHistoryStorage(TransactionHistory.ShieldedTransactionHistoryEntrySchema),
  // Where this chain hands over to each ledger version: the schedule the node lines report. The final mainnet fork
  // constants are not yet fixed, so a chain that hands over elsewhere states `{ v9: ..., v10: ... }` here.
  forks: ProtocolVersion.NativeForkSchedule,
};

// One ledger version's secret keys per epoch, each derived from the shielded seed by its own ledger version: the
// wallet reads the chain with the keys of the epoch it is in, and keeps the others for the hand-overs
const seed = randomBytes(32);
const keys = {
  v8: ledgerV8.ZswapSecretKeys.fromSeed(seed),
  v9: ledgerV9.ZswapSecretKeys.fromSeed(seed),
  v10: ledgerV10.ZswapSecretKeys.fromSeed(seed),
};

// Build the wallet from those keys
const shieldedWallet = await ShieldedWallet(configuration).startWithKeys(keys);

// Start syncing with the network
await shieldedWallet.start(keys);
```

### Alternative: Start with Seed Directly

```typescript
// Build the wallet from a shielded seed, which it derives every ledger version's keys from
const shieldedWallet = await ShieldedWallet(configuration).startWithSeed(seed);
await shieldedWallet.start(keys);
```

### Restoring from Serialized State

```typescript
// Restore a wallet from previously serialized state. A snapshot carries no key material, so the restored wallet is
// started with its keys again — every epoch's, because the snapshot may have been written in any of them
const shieldedWallet = ShieldedWallet(configuration).restore(serializedState);
await shieldedWallet.start(keys);
```

### Observing State

```typescript
wallet.state.subscribe((state) => {
  console.log('Progress:', state.progress);
  console.log('Balances:', state.balances);
  console.log('Available coins:', state.availableCoins);
});
```

### Creating Transfer Transactions

```typescript
// tokenType: the shielded token type (raw hex) of a token you hold,
// e.g. one minted by a contract — NIGHT is unshielded and cannot appear here
const tx = await wallet.transferTransaction([
  { type: tokenType, receiverAddress: 'mn_shield-addr1...', amount: 1000n },
]);
```

### Balancing Transactions

```typescript
const balancingTx = await wallet.balanceTransaction(transactionToBalance);
```

### Creating Swap Offers

```typescript
// tokenTypeA / tokenTypeB: shielded token types (raw hex) — both sides of a
// shielded swap are shielded tokens; NIGHT is unshielded and cannot appear here
const swapTx = await wallet.initSwap(
  { [tokenTypeA]: 500n }, // inputs
  [{ type: tokenTypeB, receiverAddress: shieldedAddress, amount: 100n }], // outputs
);
```

## Privacy Model

Shielded transactions use zero-knowledge proofs to hide:

- Transaction amounts
- Sender addresses
- Receiver addresses

While still proving:

- The sender has sufficient balance
- No tokens are created or destroyed
- The transaction is valid

## Exports

- `ShieldedWallet` - The wallet, running the V1 variant below `forks.v9`, the V2 variant from it and the V3 variant from
  `forks.v10`
- `CustomForkingShieldedWallet` - The same wallet over the variant builders the caller chooses, keyed `v1`, `v2`, `v3`
- `CustomShieldedWallet` - A wallet composed from one variant's builder
- `ShieldedWalletState` - Wallet state
- `ShieldedWalletTypes` - The data every variant speaks, and the capability contracts they implement
- V3 (ledger-v10) variant internals via `@midnightntwrk/wallet-sdk-shielded/v3`
- V2 (ledger-v9) variant internals via `@midnightntwrk/wallet-sdk-shielded/v2`
- V1 (ledger-v8) variant internals via `@midnightntwrk/wallet-sdk-shielded/v1`

## License

Apache-2.0
