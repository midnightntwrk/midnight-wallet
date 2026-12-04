---
'@midnightntwrk/wallet-sdk-shielded': patch
'@midnightntwrk/wallet-sdk-dust-wallet': patch
'@midnightntwrk/wallet-sdk-indexer-client': patch
---

fix(shielded-wallet,dust-wallet,indexer-client): retry indexer server errors when looking up a transaction's history details

A lookup now retries while the indexer is down, failing or busy, instead of dropping the entry. The indexer client
reports an HTTP 429 as a `ServerError` rather than a `ClientError`, so it is retried like any other server error. A
lookup the indexer refuses (any other 4xx, or a GraphQL error) still fails at once. A rate-limited lookup that now
retries instead of failing is a fix, so this is a patch release.
