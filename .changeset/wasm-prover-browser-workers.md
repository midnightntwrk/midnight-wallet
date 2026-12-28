---
'@midnightntwrk/wallet-sdk-prover-client': patch
'@midnightntwrk/wallet-sdk-capabilities': minor
'@midnightntwrk/wallet-sdk': minor
---

fix(prover-client): prove in process in a browser app built with a bundler

An app built with Vite or webpack can now prove with `WasmProver`. Pass `startProofWorker` from
`@midnightntwrk/wallet-sdk-prover-client/browser`, re-exported from `@midnightntwrk/wallet-sdk/prover-client/browser`, as
`startWorker`:

```typescript
const provers = { v9: { kind: 'wasm', startWorker: startProofWorker } };
```

Only an app that imports it has its bundler build the proof workers. Without it, a production build leaves them out, and
proving fails with an error that says what to add.

Three faults that stopped proofs in a browser are fixed:

- A request sent before the worker's WebAssembly had loaded was lost, and the proof waited for its ten-minute deadline.
  The worker now says when it is listening, and the request is sent then.
- The proofs of a transaction ran together, and the four that a shielded transfer typically needs took more memory than
  Chrome allows a tab. Where there is a global `Worker`, as in a browser and in Bun, they now run one at a time, so a
  transaction with several proofs takes longer there. Node still runs them together.
- A proof that failed in its worker was not reported until the deadline. It is now refused at once with the reason.
