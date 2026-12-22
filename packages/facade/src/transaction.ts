/*
 * This file is part of MIDNIGHT-WALLET-SDK.
 * Copyright (C) Midnight Foundation
 * SPDX-License-Identifier: Apache-2.0
 * Licensed under the Apache License, Version 2.0 (the "License");
 * You may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 * http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { Array as Arr, DateTime, Duration, Either, HashSet, Option, pipe } from 'effect';
import { type TransactionTraits } from '@midnightntwrk/wallet-sdk-capabilities';
import {
  ProtocolVersion,
  WalletTransaction,
  type AnyTx,
  type FinalizedTx,
} from '@midnightntwrk/wallet-sdk-abstractions';
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';

/**
 * The key under which a transaction's history entry is stored.
 *
 * Prefer the ledger transaction hash — it's the canonical chain identifier and the value the indexer reports a
 * confirmed tx under. `transactionHash()` is only defined for proven + signed + bound transactions, though; it throws
 * for the other variants, notably the proof-erased transactions the simulator produces. In that case fall back to the
 * hex of the tx's bytes with its proofs erased, so a key is always available — unlike `identifiers[0]`, which is an
 * identifier, not a hash of the transaction.
 *
 * The fallback never uses an unproven transaction's own bytes: they carry the preimages its proofs are made from, which
 * can hold key material, and the key is stored. Erasing the proofs of a transaction already proof-erased leaves its
 * bytes as they were, so the simulator's transactions keep the key they always had.
 *
 * Both the submit (pending) and revert (rejected) sides route through this one function so they can never disagree on
 * the key. The fallback is deterministic: the same transaction object yields the same bytes every time, and the
 * auto-revert path reverts the very object it submitted, so the rejected entry lands on the pending entry in place.
 * (Serialization differs across lifecycle states, so this is only stable for a fixed tx — which is exactly the
 * submit→revert flow.)
 */
export const txHistoryHash = (tx: {
  transactionHash: () => unknown;
  eraseProofs: () => { serialize: () => Uint8Array };
}): string => {
  try {
    return String(tx.transactionHash());
  } catch {
    return Buffer.from(tx.eraseProofs().serialize()).toString('hex');
  }
};

/** How a coin is named wherever it is referred to without being carried: in a record, and in a release by id. */
export const coinIdsOf = (utxos: readonly { intentHash: string; outputNo: number }[]): readonly string[] =>
  utxos.map((utxo) => `${utxo.intentHash}#${utxo.outputNo}`);

type SpentCoins = { readonly inputs: readonly { readonly intentHash: string; readonly outputNo: number }[] };
type ShieldedOffer = { readonly inputs: readonly { readonly nullifier: string }[] };

/**
 * What a lifecycle record's facts are read off a finalized transaction; the same on ledger-v8 and ledger-v9, so both
 * traits share it.
 */
type FactsBearingTransaction = {
  readonly intents:
    | ReadonlyMap<
        number,
        {
          readonly ttl: Date;
          readonly dustActions?: { readonly spends: readonly unknown[] } | undefined;
          intentHash(segmentId: number): string;
          readonly guaranteedUnshieldedOffer: SpentCoins | undefined;
          readonly fallibleUnshieldedOffer: SpentCoins | undefined;
        }
      >
    | undefined;
  readonly guaranteedOffer: ShieldedOffer | undefined;
  readonly fallibleOffer: ReadonlyMap<number, ShieldedOffer> | undefined;
};

/**
 * The one TTL rule, closed over the ledger whose grace period it reads: a transaction can be included until the
 * earliest of its intent TTLs, or, when it spends Dust, carries shielded offers, or carries no intent at all, until the
 * Dust grace period after its creation if that comes first. The grace period is the wallet's own backstop rather than a
 * ledger rule; it is what lets a rewards or bridge claim, which has no intents and no offers and which the indexer
 * never reports a status for, leave the pending set at all.
 */
const ttlUnder =
  (dustGracePeriodSeconds: () => bigint) =>
  (tx: FactsBearingTransaction, createdAt: DateTime.Utc): Date => {
    const intents = [...(tx.intents?.values() ?? [])];
    const intentTTLs = Arr.filterMap(intents, (intent) => DateTime.make(intent.ttl));
    const spendsDust = intents.some((intent) => (intent.dustActions?.spends.length ?? 0) > 0);
    const hasShieldedOffers = tx.guaranteedOffer != null || (tx.fallibleOffer?.size ?? 0) > 0;
    const backstop = DateTime.addDuration(createdAt, Duration.seconds(Number(dustGracePeriodSeconds())));
    return DateTime.toDate(
      Arr.match(intentTTLs, {
        onEmpty: () => backstop,
        onNonEmpty: (ttls) => {
          const earliest = Arr.min(ttls, DateTime.Order);
          return spendsDust || hasShieldedOffers ? DateTime.min(earliest, backstop) : earliest;
        },
      }),
    );
  };

/** Each intent's hash, taken with the segment it sits in, as the ledger stamps it on the coins the intent creates. */
const intentHashesOf = (tx: FactsBearingTransaction): readonly string[] =>
  [...(tx.intents?.entries() ?? [])].map(([segment, intent]) => intent.intentHash(segment));

/** Every coin the transaction spends, whoever owns it; `shielded` only when it spends a shielded coin. */
const inputsOf = (tx: FactsBearingTransaction): TransactionTraits.Inputs => {
  const unshielded = coinIdsOf(
    [...(tx.intents?.values() ?? [])].flatMap((intent) => [
      ...(intent.guaranteedUnshieldedOffer?.inputs ?? []),
      ...(intent.fallibleUnshieldedOffer?.inputs ?? []),
    ]),
  );
  const shielded = [
    ...(tx.guaranteedOffer?.inputs ?? []),
    ...[...(tx.fallibleOffer?.values() ?? [])].flatMap((offer) => offer.inputs),
  ].map((input) => input.nullifier);
  return shielded.length === 0 ? { unshielded } : { unshielded, shielded };
};

const v10DustGracePeriod = (): bigint => ledgerV10.LedgerParameters.initialParameters().dust.dustGracePeriodSeconds;
const v9DustGracePeriod = (): bigint => ledgerV9.LedgerParameters.initialParameters().dust.dustGracePeriodSeconds;
const v8DustGracePeriod = (): bigint => ledgerV8.LedgerParameters.initialParameters().dust.dustGracePeriodSeconds;

export const v9FinalizedTransactionTrait: TransactionTraits.TransactionTrait<ledgerV9.FinalizedTransaction> = {
  areAllTxIdsIncluded(tx: ledgerV9.FinalizedTransaction, txIds: readonly string[]): boolean {
    const txIdsSet = HashSet.fromIterable(tx.identifiers());
    const expectedIdSet = HashSet.fromIterable(txIds);
    return HashSet.isSubset(txIdsSet, expectedIdSet);
  },
  deserialize(serialized: Uint8Array): ledgerV9.FinalizedTransaction {
    return ledgerV9.Transaction.deserialize('signature', 'proof', 'binding', serialized);
  },
  firstId(tx: ledgerV9.FinalizedTransaction): string {
    return tx.identifiers()[0];
  },
  intentHashes: intentHashesOf,
  inputs: inputsOf,
  ttl: ttlUnder(v9DustGracePeriod),
  ids(tx: ledgerV9.FinalizedTransaction): readonly string[] {
    return tx.identifiers();
  },
  isTx(tx: unknown): tx is ledgerV9.FinalizedTransaction {
    return tx instanceof ledgerV9.Transaction;
  },
  serialize(tx: ledgerV9.FinalizedTransaction): Uint8Array {
    return tx.serialize();
  },
};

/**
 * Ledger-v10's reading of a pending transaction.
 *
 * @remarks
 *   Structurally the same as ledger-v9's — identifiers, a TTL, bytes — against a different ledger version's classes. It
 *   is the classes that make this a separate trait: `instanceof` distinguishes them, each deserializer refuses the
 *   others' bytes, and a grace period is read off that version's own initial parameters.
 */
export const v10FinalizedTransactionTrait: TransactionTraits.TransactionTrait<ledgerV10.FinalizedTransaction> = {
  areAllTxIdsIncluded(tx, txIds) {
    return HashSet.isSubset(HashSet.fromIterable(tx.identifiers()), HashSet.fromIterable(txIds));
  },
  deserialize(serialized) {
    return ledgerV10.Transaction.deserialize('signature', 'proof', 'binding', serialized);
  },
  firstId(tx) {
    return tx.identifiers()[0];
  },
  intentHashes: intentHashesOf,
  inputs: inputsOf,
  ttl: ttlUnder(v10DustGracePeriod),
  ids(tx) {
    return tx.identifiers();
  },
  isTx(tx: unknown): tx is ledgerV10.FinalizedTransaction {
    return tx instanceof ledgerV10.Transaction;
  },
  serialize(tx) {
    return tx.serialize();
  },
};

/**
 * Ledger-v8's reading of a pending transaction.
 *
 * @remarks
 *   Structurally the same as ledger-v9's — identifiers, a TTL, bytes — against a different ledger version's classes. It
 *   is the classes that make this a separate trait: `instanceof` distinguishes them, each deserializer refuses the
 *   others' bytes, and a grace period is read off that version's own initial parameters.
 */
export const v8FinalizedTransactionTrait: TransactionTraits.TransactionTrait<ledgerV8.FinalizedTransaction> = {
  areAllTxIdsIncluded(tx, txIds) {
    return HashSet.isSubset(HashSet.fromIterable(tx.identifiers()), HashSet.fromIterable(txIds));
  },
  deserialize(serialized) {
    return ledgerV8.Transaction.deserialize('signature', 'proof', 'binding', serialized);
  },
  firstId(tx) {
    return tx.identifiers()[0];
  },
  intentHashes: intentHashesOf,
  inputs: inputsOf,
  ttl: ttlUnder(v8DustGracePeriod),
  ids(tx) {
    return tx.identifiers();
  },
  isTx(tx: unknown): tx is ledgerV8.FinalizedTransaction {
    return tx instanceof ledgerV8.Transaction;
  },
  serialize(tx) {
    return tx.serialize();
  },
};

/**
 * Lifts one ledger version's trait onto the handle the facade actually carries.
 *
 * @remarks
 *   The router has already chosen this trait by the version stamped on the handle, so unwrapping at the same epoch is a
 *   restatement of the choice rather than a second one — but it is where a handle that does not belong is refused
 *   rather than handed to a reader that would misread it. A handle it cannot read is reported as not being its
 *   transaction at all, which is precisely what `isTx` is for.
 * @param trait The ledger version's own reading of a transaction.
 * @param epoch The range of protocol versions that ledger version answers for.
 * @returns The same reading, in terms of handles.
 */
const overHandles = <T extends { serialize: () => Uint8Array }>(
  trait: TransactionTraits.TransactionTrait<T>,
  epoch: ProtocolVersion.ProtocolVersion.Range,
): TransactionTraits.TransactionTrait<FinalizedTx> => {
  const [stamp] = epoch;
  const carried = (handle: AnyTx): T => Either.getOrThrow(WalletTransaction.unwrapWithin<T>(handle, epoch));
  return {
    ids: (tx) => trait.ids(carried(tx)),
    firstId: (tx) => trait.firstId(carried(tx)),
    areAllTxIdsIncluded: (tx, txIds) => trait.areAllTxIdsIncluded(carried(tx), txIds),
    intentHashes: (tx) => trait.intentHashes(carried(tx)),
    inputs: (tx) => trait.inputs(carried(tx)),
    ttl: (tx, createdAt) => trait.ttl(carried(tx), createdAt),
    serialize: (tx) => trait.serialize(carried(tx)),
    deserialize: (serialized) => WalletTransaction.adopt('Finalized', trait.deserialize(serialized), stamp),
    isTx: (tx: unknown): tx is FinalizedTx =>
      WalletTransaction.is(tx) &&
      Either.match(WalletTransaction.unwrapWithin<unknown>(tx, epoch), {
        onLeft: () => false,
        onRight: (carried) => trait.isTx(carried),
      }),
  };
};

/** What reads one ledger version's transactions, given the range of protocol versions that ledger reads. */
type PerLedger<T> = Readonly<{
  v8: (epoch: ProtocolVersion.ProtocolVersion.Range) => T;
  v9: (epoch: ProtocolVersion.ProtocolVersion.Range) => T;
  v10: (epoch: ProtocolVersion.ProtocolVersion.Range) => T;
}>;

/**
 * A registry with one entry per ledger version, each over the epoch that ledger version reads under `forks`.
 *
 * @remarks
 *   An epoch that begins where the next one does is empty — ledger-v8's on a chain whose `forks.v9` is the minimum
 *   supported version, ledger-v9's on one whose `forks.v10` is at `forks.v9` — and gets no entry, the way the proving
 *   and validation registries leave it out. Ledger-v10's epoch runs from `forks.v10` and is never empty.
 */
const perEpoch = <T>(forks: ProtocolVersion.ForkSchedule, readers: PerLedger<T>): ProtocolVersion.Registry<T> =>
  Either.getOrThrow(
    ProtocolVersion.makeRegistry(
      [
        { ledger: readers.v8, start: ProtocolVersion.MinSupportedVersion, next: forks.v9 },
        { ledger: readers.v9, start: forks.v9, next: forks.v10 },
        { ledger: readers.v10, start: forks.v10, next: ProtocolVersion.MaxSupportedVersion },
      ]
        .filter(({ start, next }) => next > start)
        .map(({ ledger, start }) => {
          const range = ProtocolVersion.epochIn(start, forks);
          return { range, value: ledger(range) };
        }),
    ),
  );

/**
 * The traits pending transactions are read with, split where the chain hands over to each ledger version.
 *
 * @remarks
 *   One trait per ledger version, each reading the handle it is registered for and refusing the others'. That is what
 *   lets a transaction authored for one ledger version be recognised as stranded once the wallets cross to the next —
 *   its bytes can never be included afterwards — instead of waiting out a TTL for an inclusion that can never happen.
 * @example
 *   const traits = finalizedTransactionTraits(configuration.forks);
 *
 * @param forks Where each ledger version begins on the chain.
 * @returns The registry the pending transaction service reads with.
 */
export const finalizedTransactionTraits = (
  forks: ProtocolVersion.ForkSchedule,
): TransactionTraits.VersionedTransactionTrait<FinalizedTx> =>
  perEpoch(forks, {
    v8: (epoch) => overHandles(v8FinalizedTransactionTrait, epoch),
    v9: (epoch) => overHandles(v9FinalizedTransactionTrait, epoch),
    v10: (epoch) => overHandles(v10FinalizedTransactionTrait, epoch),
  });

type V8AnyTransaction = ledgerV8.Transaction<ledgerV8.SignatureEnabled, ledgerV8.Proofish, ledgerV8.Bindingish>;
type V9AnyTransaction = ledgerV9.Transaction<ledgerV9.SignatureEnabled, ledgerV9.Proofish, ledgerV9.Bindingish>;
type V10AnyTransaction = ledgerV10.Transaction<ledgerV10.SignatureEnabled, ledgerV10.Proofish, ledgerV10.Bindingish>;

/** A transaction of any ledger version the SDK runs, in any proof state. */
type AnyLedgerTransaction = V8AnyTransaction | V9AnyTransaction | V10AnyTransaction;

/**
 * A transaction as its lifecycle record holds it: the ledger transaction, in whatever proof state the record's state
 * calls for, stamped with the protocol version it was built for.
 */
export type LifecycleTx = Readonly<{
  protocolVersion: ProtocolVersion.ProtocolVersion;
  transaction: AnyLedgerTransaction;
  /**
   * Which form the record holds it in: `Erased`, the balanced transaction with its proofs erased, which is no finalized
   * transaction; or `Finalized`. Kept beside the bytes because a record that ends while only balanced must not be read
   * as holding a finalized one. Read back from stored bytes, proven bytes are `Finalized` and proof-erased ones
   * `Erased`, since a simulated prover's finalized transaction has the erased form too.
   */
  form: 'Erased' | 'Finalized';
}>;

const isV8Transaction = (tx: unknown): tx is V8AnyTransaction => tx instanceof ledgerV8.Transaction;
const isV9Transaction = (tx: unknown): tx is V9AnyTransaction => tx instanceof ledgerV9.Transaction;
const isV10Transaction = (tx: unknown): tx is V10AnyTransaction => tx instanceof ledgerV10.Transaction;

/** Whether a transaction is of the ledger version that reads `version` under `forks`. */
const isOfLedgerAt = (
  version: ProtocolVersion.ProtocolVersion,
  forks: ProtocolVersion.ForkSchedule,
): ((tx: unknown) => tx is AnyLedgerTransaction) =>
  version >= forks.v10 ? isV10Transaction : version >= forks.v9 ? isV9Transaction : isV8Transaction;

/** The ledger transaction `handle` carries, refused unless it is of the ledger the handle's version names. */
const carriedIn = (handle: AnyTx, forks: ProtocolVersion.ForkSchedule): AnyLedgerTransaction => {
  const carried = Either.getOrThrow(
    WalletTransaction.unwrapWithin<unknown>(handle, ProtocolVersion.epochIn(handle.protocolVersion, forks)),
  );
  return Option.getOrThrowWith(
    Option.liftPredicate(carried, isOfLedgerAt(handle.protocolVersion, forks)),
    () => new Error(`A transaction stamped ${handle.protocolVersion} does not belong to that version's ledger.`),
  );
};

/**
 * The balanced transaction `handle` carries, with its proofs erased: identifiers, intent hashes and inputs survive
 * erasure, so the record still matches the transaction once it is proven and bound.
 *
 * @example
 *   const held = erasedOf(balancedHandle, configuration.forks);
 *
 * @param handle The balanced transaction, at any stage.
 * @param forks Where each ledger version begins on the chain, which says which ledger the handle's bytes are.
 * @returns The transaction as a balanced record holds it.
 */
export const erasedOf = (handle: AnyTx, forks: ProtocolVersion.ForkSchedule): LifecycleTx => ({
  protocolVersion: handle.protocolVersion,
  transaction: carriedIn(handle, forks).eraseProofs(),
  form: 'Erased',
});

/**
 * The finalized transaction `handle` carries, as it is.
 *
 * @example
 *   const held = lifecycleTxOf(finalizedHandle, configuration.forks);
 *
 * @param handle The finalized transaction.
 * @param forks Where each ledger version begins on the chain, which says which ledger the handle's bytes are.
 * @returns The transaction as a finalized or submitted record holds it.
 */
export const lifecycleTxOf = (handle: FinalizedTx, forks: ProtocolVersion.ForkSchedule): LifecycleTx => ({
  protocolVersion: handle.protocolVersion,
  transaction: carriedIn(handle, forks),
  form: 'Finalized',
});

/**
 * The handle for a transaction a finalized or submitted record holds: the record keeps its bytes as they were
 * finalized, and its stamp beside them.
 *
 * @example
 *   const tx = finalizedOf(record.tx);
 *
 * @param held The transaction as the record holds it.
 * @returns The finalized handle it was recorded from.
 */
export const finalizedOf = (held: LifecycleTx): FinalizedTx =>
  WalletTransaction.adopt('Finalized', held.transaction, held.protocolVersion);

type LedgerTransaction = FactsBearingTransaction & { identifiers(): string[]; serialize(): Uint8Array };

/**
 * One ledger's reading of a record's transaction, whatever its proof state. The bytes are read as proven first, then as
 * proof-erased; which of the two a record holds is its state's to say, never the bytes', because a simulated prover
 * finalizes a transaction by erasing its proofs.
 */
const lifecycleTraitOf = <T extends AnyLedgerTransaction & LedgerTransaction>(
  isOwn: (tx: unknown) => tx is T,
  readProven: (bytes: Uint8Array) => T,
  readErased: (bytes: Uint8Array) => T,
  dustGracePeriodSeconds: () => bigint,
  epoch: ProtocolVersion.ProtocolVersion.Range,
): TransactionTraits.TransactionTrait<LifecycleTx> => {
  const [stamp] = epoch;
  const own = (held: LifecycleTx): T =>
    Option.getOrThrowWith(
      Option.liftPredicate(held.transaction, isOwn),
      () => new Error(`A transaction stamped ${held.protocolVersion} was handed to another ledger's trait.`),
    );
  const ids = (held: LifecycleTx): readonly string[] => own(held).identifiers();
  return {
    ids,
    firstId: (held) => ids(held)[0],
    areAllTxIdsIncluded: (held, txIds) =>
      HashSet.isSubset(HashSet.fromIterable(ids(held)), HashSet.fromIterable(txIds)),
    intentHashes: (held) => intentHashesOf(own(held)),
    inputs: (held) => inputsOf(own(held)),
    ttl: (held, createdAt) => ttlUnder(dustGracePeriodSeconds)(own(held), createdAt),
    serialize: (held) => own(held).serialize(),
    formOf: (held) => held.form,
    // The stored form wins over what the bytes suggest: a finalized transaction may carry no proofs. Bytes stored
    // without a form, as a v1 store's were, are finalized when they carry proofs and erased when they do not.
    deserialize: (bytes, storedForm) =>
      pipe(
        Either.try(() => ({ transaction: readProven(bytes), form: 'Finalized' as const })),
        Either.orElse(() => Either.try(() => ({ transaction: readErased(bytes), form: 'Erased' as const }))),
        Either.map((read) => ({
          protocolVersion: stamp,
          transaction: read.transaction,
          form: storedForm === 'Finalized' || storedForm === 'Erased' ? storedForm : read.form,
        })),
        Either.getOrThrow,
      ),
    isTx: (held: unknown): held is LifecycleTx =>
      typeof held === 'object' && held !== null && 'transaction' in held && isOwn(held.transaction),
  };
};

const v8LifecycleTrait = (epoch: ProtocolVersion.ProtocolVersion.Range) =>
  lifecycleTraitOf(
    isV8Transaction,
    (bytes) => ledgerV8.Transaction.deserialize('signature', 'proof', 'binding', bytes),
    (bytes) => ledgerV8.Transaction.deserialize('signature', 'no-proof', 'no-binding', bytes),
    v8DustGracePeriod,
    epoch,
  );

const v9LifecycleTrait = (epoch: ProtocolVersion.ProtocolVersion.Range) =>
  lifecycleTraitOf(
    isV9Transaction,
    (bytes) => ledgerV9.Transaction.deserialize('signature', 'proof', 'binding', bytes),
    (bytes) => ledgerV9.Transaction.deserialize('signature', 'no-proof', 'no-binding', bytes),
    v9DustGracePeriod,
    epoch,
  );

const v10LifecycleTrait = (epoch: ProtocolVersion.ProtocolVersion.Range) =>
  lifecycleTraitOf(
    isV10Transaction,
    (bytes) => ledgerV10.Transaction.deserialize('signature', 'proof', 'binding', bytes),
    (bytes) => ledgerV10.Transaction.deserialize('signature', 'no-proof', 'no-binding', bytes),
    v10DustGracePeriod,
    epoch,
  );

/**
 * The traits lifecycle records are read with, split where the chain hands over to each ledger version: one per ledger,
 * each reading only its own ledger's transactions, as {@link finalizedTransactionTraits} does for handles.
 *
 * @example
 *   const traits = lifecycleTransactionTraits(configuration.forks);
 *
 * @param forks Where each ledger version begins on the chain.
 * @returns The registry the transaction lifecycle service reads with.
 */
export const lifecycleTransactionTraits = (
  forks: ProtocolVersion.ForkSchedule,
): TransactionTraits.VersionedTransactionTrait<LifecycleTx> =>
  perEpoch(forks, { v8: v8LifecycleTrait, v9: v9LifecycleTrait, v10: v10LifecycleTrait });

/**
 * The transaction a recipe's parts make once merged, each part held as a lifecycle record holds it. Parts of one recipe
 * are all built for one ledger, so a part of another is refused rather than merged.
 *
 * @example
 *   const whole = mergedLifecycleTxs(BalancingRecipe.getTransactions(recipe).map((part) => erasedOf(part, forks)));
 *
 * @param parts The parts, the first of which stamps the result.
 * @returns The merged transaction.
 */
export const mergedLifecycleTxs = (parts: Arr.NonEmptyReadonlyArray<LifecycleTx>): LifecycleTx =>
  Arr.reduce(Arr.tailNonEmpty(parts), Arr.headNonEmpty(parts), (merged, part) => ({
    ...merged,
    transaction: Option.getOrThrowWith(
      mergedOnOneLedger(merged.transaction, part.transaction),
      () => new Error('The parts of one recipe were built for different ledgers.'),
    ),
    // Merged with an erased part, the whole is no finalized transaction either.
    form: merged.form === 'Finalized' && part.form === 'Finalized' ? 'Finalized' : 'Erased',
  }));

const mergedOnOneLedger = (
  left: AnyLedgerTransaction,
  right: AnyLedgerTransaction,
): Option.Option<AnyLedgerTransaction> =>
  isV10Transaction(left) && isV10Transaction(right)
    ? Option.some(left.merge(right))
    : isV9Transaction(left) && isV9Transaction(right)
      ? Option.some(left.merge(right))
      : isV8Transaction(left) && isV8Transaction(right)
        ? Option.some(left.merge(right))
        : Option.none();
