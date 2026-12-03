---
'@midnightntwrk/wallet-sdk-dust-wallet': minor
---

fix(dust-wallet): stop the projections Dust sync rescanning all Dust history for every nullifier it checks

The projections sync looked for spends of each Dust nullifier from block 0, every pass and every round, so a wallet
with many Dust generations on a network with a long Dust history could take longer to sync than its timeout allowed,
and each background pass took minutes. A pass now looks for spends of every nullifier it checks at the start (those the
wallet holds, those of pending Dust, and those of new generations) in one lookup from the block the wallet's last
projections pass reached, clamped to the chain tip the indexer reports. A generation past the tree that pass synced was
created after that block, so it cannot have been spent below it. A wallet no projections pass has synced, such as one
synced by events or a fresh one, still looks from block 0, because no earlier block is known to be safe. Spends of a
coin a spend created are looked for from the lowest block among the transactions the lookup that found that spend
returned.

`IndexerSyncService.subscribeDustNullifierTransactions` takes an optional fourth parameter, `fromBlock`, defaulting to
0; an implementation that ignores it stays correct, only slower.
