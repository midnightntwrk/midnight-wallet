---
'@midnightntwrk/wallet-sdk-address-format': patch
---

fix(address-format): replace the GPL-3.0 `@subsquid/scale-codec` with an in-house SCALE compact codec

`ScaleBigInt` now encodes and decodes with its own implementation, so the package no longer depends on
`@subsquid/scale-codec` or its GPL-3.0 dependencies. Its signatures and output are unchanged: `encode` produces the same
bytes for every value, and `decode` accepts and rejects the same inputs with the same error messages. `encode` still
rejects negative values and values of 2^536 or more, now with a plain `Error`
(`Value … is outside the SCALE compact range 0 ..= 2^536 - 1`) in place of the old assertion and 'too large' errors.
