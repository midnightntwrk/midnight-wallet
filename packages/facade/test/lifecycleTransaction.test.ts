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

import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import * as ledgerV10 from '@midnightntwrk/ledger-v10';
import * as ledgerV9 from '@midnightntwrk/ledger-v9';
import { NetworkId, ProtocolVersion, WalletTransaction } from '@midnightntwrk/wallet-sdk-abstractions';
import { Lifecycle, TransactionTraits } from '@midnightntwrk/wallet-sdk-capabilities/transactionLifecycle';
import { DateTime, Either, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { type LifecycleEntry, lifecycleEntriesOf } from '../src/index.js';
import {
  erasedOf,
  type LifecycleTx,
  lifecycleTransactionTraits,
  lifecycleTxOf,
  mergedLifecycleTxs,
} from '../src/transaction.js';

const FORKS = ProtocolVersion.NativeForkSchedule;
const NETWORK_ID = NetworkId.NetworkId.Undeployed;
const TTL = new Date('2030-01-01T01:00:00.000Z');
const CREATED_AT = DateTime.unsafeMake('2030-01-01T00:00:00.000Z');

const traits = lifecycleTransactionTraits(FORKS);

/** The parts of a ledger transaction this file reads, the same on every ledger. */
type Balanced = {
  identifiers(): string[];
  serialize(): Uint8Array;
  eraseProofs(): { serialize(): Uint8Array };
  readonly intents: ReadonlyMap<number, { readonly ttl: Date; intentHash(segment: number): string }> | undefined;
};

/** An unproven transaction spending one unshielded coin, built on ledger-v8. */
const v8Balanced = (spentFrom: string): ledgerV8.UnprovenTransaction => {
  const intent = ledgerV8.Intent.new(TTL);
  intent.fallibleUnshieldedOffer = ledgerV8.UnshieldedOffer.new(
    [
      {
        value: 1n,
        owner: ledgerV8.signatureVerifyingKey(ledgerV8.sampleSigningKey()),
        type: ledgerV8.nativeToken().raw,
        intentHash: spentFrom,
        outputNo: 0,
      },
    ],
    [{ value: 1n, owner: ledgerV8.sampleUserAddress(), type: ledgerV8.nativeToken().raw }],
    [],
  );
  return ledgerV8.Transaction.fromParts(NETWORK_ID, undefined, undefined, intent);
};

/** The same transaction, built on ledger-v9. */
const v9Balanced = (spentFrom: string): ledgerV9.UnprovenTransaction => {
  const intent = ledgerV9.Intent.new(TTL);
  intent.fallibleUnshieldedOffer = ledgerV9.UnshieldedOffer.new(
    [
      {
        value: 1n,
        owner: ledgerV9.signatureVerifyingKey(ledgerV9.sampleSigningKey()),
        type: ledgerV9.nativeToken().raw,
        intentHash: spentFrom,
        outputNo: 0,
      },
    ],
    [{ value: 1n, owner: ledgerV9.sampleUserAddress(), type: ledgerV9.nativeToken().raw }],
    [],
  );
  return ledgerV9.Transaction.fromParts(NETWORK_ID, undefined, undefined, intent);
};

/** The same transaction, built on ledger-v10. */
const v10Balanced = (spentFrom: string): ledgerV10.UnprovenTransaction => {
  const intent = ledgerV10.Intent.new(TTL);
  intent.fallibleUnshieldedOffer = ledgerV10.UnshieldedOffer.new(
    [
      {
        value: 1n,
        owner: ledgerV10.signatureVerifyingKey(ledgerV10.sampleSigningKey()),
        type: ledgerV10.nativeToken().raw,
        intentHash: spentFrom,
        outputNo: 0,
      },
    ],
    [{ value: 1n, owner: ledgerV10.sampleUserAddress(), type: ledgerV10.nativeToken().raw }],
    [],
  );
  return ledgerV10.Transaction.fromParts(NETWORK_ID, undefined, undefined, intent);
};

const LEDGERS = [
  {
    ledger: 'ledger-v8',
    version: ProtocolVersion.MinSupportedVersion,
    epochStart: ProtocolVersion.MinSupportedVersion,
    spentFrom: ledgerV8.sampleIntentHash(),
    build: (spentFrom: string): Balanced => v8Balanced(spentFrom),
  },
  {
    ledger: 'ledger-v9',
    version: ProtocolVersion.ProtocolVersion(FORKS.v9 + 1n),
    epochStart: FORKS.v9,
    spentFrom: ledgerV9.sampleIntentHash(),
    build: (spentFrom: string): Balanced => v9Balanced(spentFrom),
  },
  {
    ledger: 'ledger-v10',
    version: ProtocolVersion.ProtocolVersion(FORKS.v10 + 1n),
    epochStart: FORKS.v10,
    spentFrom: ledgerV10.sampleIntentHash(),
    build: (spentFrom: string): Balanced => v10Balanced(spentFrom),
  },
] as const;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

const traitFor = (version: ProtocolVersion.ProtocolVersion) =>
  Option.getOrThrow(TransactionTraits.traitForVersion(traits, Option.some(version)));

describe.each(LEDGERS)(
  'A $ledger transaction held by its lifecycle record',
  ({ version, epochStart, spentFrom, build }) => {
    const balanced = build(spentFrom);
    const handle = WalletTransaction.adopt('Unproven', balanced, version);

    it('should hold a balanced transaction with its proofs erased, stamped with the version it was built for', () => {
      const held = erasedOf(handle, FORKS);

      expect(held.protocolVersion).toBe(version);
      expect(held.form).toBe('Erased');
      expect(hex(traitFor(version).serialize(held))).toBe(hex(balanced.eraseProofs().serialize()));
    });

    it('should read the identifiers, intent hashes, inputs and TTL off the erased form that the balanced one carries', () => {
      const trait = traitFor(version);
      const held = erasedOf(handle, FORKS);

      expect(trait.ids(held)).toStrictEqual(balanced.identifiers());
      expect(trait.firstId(held)).toBe(balanced.identifiers()[0]);
      expect(trait.intentHashes(held)).toStrictEqual(
        [...(balanced.intents?.entries() ?? [])].map(([segment, intent]) => intent.intentHash(segment)),
      );
      expect(trait.inputs(held)).toStrictEqual({ unshielded: [`${spentFrom}#0`] });
      expect(trait.ttl(held, CREATED_AT)).toStrictEqual(balanced.intents?.get(1)?.ttl);
    });

    // A simulated prover finalizes by erasing proofs, so bytes without proofs can be a finalized transaction: the form
    // the record held is stored beside the bytes and wins over what the bytes would suggest.
    it('should name the form it holds, and read erased bytes stored as finalized back as finalized', () => {
      const trait = traitFor(version);
      const finalizedWithoutProofs = { ...erasedOf(handle, FORKS), form: 'Finalized' as const };

      expect(trait.formOf?.(erasedOf(handle, FORKS))).toBe('Erased');
      expect(trait.formOf?.(finalizedWithoutProofs)).toBe('Finalized');
      expect(trait.deserialize(trait.serialize(finalizedWithoutProofs), 'Finalized').form).toBe('Finalized');
    });

    it('should read back the erased bytes it wrote, stamped with the first version of their epoch', () => {
      const trait = traitFor(version);
      const written = trait.serialize(erasedOf(handle, FORKS));

      const read = Either.try(() => trait.deserialize(written));

      expect(Either.isRight(read)).toBe(true);
      if (Either.isRight(read)) {
        expect(read.right.protocolVersion).toBe(epochStart);
        expect(read.right.form).toBe('Erased');
        expect(trait.isTx(read.right)).toBe(true);
        expect(hex(trait.serialize(read.right))).toBe(hex(written));
      }
    });

    it('should hold a finalized handle’s transaction as the handle carries it', () => {
      const erased = balanced.eraseProofs();
      const finalized = WalletTransaction.adopt('Finalized', erased, version);

      const held = lifecycleTxOf(finalized, FORKS);

      expect(held.protocolVersion).toBe(version);
      expect(held.transaction).toBe(erased);
      expect(held.form).toBe('Finalized');
    });

    // The store an application keeps and hands back is written and read with these traits, so the records the facade
    // makes must come back from it as the entries they were.
    it('should read back a stored store of the records the facade makes, as the entries they were', () => {
      const balancedTx = erasedOf(handle, FORKS);
      const finalizedTx = lifecycleTxOf(WalletTransaction.adopt('Finalized', balanced.eraseProofs(), version), FORKS);
      const recordOf = (
        held: LifecycleTx,
        state: Lifecycle.LifecycleState,
      ): Lifecycle.LifecycleRecord<LifecycleTx> => ({
        identifiers: balanced.identifiers(),
        intentHashes: traitFor(version).intentHashes(held),
        inputs: traitFor(version).inputs(held),
        ttl: TTL,
        protocolVersion: Option.some(version),
        tx: Option.some(held),
        createdAt: CREATED_AT,
        submittedAt: Option.none(),
        state,
      });
      const stored: Lifecycle.TransactionLifecycle<LifecycleTx> = {
        records: [
          recordOf(balancedTx, Lifecycle.LifecycleState.Balanced()),
          recordOf(balancedTx, Lifecycle.LifecycleState.Expired()),
          recordOf(finalizedTx, Lifecycle.LifecycleState.Finalized()),
          recordOf(finalizedTx, Lifecycle.LifecycleState.Submitted()),
        ],
      };
      const entryShape = (entries: readonly LifecycleEntry[]) =>
        entries.map((entry) => ({
          status: entry.status._tag,
          identifiers: entry.identifiers,
          authoredFor: entry.authoredFor,
          transaction: Option.map(entry.transaction, (tx) => [tx.stage, tx.protocolVersion]),
        }));

      const restored = Lifecycle.deserialize(Lifecycle.serialize(stored, traits), traits);

      expect(Either.map(restored, (lifecycle) => entryShape(lifecycleEntriesOf(lifecycle)))).toStrictEqual(
        Either.right(entryShape(lifecycleEntriesOf(stored))),
      );
      expect(entryShape(lifecycleEntriesOf(stored)).map((entry) => entry.transaction)).toStrictEqual([
        Option.none(),
        Option.none(),
        Option.some(['Finalized', version]),
        Option.some(['Finalized', version]),
      ]);
    });
  },
);

describe('The lifecycle traits of every epoch', () => {
  it('should each recognise only its own ledger’s transaction, so none reads bytes another ledger wrote', () => {
    const held = LEDGERS.map(({ version, spentFrom, build }) =>
      erasedOf(WalletTransaction.adopt('Unproven', build(spentFrom), version), FORKS),
    );

    expect(LEDGERS.map(({ version }) => held.map((tx) => traitFor(version).isTx(tx)))).toStrictEqual([
      [true, false, false],
      [false, true, false],
      [false, false, true],
    ]);
  });

  it('should refuse to hold a handle whose transaction is not of the ledger its stamp names', () => {
    const v9Bytes = WalletTransaction.adopt('Unproven', v9Balanced(ledgerV9.sampleIntentHash()), LEDGERS[2].version);

    expect(() => erasedOf(v9Bytes, FORKS)).toThrow(
      `A transaction stamped ${LEDGERS[2].version} does not belong to that version's ledger.`,
    );
  });
});

describe('The lifecycle traits of a schedule whose forks.v9 is the minimum supported version', () => {
  // A chain on ledger-v9 from genesis: there is no ledger-v8 epoch at all, and ledger-v9 answers from the minimum.
  const fromGenesis: ProtocolVersion.ForkSchedule = { v9: ProtocolVersion.MinSupportedVersion, v10: FORKS.v10 };
  const traitAt = (version: ProtocolVersion.ProtocolVersion) =>
    Option.getOrThrow(TransactionTraits.traitForVersion(lifecycleTransactionTraits(fromGenesis), Option.some(version)));
  const [v8, v9, v10] = LEDGERS;
  const heldAt = (ledger: (typeof LEDGERS)[number], version: ProtocolVersion.ProtocolVersion) =>
    erasedOf(WalletTransaction.adopt('Unproven', ledger.build(ledger.spentFrom), version), fromGenesis);

  it('should read ledger-v9 from the minimum, and ledger-v10 from forks.v10', () => {
    expect(traitAt(ProtocolVersion.MinSupportedVersion).isTx(heldAt(v9, ProtocolVersion.MinSupportedVersion))).toBe(
      true,
    );
    expect(traitAt(fromGenesis.v10).isTx(heldAt(v10, fromGenesis.v10))).toBe(true);
    expect(() => heldAt(v8, ProtocolVersion.MinSupportedVersion)).toThrow(
      `A transaction stamped ${ProtocolVersion.MinSupportedVersion} does not belong to that version's ledger.`,
    );
  });
});

describe('The transaction a recipe’s parts make once merged', () => {
  const [, v9, v10] = LEDGERS;
  const heldOf = (ledger: (typeof LEDGERS)[number], spentFrom: string) =>
    erasedOf(WalletTransaction.adopt('Unproven', ledger.build(spentFrom), ledger.version), FORKS);

  it('should merge ledger-v10 parts into one ledger-v10 transaction, stamped as its first part', () => {
    const intentFree = erasedOf(
      WalletTransaction.adopt('Unproven', ledgerV10.Transaction.fromParts(NETWORK_ID), v10.version),
      FORKS,
    );

    const merged = mergedLifecycleTxs([heldOf(v10, ledgerV10.sampleIntentHash()), intentFree]);

    expect(merged.protocolVersion).toBe(v10.version);
    expect(merged.transaction).toBeInstanceOf(ledgerV10.Transaction);
  });

  it('should refuse to merge a ledger-v9 part with a ledger-v10 one', () => {
    expect(() =>
      mergedLifecycleTxs([heldOf(v9, ledgerV9.sampleIntentHash()), heldOf(v10, ledgerV10.sampleIntentHash())]),
    ).toThrow('The parts of one recipe were built for different ledgers.');
  });
});

describe('The lifecycle traits of a schedule whose forks.v9 and forks.v10 coincide', () => {
  // Ledger-v9 reads nothing of such a chain: ledger-v8 runs up to the shared boundary and ledger-v10 from it, so a
  // ledger-v9 transaction is refused there rather than held.
  it.each([
    ['above the minimum', ProtocolVersion.ProtocolVersion(5_000n)],
    ['at the minimum', ProtocolVersion.MinSupportedVersion],
  ] as const)(
    'should hold a ledger-v10 transaction from the boundary, and refuse a ledger-v9 one, %s',
    (_where, at) => {
      const coinciding: ProtocolVersion.ForkSchedule = { v9: at, v10: at };
      const [, v9, v10] = LEDGERS;
      const heldAt = (ledger: (typeof LEDGERS)[number]) =>
        erasedOf(WalletTransaction.adopt('Unproven', ledger.build(ledger.spentFrom), at), coinciding);
      const trait = Option.getOrThrow(
        TransactionTraits.traitForVersion(lifecycleTransactionTraits(coinciding), Option.some(at)),
      );

      expect(trait.isTx(heldAt(v10))).toBe(true);
      expect(() => heldAt(v9)).toThrow(`A transaction stamped ${at} does not belong to that version's ledger.`);
    },
  );

  it('should hold a ledger-v8 transaction just below a boundary above the minimum', () => {
    const at = ProtocolVersion.ProtocolVersion(5_000n);
    const below = ProtocolVersion.ProtocolVersion(at - 1n);
    const coinciding: ProtocolVersion.ForkSchedule = { v9: at, v10: at };
    const [v8] = LEDGERS;
    const held = erasedOf(WalletTransaction.adopt('Unproven', v8.build(v8.spentFrom), below), coinciding);
    const trait = Option.getOrThrow(
      TransactionTraits.traitForVersion(lifecycleTransactionTraits(coinciding), Option.some(below)),
    );

    expect(trait.isTx(held)).toBe(true);
  });
});
