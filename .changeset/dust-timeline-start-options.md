---
'@midnightntwrk/wallet-sdk-dust-wallet': minor
---

feat(dust-wallet): let `skipLedgerV8DustHistory` start from a known place, and say when it could not skip

With `skipLedgerV8DustHistory`, a fresh start searches the indexer for where the dust timeline reaches `forks.v9`. On a
long chain or a slow indexer the search could outlast its fixed limits, and the wallet then replayed the whole ledger-v8
dust history without a word.

- `dustTimelineStart: { cursor, version }` names the place, for an application that knows it. Nothing is searched. It has
  to be exact for the chain the wallet is pointed at.
- `dustTimelineSearch: { timeoutMs, lookupTimeoutMs }` sets how long the search may take in all and for each lookup. The
  defaults stay 30 and 10 seconds.
- A search that fails, runs out of time or answers a version the V2 variant does not own is logged as a warning.
- A search that runs out of time stops, where it used to go on asking the indexer after the wallet had started.
