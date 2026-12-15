// This file is part of MIDNIGHT-WALLET-SDK.
// Copyright (C) Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
// http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
import {
  IndexerLiveness,
  type NetworkId,
  ProtocolVersion,
  SnapshotFormat,
  WalletSeed,
} from '@midnightntwrk/wallet-sdk-abstractions';
import { Effect, HashMap } from 'effect';
import { CoreWallet } from './CoreWallet.js';
import { type SyncProgressData } from './SyncProgress.js';
import { createKeystore, PublicKey } from './KeyStore.js';
import { UnshieldedState, UtxoWithMeta } from './UnshieldedState.js';
import { type WalletError } from './WalletError.js';
import { type OwedHistoryUpdate } from '../SnapshotFormat.js';
import { withHistoryBacklog } from './HistoryDrain.js';
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';

/**
 * How this variant produces its first state from whatever came before it.
 *
 * @remarks
 *   The strategy is injected through the builder rather than hard-coded into the variant, because "whatever came before"
 *   is not one thing: an empty wallet at first start, a wallet of this same ledger version, or a wallet of the ledger
 *   version this one replaced. Those are different functions with different input types, and the runtime only ever
 *   needs one of them per registration — so which one is a build-time decision, expressed as a dictionary in the
 *   repository's usual dictionary-passing style.
 * @typeParam TPreviousState The state this migration consumes.
 */
export type StateMigration<TPreviousState> = {
  migrate: (previousState: TPreviousState) => Effect.Effect<CoreWallet, WalletError>;
};

export type EmptyWalletMigrationConfiguration = {
  networkId: NetworkId.NetworkId;
};

/**
 * The migration used when there is no previous wallet at all.
 *
 * @remarks
 *   It backs `WalletLike.startEmpty`, which builds a wallet before any key material exists. The resulting state has no
 *   UTXOs and a public key derived from a fixed placeholder seed; it is a scaffold to be replaced by a real start, not
 *   a wallet anybody can transact with. Preserved verbatim from the ledger-v8 implementation so that `startEmpty`
 *   behaves exactly as it did.
 * @example
 *   ```typescript
 *   const builder = new V2Builder().withDefaults().withMigration(makeEmptyWalletMigration({ networkId }));
 *   ```;
 *
 * @param configuration Supplies the network the scaffold state claims to be on.
 * @returns A migration from `null`.
 */
export const makeEmptyWalletMigration = (configuration: EmptyWalletMigrationConfiguration): StateMigration<null> => ({
  migrate: () => {
    const seed = WalletSeed.fromString('0000000000000000000000000000000000000000000000000000000000000001');
    return Effect.succeed(
      CoreWallet.init(PublicKey.fromKeyStore(createKeystore(seed, configuration.networkId)), configuration.networkId),
    );
  },
});

/**
 * The migration between two variants that share this ledger version.
 *
 * @remarks
 *   Both sides speak the same state type, so the carry is the identity. This is the right strategy for a protocol bump
 *   that does not change serialization.
 * @returns A migration from a {@link CoreWallet} of this ledger version.
 */
export const makeCarryOverMigration = (): StateMigration<CoreWallet> => ({
  migrate: (previousState) => Effect.succeed(previousState),
});

/**
 * The shape a wallet of the _previous_ ledger version must expose to be carried across a hard fork.
 *
 * @remarks
 *   Structural on purpose. The previous variant's `CoreWallet` is built on a different ledger module, and naming that
 *   module here would drag a second multi-megabyte WASM binary into this variant for the sake of a type. That is
 *   affordable precisely because unshielded state is public: UTXOs are plain records of value, owner, token type,
 *   intent hash and output number, with no ledger object anywhere in them.
 *
 *   The verifying key is the one place the two ledger versions genuinely disagree, and it is described here as the
 *   previous version has it — a bare hex string.
 */
export type PreviousLedgerWallet = Readonly<{
  state: {
    // Effect `HashMap`s, as the previous variant really holds them — not arrays. The distinction matters and is easy
    // to get wrong: iterating a `HashMap` yields `[key, value]` entries, so a type that merely said `Iterable<UtxoLike>`
    // would be satisfied by the real state and then silently carry across a list of malformed pairs. `HashMap` is an
    // Effect type, not a ledger one, so naming it here keeps this description version-agnostic.
    readonly availableUtxos: HashMap.HashMap<string, UtxoLike>;
    readonly pendingUtxos: HashMap.HashMap<string, BookingLike>;
  };
  publicKey: {
    readonly publicKey: string;
    readonly addressHex: string;
    readonly address: string;
  };
  networkId: string;
  protocolVersion: bigint;
  progress: SyncProgressData;
  /** The transactions the previous wallet applied and had not yet written to its history, when it owed any. */
  historyBacklog?: HistoryBacklog.HistoryBacklog<OwedHistoryUpdate>;
  /** The snapshot fields the previous wallet was restored with and did not declare, when it carried any. */
  unknownFields?: SnapshotFormat.UnknownFields;
}>;

/** A UTXO of the previous ledger version, as plain data. */
export type UtxoLike = {
  readonly utxo: {
    readonly value: bigint;
    readonly owner: string;
    readonly type: string;
    readonly intentHash: string;
    readonly outputNo: number;
  };
  readonly meta: {
    readonly ctime: Date;
    readonly registeredForDustGeneration: boolean;
  };
};

/**
 * A booking of the previous ledger version, as plain data: the reserved UTXO, and whatever else the previous variant
 * keeps beside it.
 *
 * @remarks
 *   Only the UTXO is described, because only the UTXO crosses. The booking's expiry and its restored flag describe a
 *   reservation for a transaction that cannot land on this side of the boundary, and the migration releases every
 *   booking rather than carrying it (see {@link makeCrossLedgerMigration}), so nothing here reads them.
 */
export type BookingLike = {
  readonly utxo: UtxoLike;
};

/**
 * The migration across a ledger-version boundary: a structural carry of everything the wallet holds, all of it
 * spendable.
 *
 * @remarks
 *   Kept symmetric with the ledger-v9 tree so the seam has the same shape on both sides, though nothing precedes
 *   ledger-v8 in this SDK: here the carry is purely structural, with no key widening to perform, because this ledger
 *   version's verifying keys are already bare hex strings.
 *
 *   This is where unshielded parts company with shielded and dust. Those two start the new variant on a **fresh, empty**
 *   state and let the indexer's ledger-v9 replay hand their coins back, because their coins are shielded: re-deriving
 *   them means decrypting events with secret keys that migration, by design, never receives. Unshielded has no such
 *   problem. Its UTXOs are public ledger data that the wallet holds as plain records, so they can simply be rebuilt on
 *   the other side — no replay to wait for, no keys required, and no window in which the wallet reports a zero balance
 *   it does not have.
 *
 *   So every UTXO crosses, field for field, along with the address, the network, and the protocol version that triggered
 *   the hand-over. **Bookings do not.** A UTXO the previous variant had reserved for a transaction still in flight is
 *   restored as _available_, and the new state crosses with nothing pending, because the transaction that reserved it
 *   cannot exist on this side: the transaction codec moves at a ledger-version boundary, so a transaction built by the
 *   previous ledger version can never be included past it. A booking exists only to stop a UTXO being spent twice while
 *   its transaction might still land, and past the boundary it never can — its reason expires at the boundary itself.
 *   Carrying one over would lock those funds for the wallet's lifetime instead: nothing on this side can un-book them,
 *   because the transaction that would identify them is unreadable to this ledger version, and the booking outlives
 *   serialization.
 *
 *   Releasing is **exact** here rather than merely eventually consistent. The hand-over fires only once the previous
 *   variant has applied the complete timeline below the boundary: a transaction the source reports at or beyond it is
 *   left entirely unapplied and only annotates the version, so everything before it is already folded in, and the
 *   version signal a quiet chain hands over on is recorded only when the wallet is caught up on its own transaction
 *   ids. A transaction that did land has therefore already confirmed by the time this runs — clearing its own bookings
 *   as it was applied — and whatever is still booked belongs to a transaction that never will land. Even if an
 *   unapplied event from below the boundary were somehow to reach the new variant afterwards, the release stays safe
 *   rather than merely lucky: {@link UnshieldedState.applyUpdate} removes a confirmed spend from **both** maps, so a
 *   released-then-confirmed UTXO leaves the available set exactly as if it had never been released.
 *
 *   The one transformation is the verifying key, which gains the scheme tag that ledger-v9 requires and ledger-v8 had no
 *   room for — the same widening the deserializer already performs on legacy snapshots, which is where the `schnorr`
 *   default comes from: ledger-v8 had exactly one signature scheme, so a key that reaches here can only have been a
 *   schnorr key.
 *
 *   Sync progress is carried **unchanged** — parked, not rewound and not advanced. The boundary transaction was observed
 *   and annotated but deliberately never applied, so the cursor still points just before it; the new variant re-fetches
 *   it from there and applies it exactly once. Rewinding to zero would re-apply history the wallet already holds;
 *   advancing past it would lose the boundary transaction outright. The liveness verdict crosses only if it blocks
 *   completion: a `Behind` or `WrongNetwork` the previous variant proved about the shared indexer stays in force until
 *   this variant's first successful poll; anything else restarts at `Unknown`.
 *
 *   The transaction history the previous wallet still owes crosses with it, each transaction exactly as that wallet's
 *   sync delivered it, and this variant writes it. It is the only way those transactions reach the history: because the
 *   cursor crosses, this variant never re-fetches a transaction the previous one applied.
 * @returns A migration from a previous-ledger-version wallet.
 */
export const makeCrossLedgerMigration = (): StateMigration<PreviousLedgerWallet> => ({
  migrate: (previousState) =>
    Effect.succeed(
      // Snapshot fields neither variant declares cross with the wallet, so its first save on this side writes them.
      SnapshotFormat.withUnknownFields(
        withHistoryBacklog(
          CoreWallet.updateProgress(
            CoreWallet.restore(
              UnshieldedState.restore(
                [
                  ...Array.from(HashMap.values(previousState.state.availableUtxos), carryUtxo),
                  ...Array.from(HashMap.values(previousState.state.pendingUtxos), (booking) => carryUtxo(booking.utxo)),
                ],
                [],
              ),
              {
                publicKey: previousState.publicKey.publicKey,
                addressHex: previousState.publicKey.addressHex,
                address: previousState.publicKey.address,
              },
              {
                appliedId: previousState.progress.appliedId,
                highestTransactionId: previousState.progress.highestTransactionId,
              },
              ProtocolVersion.ProtocolVersion(previousState.protocolVersion),
              previousState.networkId,
            ),
            { indexerLiveness: carriedVerdict(previousState.progress.indexerLiveness) },
          ),
          previousState.historyBacklog ?? HistoryBacklog.empty<OwedHistoryUpdate>(),
        ),
        previousState.unknownFields ?? {},
      ),
    ),
});

/**
 * The liveness verdict the migrated wallet starts from: the previous variant's, if it blocks completion.
 *
 * @remarks
 *   The wallet polls one indexer and one node whichever variant is running, so a verdict is about the chain, not about
 *   the ledger version. A failed poll keeps `Behind` and `WrongNetwork` so that a node outage cannot release a caller
 *   waiting on an indexer already proven stale; the hand-over carries exactly those two, so it cannot become the one
 *   failed poll that does. Every other verdict restarts at `Unknown`, which blocks completion just the same until the
 *   new variant's first successful poll, so nothing vouches for a feed this variant has not checked.
 */
const carriedVerdict = (verdict: IndexerLiveness.IndexerLiveness): IndexerLiveness.IndexerLiveness =>
  IndexerLiveness.isBehind(verdict) || IndexerLiveness.isWrongNetwork(verdict) ? verdict : IndexerLiveness.Unknown();

/**
 * Rebuilds a previous-version UTXO as one of this version's, field for field — save one.
 *
 * @remarks
 *   `registeredForDustGeneration` crosses as `false` rather than as whatever the previous version reported, because the
 *   fork wipes the ledger's Dust generation state outright and its chain-side replay restores generation for
 *   cNIGHT-backed Night only. The node's own fork test states the consequence for everything else: "the fork wipes dust
 *   state ... the registration funds itself from the retroactive DUST its now-generationless NIGHT accrued"
 *   (`util/toolkit/tests/hardfork_e2e.rs`, step 5c).
 *
 *   The crossing is the only place the wallet's copy of the flag can be brought in line. The indexer reports it as of the
 *   current Dust epoch at read time, so a fresh sync after the v9 fork reads `false` — but it never re-emits a UTxO the
 *   wallet already synced on ledger-v8 with `true`, and there is no ledger-v9 event that would revise it. Flipping it
 *   here is what makes a carried UTxO say what the indexer would say of it today.
 *
 *   Known limitation: cNIGHT-backed Night _is_ restored chain-side, and reads `false` here until a later sync-time update
 *   says otherwise. It fails closed — a registration built over it claims a fee allowance the ledger does not grant and
 *   is refused rather than mis-submitted.
 */
const carryUtxo = (carried: UtxoLike): UtxoWithMeta =>
  new UtxoWithMeta({
    utxo: {
      value: carried.utxo.value,
      owner: carried.utxo.owner,
      type: carried.utxo.type,
      intentHash: carried.utxo.intentHash,
      outputNo: carried.utxo.outputNo,
    },
    meta: {
      ctime: carried.meta.ctime,
      registeredForDustGeneration: false,
    },
  });
