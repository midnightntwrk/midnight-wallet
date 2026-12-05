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
  // Where this chain hands over to ledger-v9: the schedule of a chain born on ledger-v9, as a 2.x node runs. The
  // final mainnet fork constant is not yet fixed, so a chain that hands over elsewhere states `{ v9: ... }` here.
  forks: ProtocolVersion.V9NativeForkSchedule,
};

// One ledger version's secret keys per side of the boundary, each derived from the shielded seed by its own ledger
// version: the wallet reads the chain with whichever side it is on, and keeps the other for the hand-over
const seed = randomBytes(32);
const keys = {
  v8: ledgerV8.ZswapSecretKeys.fromSeed(seed),
  v9: ledgerV9.ZswapSecretKeys.fromSeed(seed),
};

// Build the wallet from those keys
const shieldedWallet = await ShieldedWallet(configuration).startWithKeys(keys);

// Start syncing with the network
await shieldedWallet.start(keys);
```

### Alternative: Start with Seed Directly

```typescript
// Build the wallet from a shielded seed, which it derives both ledger versions' keys from
const shieldedWallet = await ShieldedWallet(configuration).startWithSeed(seed);
await shieldedWallet.start(keys);
```

### Saving State and History

Save the wallet state first, then the transaction history. The wallet drops a change from its `historyBacklog` only
after writing that change's history entry, so a history saved after the state holds every entry the state no longer
owes, and a restored wallet writes the ones still on its backlog. Saved the other way round, the wallet can write an
entry and drop it from the backlog in between, and neither saved string holds it.

```typescript
const serializedState = await shieldedWallet.serializeState();
const serializedHistory = await configuration.txHistoryStorage.serialize();
```

### Restoring from Serialized State

```typescript
// Restore a wallet from previously serialized state. A snapshot carries no key material, so the restored wallet is
// started with its keys again — both sides, because the snapshot may have been written on either side of the boundary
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

- `ShieldedWallet` - The wallet, running the V1 variant below `forks.v9` and the V2 variant from it
- `CustomShieldedWallet` - A wallet composed from one variant's builder
- `ShieldedWalletState` - Wallet state
- `ShieldedWalletTypes` - The data both variants speak, and the capability contracts they implement
- V2 (ledger-v9) variant internals via `@midnightntwrk/wallet-sdk-shielded/v2`
- V1 (ledger-v8) variant internals via `@midnightntwrk/wallet-sdk-shielded/v1`

## License

Apache-2.0
