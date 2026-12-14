---
'@midnightntwrk/wallet-sdk-runtime': patch
---

fix(runtime): make every `stop()` called while the wallet is stopping wait until it has stopped

A second `stop()` used to resolve at once, before the wallet had stopped.
