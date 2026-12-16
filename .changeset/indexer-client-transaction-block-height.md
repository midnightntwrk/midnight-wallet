---
'@midnightntwrk/wallet-sdk-indexer-client': minor
---

feat(indexer-client): add a `TransactionBlockHeight` query

`TransactionBlockHeight` asks the indexer for the transaction with a given hash and returns the height of the block
holding it, or no transaction when the indexer has none.
