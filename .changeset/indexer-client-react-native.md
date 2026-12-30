---
'@midnightntwrk/wallet-sdk-indexer-client': patch
---

fix(indexer-client): sync and query the indexer on React Native

React Native has no `MessageEvent`, so compressed indexer messages reached the client still compressed and sync never
completed. Its `fetch` gives responses no `body` property, so every HTTP query failed. Neither needs a polyfill any
more. Nothing changes on Node or in browsers.
