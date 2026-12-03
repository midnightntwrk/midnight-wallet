---
'@midnightntwrk/wallet-sdk-dust-wallet': patch
---

fix(dust-wallet): stop the projections Dust sync rescanning all Dust history for every nullifier it checks

The projections sync looked for spends of each Dust nullifier from block 0, every pass and every round, so a wallet
with many Dust generations on a network with a long Dust history could take longer to sync than its timeout allowed,
and each background pass took minutes. A pass now looks for spends of the nullifiers the wallet already holds from the
block its last projections pass reached, and for spends of a coin a spend created from the block of that spend. The
nullifiers of new generations, and those of a wallet no projections pass has synced, are still looked for from block
0, because no earlier block is known to be safe for them.

`IndexerSyncService.subscribeDustNullifierTransactions` takes an optional fourth parameter, `fromBlock`, defaulting to
0; an implementation that ignores it stays correct, only slower.
