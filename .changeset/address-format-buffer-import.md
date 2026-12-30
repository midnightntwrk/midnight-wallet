---
'@midnightntwrk/wallet-sdk-address-format': patch
---

fix(address-format): import `Buffer` instead of reading the Node.js global

Parsing, encoding and decoding addresses no longer throws `ReferenceError: Buffer is not defined` in a browser bundle
that has no `Buffer` polyfill. The package now depends on `buffer`, which bundlers use in the browser. Node.js keeps
using its built-in module, so nothing changes there.
