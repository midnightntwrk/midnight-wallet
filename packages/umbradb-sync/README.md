# @midnightntwrk/wallet-sdk-umbradb-sync

Synchronizes the three wallets of the Midnight Wallet SDK from an [UmbraDB](https://github.com/midnightntwrk/umbradb)
server instead of a midnight-indexer: unshielded tokens from UmbraDB's public rows, shielded tokens and Dust by private
reads. The node still takes the transactions, and the proof server still proves them.

## Install

Not published yet. Build a package file from this repository and install it next to the published SDK, which it leaves
unchanged:

```bash
yarn install
yarn turbo run dist:publish --filter=@midnightntwrk/wallet-sdk-umbradb-sync
(cd packages/umbradb-sync && npm pack)

# in your own project
npm install <this repository>/packages/umbradb-sync/midnightntwrk-wallet-sdk-umbradb-sync-0.0.1.tgz @midnightntwrk/wallet-sdk
```

## Usage

```typescript
import { WalletFacade } from '@midnightntwrk/wallet-sdk';
import { connect, indexerPlaceholder, umbraWallet } from '@midnightntwrk/wallet-sdk-umbradb-sync';

const connection = await connect({
  umbradbUrl: 'http://127.0.0.1:10620',
  nodeRpcUrl: 'https://rpc.example.org',
  networkId: 'preprod',
});
const umbra = umbraWallet(connection);

const facade = await WalletFacade.init({
  configuration: { ...configuration, indexerClientConnection: indexerPlaceholder },
  shielded: (config) => umbra.shielded(config).startWithSeed(seeds.shielded),
  unshielded: (config) => umbra.unshielded(config).startWithPublicKey(publicKey),
  dust: (config) => umbra.dust(config).startWithSeed(seeds.dust),
  transactionLifecycleService: umbra.transactionLifecycleService,
  fetchBlockData: umbra.fetchBlockData,
});
await facade.start(seeds);
await facade.waitForSyncedState();

// At the end: the facade first, then the connection.
await facade.stop();
await connection.close();
```

- A connection is of one wallet. `connect` checks both servers before anything is built and rejects with a
  `ConnectError` whose `code` says what is wrong.
- `indexerPlaceholder` fills the facade's required indexer address with a closed port of the own machine. The package
  has no indexer client.
- UmbraDB has to serve `mod-chain`, `mod-unshielded`, `mod-shielded`, `mod-dust` and `core-tx-identifiers`, on a chain
  that runs ledger 9.

## Save and restore

`umbra.save()` gives the whole wallet as one `Uint8Array`: its coins, its private-read state, the files it holds, its
history and the transactions on their way. It is as private as the wallet's keys. A wallet restored from it reads only
what was added since.

```typescript
const saved = await umbra.save();

const umbra = await restoreUmbraWallet(connection, saved);
const facade = await WalletFacade.init({
  configuration: {
    ...configuration,
    indexerClientConnection: indexerPlaceholder,
    txHistoryStorage: InMemoryTransactionHistoryStorage.restore(umbra.history, WalletEntrySchema, mergeWalletEntries),
  },
  shielded: umbra.shielded,
  unshielded: umbra.unshielded,
  dust: umbra.dust,
  transactionLifecycleService: umbra.transactionLifecycleService,
  fetchBlockData: umbra.fetchBlockData,
});
```

A value that is damaged, of another network or chain, or a plain SDK snapshot is refused with an `EnvelopeError`; start
the wallet from its keys then. The three wallets refuse the SDK's own `serializeState` and `restore`.

## Options

| Option                                                   | Default | Meaning                                                                                                                         |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `threads`                                                | 8       | Threads of the first shielded scan                                                                                              |
| `privacyBlocks`                                          | `"0 0"` | `"<blocks> <spread>"`: how long a private read waits after something of the wallet's was seen on chain                          |
| `retrySeconds`                                           | 30      | Wait before a failed read is made again                                                                                         |
| `dustAutoRead`                                           | `false` | Reads Dust again about every 1 h 45 min, so a fee never needs a read right before it                                            |
| `maxBehindBlocks`                                        | 5       | Distance from the node's finalized head within which the wallet reads synced                                                    |
| `history`                                                | `true`  | Finds the transaction of each movement seen while the wallet runs                                                               |
| `historyBeforeSession`                                   | `false` | Also finds those from before the first sync; this tells UmbraDB which blocks and days the wallet has them in                    |
| `shielded`                                               | `true`  | `false` for a wallet of NIGHT and Dust alone                                                                                    |
| `fetch`, `onRequest`, `onPrivateCall`, `onPass`, `onLog` | –       | Every request, private call, private read and log line, for an application's own report. None carries a key, nonce or nullifier |

In Node, `PRIVACY_BLOCKS` in the environment sets `privacyBlocks`.

### Without the shielded part

A service that only pays fees needs NIGHT and Dust. With `shielded: false`, `connect` and the wallet ask UmbraDB nothing
shielded, so its shielded module need not run. The facade is built as above. The wallet does not see shielded coins sent
to it, and it is not saved: start it from its keys.

## What each server is told

| Server           | Is told                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UmbraDB          | The unshielded address, and that its wallet is online; when a private read is made and at which height, never which rows; that a wallet needs more rows than one read holds, when reads follow each other; when the wallet prepares a transaction, and one identifier of it. A read follows a movement, so with `privacyBlocks` at `"0 0"` its height names the movement's block |
| The node         | The transactions the wallet submits                                                                                                                                                                                                                                                                                                                                              |
| The proof server | The private inputs of each proof. Run your own                                                                                                                                                                                                                                                                                                                                   |

UmbraDB is trusted to leave nothing out: the wallet refuses answers that contradict each other or the chain's roots, and
cannot see what a server does not mention.

## Browsers

The package's `browser` build needs no Node API. Run it in a dedicated worker, so the keys and the work stay off the
page's thread. It scans in Web Workers, or with WebGPU where the browser has it (`webGpuScan: false` turns that off),
and falls back to its own thread where neither starts. The bundler has to keep the package's
`new URL(…, import.meta.url)` files: three under `vendor/universal-client`, and the scan worker. `openWalletStore` keeps
a saved wallet in IndexedDB. TypeScript sees `webGpuScan` and `openWalletStore` with `"customConditions": ["browser"]`
in the application's `compilerOptions`.

The SDK's own packages use Node's `Buffer`: the application has to provide it, as for any use of the SDK in a page.

UmbraDB answers a page when its `apiCorsOrigins` setting has the page's origin; the node has to answer it as well.

## Layers

`src/wiring` knows the SDK, `src/ports` decides when a private read is due, `src/private` makes it, `src/umbradb` talks
to the server, and `src/platform` holds what differs between Node and a browser. Each imports only the ones after it.
`src/vendor` and `vendor` hold UmbraDB's own client code and WebAssembly, unchanged; `vendor/SHA256SUMS` records them.
