---
'@midnightntwrk/wallet-sdk-shielded': minor
'@midnightntwrk/wallet-sdk-dust-wallet': minor
'@midnightntwrk/wallet-sdk-unshielded-wallet': minor
'@midnightntwrk/wallet-sdk-capabilities': minor
'@midnightntwrk/wallet-sdk-indexer-client': patch
'@midnightntwrk/wallet-sdk-abstractions': patch
'@midnightntwrk/wallet-sdk-facade': patch
---

fix: never lose a transaction history entry

A history write that failed, or that `stop()` or the v9 hand-over cut off, was lost: nothing wrote it again.

- Each wallet keeps every transaction it applies owed, in its state and in every snapshot (an optional `historyBacklog`
  field, no format bump), until its write lands. A failed write is tried again about a second later, doubling to 30 s
  apart for 10 minutes, then about once a minute. Shielded and Dust take that window from
  `transactionDetailsRetryWindow`, whose default is now 10 minutes (was 2, with waits capped at 10 s); a lookup the
  indexer refuses (a 4xx other than 429, or a GraphQL error) waits for more of the transaction, a restart or the
  hand-over.
- `stop()` and the hand-over wait for a write already in storage, however long it takes. What is still owed crosses the
  hand-over, and the V2 variant writes it, transactions the V1 variant applied included. A `stop()` called during the
  hand-over may return before a V1 write lands.
- A restored wallet writes what its snapshot owes at once, before `start()`; shielded and Dust look each transaction up
  at the indexer to do so. A snapshot taken after `stop()` may still owe what was written during it; writing that again
  records nothing twice. Store the history before the snapshots: see `serializeState()`.
- Shielded and Dust: `TransactionHistoryService` gains an optional `write(change, metadata)` taking a ledger-free
  `HistoryChange`; `put` is deprecated, and called only on a service without `write`.
- `@midnightntwrk/wallet-sdk-capabilities`: adds `HistoryBacklog` and `HistoryDrainer`.
- `@midnightntwrk/wallet-sdk-facade`: `WalletFacade.stop()` waits for the wallets' history writes already in storage,
  and a restored facade writes what its wallets owe before `start()`, looking shielded and Dust transactions up at the
  indexer.
- `@midnightntwrk/wallet-sdk-indexer-client`: a 429 now fails as `ServerError`, not `ClientError`.
- `@midnightntwrk/wallet-sdk-abstractions`: `gotFinalized` states what a storage must do with repeated writes; the
  in-memory storage's default merge does not, `mergeWalletEntries` does.
