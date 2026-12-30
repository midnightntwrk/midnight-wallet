---
'@midnightntwrk/wallet-sdk-address-format': patch
---

fix(address-format): decode shielded addresses to the right keys on React Native

On Hermes, the engine React Native runs on, a decoded shielded address gave its coin and encryption public keys as lists
of decimal numbers instead of hex strings, without an error. Other engines were not affected.
