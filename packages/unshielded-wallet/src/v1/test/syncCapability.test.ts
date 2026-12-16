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
//
// The per-message boundary rule. Unshielded sync is message-at-a-time, not batched: there is no prefix to apply and no
// suffix to defer, only the question "does this one transaction belong to this variant?". A transaction reported at or
// beyond the end of the variant's activation range is not applied AT ALL — no UTXO change, no `appliedId` bump, no
// transaction owed to the history — and only its version is recorded, which is what triggers the hand-over. Because the
// cursor did not move, the next variant re-fetches that same transaction and applies it exactly once.
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import { IndexerLiveness, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { EitherOps } from '@midnightntwrk/wallet-sdk-utilities';
import { Either, HashMap } from 'effect';
import { describe, expect, it } from 'vitest';
import { CoreWallet } from '../CoreWallet.js';
import { makeDefaultV1SerializationCapability } from '../Serialization.js';
import { makeDefaultSyncCapability } from '../Sync.js';
import { VersionSignalSyncUpdate } from '../SyncSchema.js';
import { UnshieldedState } from '../UnshieldedState.js';
import { fixtureOwner, fixtureProgress, fixtureTransaction, fixtureUtxo, recordingHistory } from './syncFixtures.js';
import { LATER_FIELD, laterFieldIn, storedByLaterRelease } from '../../test/laterReleaseField.js';
import { historyOwedBy, historyUpdateTrait } from '../HistoryDrain.js';

/** The running variant owns versions 0..6; 7 and above belong to whatever replaces it. */
const activeRange = ProtocolVersion.makeRange(ProtocolVersion.MinSupportedVersion, ProtocolVersion.ProtocolVersion(7n));

const owner = fixtureOwner();

const setup = () => {
  const history = recordingHistory();
  const capability = makeDefaultSyncCapability(
    { indexerClientConnection: { indexerHttpUrl: 'http://unused' } },
    () => ({
      transactionHistoryService: history.service,
    }),
  );
  return { capability, history };
};

/** What a wallet owes its transaction history. */
const owedOf = (wallet: CoreWallet) => historyOwedBy(wallet);

const emptyWallet = (protocolVersion: bigint = 0n, appliedId: bigint = 0n): CoreWallet =>
  CoreWallet.restore(
    UnshieldedState.empty(),
    owner,
    { appliedId, highestTransactionId: appliedId },
    ProtocolVersion.ProtocolVersion(protocolVersion),
    NetworkId.NetworkId.Undeployed,
  );

describe('unshielded sync capability at a variant boundary', () => {
  it('applies a transaction reported below the boundary and records its version', () => {
    const { capability } = setup();
    const created = fixtureUtxo(owner, 100n, 0);
    const update = fixtureTransaction({ id: 1, protocolVersion: 3, createdUtxos: [created] });

    const result = capability.applyUpdate(emptyWallet(), update, activeRange).pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(result.state.availableUtxos)).toBe(1);
    expect(result.progress.appliedId).toBe(1n);
    expect(result.protocolVersion).toBe(3n);
    expect(owedOf(result)).toEqual([update]);
  });

  it('re-annotates on a version bump that stays inside the range', () => {
    const { capability } = setup();
    const created = fixtureUtxo(owner, 50n, 1);

    const result = capability
      .applyUpdate(
        emptyWallet(3n, 1n),
        fixtureTransaction({ id: 2, protocolVersion: 5, createdUtxos: [created] }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(result.state.availableUtxos)).toBe(1);
    expect(result.progress.appliedId).toBe(2n);
    expect(result.protocolVersion).toBe(5n);
    expect(owedOf(result).map((owed) => owed.transaction.hash)).toEqual(['hash-2']);
  });

  it('does not apply a transaction reported AT the boundary — only its version is recorded', () => {
    const { capability, history } = setup();
    const alreadyHeld = fixtureUtxo(owner, 100n, 0);
    const alreadyOwed = fixtureTransaction({ id: 1, protocolVersion: 3, createdUtxos: [alreadyHeld] });
    const before = {
      ...CoreWallet.applyUpdate(emptyWallet(3n, 1n), {
        createdUtxos: [alreadyHeld],
        spentUtxos: [],
        status: 'SUCCESS',
      }).pipe(EitherOps.getOrThrowLeft),
      historyBacklog: HistoryBacklog.fromEntries(historyUpdateTrait, [alreadyOwed]),
    };

    const boundaryTx = fixtureTransaction({
      id: 2,
      protocolVersion: 7,
      createdUtxos: [fixtureUtxo(owner, 999n, 5)],
    });

    const result = capability.applyUpdate(before, boundaryTx, activeRange).pipe(EitherOps.getOrThrowLeft);

    // No UTXO change: the wallet still holds exactly what it held, and nothing of the boundary transaction.
    expect(HashMap.size(result.state.availableUtxos)).toBe(1);
    expect([...HashMap.values(result.state.availableUtxos)].map((u) => u.utxo.value)).toEqual([100n]);
    // No cursor movement: this is what makes the next variant re-fetch the same transaction.
    expect(result.progress.appliedId).toBe(1n);
    // Nothing more owed to the transaction history, and nothing written: the next variant owes it once it applies it.
    // What the wallet already owed stays owed, for the next variant to write.
    expect(owedOf(result)).toEqual([alreadyOwed]);
    expect(history.puts()).toEqual([]);
    // The version IS recorded — it is the migration signal.
    expect(result.protocolVersion).toBe(7n);
  });

  it('does not apply a transaction reported BEYOND the boundary', () => {
    const { capability, history } = setup();

    const result = capability
      .applyUpdate(
        emptyWallet(3n, 1n),
        fixtureTransaction({ id: 2, protocolVersion: 9, createdUtxos: [fixtureUtxo(owner, 5n, 2)] }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(result.state.availableUtxos)).toBe(0);
    expect(result.progress.appliedId).toBe(1n);
    expect(owedOf(result)).toEqual([]);
    expect(history.puts()).toEqual([]);
    expect(result.protocolVersion).toBe(9n);
  });

  it('does not apply a SPEND reported at the boundary — the spent UTXO stays available', () => {
    const { capability } = setup();
    const held = fixtureUtxo(owner, 100n, 0);
    const before = CoreWallet.applyUpdate(emptyWallet(3n, 1n), {
      createdUtxos: [held],
      spentUtxos: [],
      status: 'SUCCESS',
    }).pipe(EitherOps.getOrThrowLeft);

    const result = capability
      .applyUpdate(before, fixtureTransaction({ id: 2, protocolVersion: 7, spentUtxos: [held] }), activeRange)
      .pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(result.state.availableUtxos)).toBe(1);
    expect(result.progress.appliedId).toBe(1n);
    expect(owedOf(result)).toEqual([]);
  });

  it('does not apply a FAILED transaction reported at the boundary either', () => {
    const { capability } = setup();

    const result = capability
      .applyUpdate(
        emptyWallet(3n, 1n),
        fixtureTransaction({
          id: 2,
          protocolVersion: 7,
          createdUtxos: [fixtureUtxo(owner, 5n, 2)],
          status: 'FAILURE',
        }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

    expect(result.progress.appliedId).toBe(1n);
    expect(owedOf(result)).toEqual([]);
    expect(result.protocolVersion).toBe(7n);
  });

  it('applies a failed transaction reported below the boundary and records its version', () => {
    const { capability } = setup();

    const result = capability
      .applyUpdate(
        emptyWallet(0n, 0n),
        fixtureTransaction({
          id: 1,
          protocolVersion: 4,
          createdUtxos: [fixtureUtxo(owner, 5n, 2)],
          status: 'FAILURE',
        }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

    expect(result.progress.appliedId).toBe(1n);
    expect(result.protocolVersion).toBe(4n);
  });

  it('never lowers the recorded version', () => {
    const { capability } = setup();

    const result = capability
      .applyUpdate(
        emptyWallet(5n, 1n),
        fixtureTransaction({ id: 2, protocolVersion: 2, createdUtxos: [fixtureUtxo(owner, 7n, 3)] }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

    // Applied — 2 is inside the range — but the recorded version does not go backwards.
    expect(result.progress.appliedId).toBe(2n);
    expect(HashMap.size(result.state.availableUtxos)).toBe(1);
    expect(result.protocolVersion).toBe(5n);
  });

  it('progress messages never touch the recorded version', () => {
    const { capability } = setup();

    // Even one reporting a chain past the boundary. Annotating here would be an ungated hand-over: the version would be
    // recorded without anything having checked that the 41 transactions below the frame's tip have been applied.
    const result = capability
      .applyUpdate(emptyWallet(3n, 1n), fixtureProgress(42, 9), activeRange)
      .pipe(EitherOps.getOrThrowLeft);

    expect(result.progress.highestTransactionId).toBe(42n);
    expect(result.progress.isConnected).toBe(true);
    expect(result.progress.appliedId).toBe(1n);
    expect(result.protocolVersion).toBe(3n);
  });

  it('a progress message on a wallet at the range floor still records nothing', () => {
    const { capability } = setup();

    const result = capability
      .applyUpdate(emptyWallet(0n, 0n), fixtureProgress(7, 9), activeRange)
      .pipe(EitherOps.getOrThrowLeft);

    expect(result.protocolVersion).toBe(0n);
  });
});

describe('unshielded sync capability owing the history of what it applies', () => {
  it('should owe each transaction it applies exactly as delivered, failed ones included, oldest first, in the state it folds it into, and write none itself, so no state holds a transaction it neither wrote nor owes', () => {
    const { capability, history } = setup();
    const paid = fixtureTransaction({ id: 1, protocolVersion: 3, createdUtxos: [fixtureUtxo(owner, 100n, 0)] });
    const failed = fixtureTransaction({
      id: 2,
      protocolVersion: 3,
      createdUtxos: [fixtureUtxo(owner, 5n, 1)],
      status: 'FAILURE',
    });

    const afterPaid = capability.applyUpdate(emptyWallet(), paid, activeRange).pipe(EitherOps.getOrThrowLeft);
    const afterProgress = capability
      .applyUpdate(afterPaid, fixtureProgress(5, 3), activeRange)
      .pipe(EitherOps.getOrThrowLeft);
    const afterFailed = capability.applyUpdate(afterProgress, failed, activeRange).pipe(EitherOps.getOrThrowLeft);

    expect(
      [afterPaid, afterProgress, afterFailed].map((wallet) => [wallet.progress.appliedId, owedOf(wallet)]),
    ).toEqual([
      [1n, [paid]],
      [1n, [paid]],
      [2n, [paid, failed]],
    ]);
    expect(history.puts()).toEqual([]);
  });
});

// The per-message ORDERING rule, and what it is worth. A wallet is served a strictly increasing but SPARSE subsequence
// of the indexer's global transaction id — the ids that touch its own address — so the only question it can ask of a
// delivery is "is this past my cursor?"; contiguity is unknowable and must never be demanded. Below the cursor is a
// source replaying history this wallet has already folded, and folding it twice corrupts the UTXO set. Equal to the
// cursor is the resume boundary answered inclusively, which has to be a harmless no-op. And the case the audit found —
// a spend arriving ahead of the create it consumes — is caught a layer down, by `UnshieldedState` refusing to fold a
// spend of a UTXO it has never seen; because that rejection happens before the cursor moves, the retry re-fetches the
// pair and applies it in order.
describe('unshielded sync capability ordering', () => {
  it('rejects a transaction whose id is below the applied cursor', () => {
    const { capability, history } = setup();

    const failure = capability.applyUpdate(
      emptyWallet(0n, 5n),
      fixtureTransaction({ id: 3, protocolVersion: 1, createdUtxos: [fixtureUtxo(owner, 100n, 0)] }),
      activeRange,
    );

    expect(Either.isLeft(failure)).toBe(true);
    if (Either.isLeft(failure)) {
      expect(failure.left._tag).toBe('Wallet.OutOfOrderSyncUpdate');
      if (failure.left._tag === 'Wallet.OutOfOrderSyncUpdate') {
        expect(failure.left.expected).toBe(5n);
        expect(failure.left.received).toBe(3n);
      }
    }
    // Nothing of a replayed transaction is recorded, not even in the transaction history.
    expect(history.puts()).toHaveLength(0);
  });

  it('treats a transaction whose id equals the applied cursor as a re-delivery', () => {
    const { capability, history } = setup();
    const created = fixtureUtxo(owner, 100n, 0);
    const update = fixtureTransaction({ id: 1, protocolVersion: 3, createdUtxos: [created] });

    const applied = capability.applyUpdate(emptyWallet(), update, activeRange).pipe(EitherOps.getOrThrowLeft);

    expect(applied.progress.appliedId).toBe(1n);
    expect(owedOf(applied)).toEqual([update]);

    const redelivered = capability
      .applyUpdate(applied, fixtureTransaction({ id: 1, protocolVersion: 3, createdUtxos: [created] }), activeRange)
      .pipe(EitherOps.getOrThrowLeft);

    // A no-op in the strongest sense: the very same wallet comes back out.
    expect(redelivered).toBe(applied);
    expect(redelivered.progress.appliedId).toBe(1n);
    expect(HashMap.size(redelivered.state.availableUtxos)).toBe(1);
    // And the transaction is neither owed a second time nor written.
    expect(owedOf(redelivered)).toEqual([update]);
    expect(history.puts()).toEqual([]);
  });

  it('does not let a spend delivered ahead of its create leave the UTXO available', () => {
    const { capability } = setup();
    const u = fixtureUtxo(owner, 100n, 0);
    const wallet = emptyWallet();

    // The audit scenario: the source delivers the spend first.
    const failure = capability.applyUpdate(
      wallet,
      fixtureTransaction({ id: 2, protocolVersion: 3, spentUtxos: [u] }),
      activeRange,
    );

    expect(Either.isLeft(failure)).toBe(true);
    if (Either.isLeft(failure)) {
      expect(failure.left._tag).toBe('Wallet.ApplyTransaction');
    }
    // The cursor did not move and no UTXO appeared, so the retry re-fetches from the same place.
    expect(wallet.progress.appliedId).toBe(0n);
    expect(HashMap.size(wallet.state.availableUtxos)).toBe(0);

    // Re-fetched in order, the same two transactions settle to a spent UTXO.
    const afterCreate = capability
      .applyUpdate(wallet, fixtureTransaction({ id: 1, protocolVersion: 3, createdUtxos: [u] }), activeRange)
      .pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(afterCreate.state.availableUtxos)).toBe(1);

    const afterSpend = capability
      .applyUpdate(afterCreate, fixtureTransaction({ id: 2, protocolVersion: 3, spentUtxos: [u] }), activeRange)
      .pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(afterSpend.state.availableUtxos)).toBe(0);
    expect(afterSpend.progress.appliedId).toBe(2n);
  });
});

describe('unshielded sync capability completeness on a quiet address', () => {
  // The source reports this address's highest transaction id on a progress message of its own, on a timer that backs
  // off while the address is idle, and from a short-lived cache. A transaction is delivered as soon as it is indexed, so
  // the progress message that would name it can arrive minutes later — or a stale one can arrive after it.
  const caughtUp = (capability: ReturnType<typeof setup>['capability'], appliedId: number): CoreWallet =>
    [
      { type: 'IndexerLiveness' as const, verdict: IndexerLiveness.Skipped({ reason: 'no-node-configured' }) },
      fixtureProgress(appliedId, 3),
    ].reduce(
      (wallet, update) => capability.applyUpdate(wallet, update, activeRange).pipe(EitherOps.getOrThrowLeft),
      emptyWallet(3n, BigInt(appliedId)),
    );

  const applyNewTransaction = (capability: ReturnType<typeof setup>['capability'], wallet: CoreWallet): CoreWallet =>
    capability
      .applyUpdate(
        wallet,
        fixtureTransaction({ id: 9, protocolVersion: 3, createdUtxos: [fixtureUtxo(owner, 100n, 0)] }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

  it('should report a caught-up wallet complete once it applies a new transaction, because a delivered transaction proves the address reaches at least that far', () => {
    const { capability } = setup();
    const before = caughtUp(capability, 1);
    expect(before.progress.isStrictlyComplete()).toBe(true);

    const result = applyNewTransaction(capability, before);

    expect(result.progress.appliedId).toBe(9n);
    expect(result.progress.highestTransactionId).toBe(9n);
    expect(result.progress.isStrictlyComplete()).toBe(true);
  });

  it('should stay complete when a progress message older than an applied transaction arrives after it, so a stale tip cannot pull the wallet back', () => {
    const { capability } = setup();
    const applied = applyNewTransaction(capability, caughtUp(capability, 1));

    const result = capability.applyUpdate(applied, fixtureProgress(1, 3), activeRange).pipe(EitherOps.getOrThrowLeft);

    expect(result.progress.highestTransactionId).toBe(9n);
    expect(result.progress.isStrictlyComplete()).toBe(true);
  });

  it('should report incomplete when progress names a transaction beyond the applied one, so a real gap still holds the wallet back', () => {
    const { capability } = setup();
    const applied = applyNewTransaction(capability, caughtUp(capability, 1));

    const result = capability.applyUpdate(applied, fixtureProgress(12, 3), activeRange).pipe(EitherOps.getOrThrowLeft);

    expect(result.progress.highestTransactionId).toBe(12n);
    expect(result.progress.isStrictlyComplete()).toBe(false);
  });

  it('should leave the tip where it is for a transaction beyond the variant boundary, because the hand-over still owes it', () => {
    const { capability } = setup();

    const result = capability
      .applyUpdate(caughtUp(capability, 1), fixtureTransaction({ id: 9, protocolVersion: 7 }), activeRange)
      .pipe(EitherOps.getOrThrowLeft);

    expect(result.progress.appliedId).toBe(1n);
    expect(result.progress.highestTransactionId).toBe(1n);
  });
});

/**
 * An application may save the snapshot after any update, so a field it was read with — one a later release stored, and
 * this build does not declare — has to survive every update, not only a bare read and write. Each update rebuilds the
 * wallet; one that rebuilds it from the fields it knows writes the next save without that field.
 */
describe('a restored wallet keeps a snapshot field this build does not know through a sync update', () => {
  const serialization = makeDefaultV1SerializationCapability();
  /** An expiry no real clock has reached, so the sweep on a caught-up update never releases a booking dated here. */
  const FAR_FUTURE = new Date('2999-01-01T00:00:00.000Z');

  /** Saves `wallet` with the field added, as a later release would have stored it, and loads it again. */
  const restoredCarrying = (wallet: CoreWallet): CoreWallet =>
    EitherOps.getOrThrowLeft(serialization.deserialize(storedByLaterRelease(serialization.serialize(wallet))));
  const writtenBack = (wallet: CoreWallet): unknown => laterFieldIn(serialization.serialize(wallet));

  it('should write the field back after an update that applies a transaction, so a later release reading the snapshot still finds it', () => {
    const { capability } = setup();

    const synced = capability
      .applyUpdate(
        restoredCarrying(emptyWallet()),
        fixtureTransaction({ id: 1, protocolVersion: 3, createdUtxos: [fixtureUtxo(owner, 100n, 0)] }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(synced.state.availableUtxos)).toBe(1);
    expect(writtenBack(synced)).toStrictEqual(LATER_FIELD);
  });

  it('should write the field back after an update that reports a failed transaction, so a later release reading the snapshot still finds it', () => {
    const { capability } = setup();
    const held = fixtureUtxo(owner, 100n, 0);
    const booked = CoreWallet.applyUpdate(emptyWallet(), {
      createdUtxos: [held],
      spentUtxos: [],
      status: 'SUCCESS',
    }).pipe(
      Either.flatMap((wallet) =>
        Either.map(UnshieldedState.spend(wallet.state, held, FAR_FUTURE), (state) =>
          CoreWallet.withState(wallet, state),
        ),
      ),
      EitherOps.getOrThrowLeft,
    );
    const restored = restoredCarrying(booked);
    expect(HashMap.size(restored.state.pendingUtxos)).toBe(1);
    expect(HashMap.size(restored.state.availableUtxos)).toBe(0);

    const synced = capability
      .applyUpdate(
        restored,
        fixtureTransaction({ id: 1, protocolVersion: 3, spentUtxos: [held], status: 'FAILURE' }),
        activeRange,
      )
      .pipe(EitherOps.getOrThrowLeft);

    expect(HashMap.size(synced.state.pendingUtxos)).toBe(0);
    expect(HashMap.size(synced.state.availableUtxos)).toBe(1);
    expect(writtenBack(synced)).toStrictEqual(LATER_FIELD);
  });

  it.each([
    {
      name: 'a liveness verdict',
      update: {
        type: 'IndexerLiveness' as const,
        verdict: IndexerLiveness.InSync({ indexerHeight: 1_000n, finalizedHeight: 1_000n }),
      },
      applied: (wallet: CoreWallet): boolean => IndexerLiveness.isInSync(wallet.progress.indexerLiveness),
    },
    {
      name: 'a version signal',
      update: VersionSignalSyncUpdate.create(5, 0),
      applied: (wallet: CoreWallet): boolean => wallet.protocolVersion === ProtocolVersion.ProtocolVersion(5n),
    },
  ])(
    'should write the field back after $name, so a later release reading the snapshot still finds it',
    ({ update, applied }) => {
      const { capability } = setup();
      const restored = restoredCarrying(emptyWallet(3n));
      expect(applied(restored)).toBe(false);

      const synced = capability.applyUpdate(restored, update, activeRange).pipe(EitherOps.getOrThrowLeft);

      expect(applied(synced)).toBe(true);
      expect(writtenBack(synced)).toStrictEqual(LATER_FIELD);
    },
  );
});
