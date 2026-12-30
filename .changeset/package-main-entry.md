---
'@midnightntwrk/wallet-sdk-indexer-client': patch
'@midnightntwrk/wallet-sdk-node-client': patch
---

fix(indexer-client,node-client): add the `main` entry that every other SDK package has

Both packages offered only an `import` condition in `exports`. React Native's bundler stops seeing an import once Babel
has rewritten `export * as`, matches no condition, and falls back to `main`; without one, bundling an app that uses the
SDK failed. `main` names the same file as `exports`, so other bundlers and Node resolve the packages as before.
