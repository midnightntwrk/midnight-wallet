---
'@midnightntwrk/wallet-sdk-shielded': minor
'@midnightntwrk/wallet-sdk-dust-wallet': minor
---

feat(shielded-wallet,dust-wallet): never lose a tx-history entry to a failed lookup, a stop or an early snapshot

The shielded and Dust wallets now keep a backlog of the changes they have applied whose history entries are not written
yet. The update that applies a change adds it to the backlog; the wallet looks up the transaction, writes its entry, and
only then drops that one item, so a transaction whose changes arrive in more than one update keeps every section. The
backlog is saved with the wallet state, so every start, including after a restore, writes what is still on it, and it
is carried across the v9 fork. In both wallets a write still running at the v9 hand-over keeps going until it lands;
only stopping the wallet cuts one off, after a short grace (up to a second, which `stop()` may now wait), and leaves it
on the backlog. While the wallet runs, a write that fails in a way waiting can fix is tried again about once a minute.

What apps need to know:

- **New read-only `historyBacklog`** on `ShieldedWalletState` and `DustWalletState`, a list of `HistoryBacklogItem`
  (`{ hash, protocolVersion, section }`). Empty means the history has caught up with the wallet. A change whose
  lookup the indexer keeps refusing stays on it, so a list that never empties points at the error logged for its hash.
- **Save the wallet state before the transaction history.** Saved in that order, every entry the state no longer owes is
  in the history, and a restored wallet writes the rest. Saved the other way round, an entry written in between can be
  in neither.
- **New error `TransactionLookupRefusedError`** (`Wallet.TransactionLookupRefused`) from `getTransactionDetails`, for a
  lookup waiting cannot fix: a 4xx other than 429, a GraphQL error, an invalid indexer URL, or the simulator's "No
  transaction found". These used to fail as `TransactionHistoryError`; code that catches that tag to handle a refused
  lookup should catch the new one too. A refused change stays on the backlog and is tried again at the next start, or
  when the V2 variant takes over at the v9 fork.
- **Variant-level API** (the `./v1` and `./v2` entry points): `TransactionHistoryService.put` now takes the backlog
  item, `(item, metadata)`, and `getTransactionDetails` can fail with `TransactionLookupRefusedError`. These entry
  points are the low-level API most apps never call; the wallet and facade APIs they use are unchanged, which is why
  this is a minor release.
- The snapshot gains one optional top-level field, so the snapshot format version is unchanged and older builds keep it.
