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
import { HistoryBacklog } from '@midnightntwrk/wallet-sdk-capabilities';
import * as ledger from '@midnightntwrk/ledger-v8';
import { NetworkId, SnapshotFormat } from '@midnightntwrk/wallet-sdk-abstractions';
import { Array as Arr, pipe } from 'effect';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { makeDefaultV1SerializationCapability } from '../Serialization.js';
import { Either } from 'effect';
import { CoreWallet } from '../CoreWallet.js';
import { EitherOps } from '@midnightntwrk/wallet-sdk-utilities';
import { historyOwedBy, historyChangeTrait } from '../HistoryDrain.js';

const minutes = (mins: number) => 1_000 * 60 * mins;
vi.setConfig({ testTimeout: minutes(1) });

const tokenTypeArbitrary = (maxSize: number) => {
  const number = fc.nat(maxSize);
  const types = Array(number).map(() => ledger.sampleRawTokenType());
  const tokenTypeArbitrary = fc.constantFrom(...types);

  const nativeTokenTypeArbitrary = fc.constant(ledger.shieldedToken().raw);
  return fc.oneof({ weight: 1, arbitrary: nativeTokenTypeArbitrary }, { weight: 1, arbitrary: tokenTypeArbitrary });
};
const secretKeysArbitrary: fc.Arbitrary<ledger.ZswapSecretKeys> = fc
  .uint8Array({ minLength: 32, maxLength: 32 })
  .map((seed) => ledger.ZswapSecretKeys.fromSeed(seed));

type OutputPreimage = { coin: ledger.ShieldedCoinInfo; recipient: ledger.ZswapSecretKeys };
const outputPreimageArbitrary = (
  keysArbitrary: fc.Arbitrary<ledger.ZswapSecretKeys>,
  tokenTypeArbitrary: fc.Arbitrary<ledger.RawTokenType>,
): fc.Arbitrary<OutputPreimage> => {
  return fc.record({
    coin: fc.record({
      type: tokenTypeArbitrary,
      value: fc.nat().map(BigInt),
      nonce: fc.uint8Array({ minLength: 32, maxLength: 32 }).map((bytes) => Buffer.from(bytes).toString('hex')),
    }),
    recipient: keysArbitrary,
  });
};
const transactionArbitrary = (
  outputPreimageArbitrary: fc.Arbitrary<OutputPreimage>,
  depth: number,
): fc.Arbitrary<{
  outputPreimages: OutputPreimage[];
  offer: ledger.ZswapOffer<ledger.PreProof>;
}> => {
  return fc.array(outputPreimageArbitrary, { maxLength: depth, minLength: 1 }).map((outputPreimages) => {
    return {
      outputPreimages,
      offer: pipe(
        outputPreimages,
        Arr.map((preimage) => {
          const output = ledger.ZswapOutput.new(
            preimage.coin,
            0,
            preimage.recipient.coinPublicKey,
            preimage.recipient.encryptionPublicKey,
          );
          return ledger.ZswapOffer.fromOutput(output, preimage.coin.type, preimage.coin.value);
        }),
        (arr) => arr.reduce((offerA, offerB) => offerA.merge(offerB)), // effect lacks equivalent "fold" definition for Array,
      ),
    };
  });
};
const walletArbitrary = (txDepth: number) => {
  return secretKeysArbitrary
    .chain((keys) => {
      return fc
        .array(transactionArbitrary(outputPreimageArbitrary(fc.constant(keys), tokenTypeArbitrary(3)), 5), {
          maxLength: txDepth,
        })
        .map((transactions) => ({ transactions, keys }));
    })
    .chain((acc) => {
      return fc.string().map((networkId) => ({ ...acc, networkId }));
    })
    .map(({ transactions, keys, networkId }) => {
      const state: ledger.ZswapLocalState = transactions.reduce(
        (state: ledger.ZswapLocalState, tx): ledger.ZswapLocalState => {
          return state.apply(keys, tx.offer);
        },
        new ledger.ZswapLocalState(),
      );
      const wallet = CoreWallet.init(state, keys, networkId);

      return {
        keys,
        transactions,
        wallet,
        networkId,
      };
    });
};

/** Two transactions the wallet has applied and not yet written to its history. */
const owedHistory = [
  {
    hash: 'c0a46613b653a5c6f14a369f3799cdb122a57c3ec83a9f1358717fa8a2221204',
    protocolVersion: 8,
    shielded: {
      receivedCoins: [{ type: ledger.shieldedToken().raw, nonce: 'aa'.repeat(32), value: 100n, mtIndex: 3n }],
      spentCoins: [],
    },
  },
  {
    hash: '9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7',
    protocolVersion: 8,
    shielded: {
      receivedCoins: [],
      spentCoins: [{ type: ledger.shieldedToken().raw, nonce: 'bb'.repeat(32), value: 2n ** 70n, mtIndex: 0n }],
    },
  },
];

describe('V1 Wallet serialization', () => {
  it.each([
    { seed: '0000000000000000000000000000000000000000000000000000000000000001' },
    { seed: '0000000000000000000000000000000000000000000000000000000000000002' },
    { seed: '0000000000000000000000000000000000000000000000000000000000000003' },
    { seed: '0000000000000000000000000000000000000000000000000000000000000004' },
  ])('maintains serialize ◦ deserialize == id property for an empty wallet', ({ seed }) => {
    const networkId = NetworkId.NetworkId.Undeployed;
    const capability = makeDefaultV1SerializationCapability();
    const keys = ledger.ZswapSecretKeys.fromSeed(Buffer.from(seed, 'hex'));
    const wallet = CoreWallet.initEmpty(keys, networkId);

    const firstIteration = capability.serialize(wallet);

    const restored = pipe(capability.deserialize(null, firstIteration), EitherOps.getOrThrowLeft);
    const secondIteration = capability.serialize(restored);

    expect(firstIteration).toEqual(secondIteration);
  });
  it('maintains serialize ◦ deserialize == id property', () => {
    const capability = makeDefaultV1SerializationCapability();
    fc.assert(
      fc.property(walletArbitrary(10), ({ wallet }) => {
        const firstIteration = capability.serialize(wallet);
        const restored = pipe(capability.deserialize(null, firstIteration), EitherOps.getOrThrowLeft);
        const secondIteration = capability.serialize(restored);

        //We can't meaningfully compare equality, so we compare the result of second serialization
        expect(firstIteration).toEqual(secondIteration);
      }),
      {
        numRuns: 10,
      },
    );
  });

  it('handles invalid JSON strings gracefully', () => {
    const capability = makeDefaultV1SerializationCapability();

    fc.assert(
      fc.property(fc.string(), (invalidJson) => {
        const result = capability.deserialize(null, invalidJson);

        expect(Either.isLeft(result)).toBe(true);
        if (Either.isLeft(result)) {
          expect(result.left).toBeInstanceOf(SnapshotFormat.SnapshotRestoreError);
        }
      }),
    );
  });

  it('handles random valid JSON strings gracefully', () => {
    const capability = makeDefaultV1SerializationCapability();

    fc.assert(
      fc.property(fc.json(), (randomJsonValue) => {
        const result = capability.deserialize(null, randomJsonValue);

        expect(Either.isLeft(result)).toBe(true);
        if (Either.isLeft(result)) {
          expect(result.left).toBeInstanceOf(SnapshotFormat.SnapshotRestoreError);
        }
      }),
    );
  });
});

describe('V1 shielded snapshot format version', () => {
  const capability = makeDefaultV1SerializationCapability();
  const keys = ledger.ZswapSecretKeys.fromSeed(
    Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex'),
  );
  const emptyWallet = () => CoreWallet.initEmpty(keys, NetworkId.NetworkId.Undeployed);

  /** A snapshot as written before the format version existed: today's fields, with no `version` among them. */
  const withoutVersion = (serialized: string): string => {
    const { version: _version, ...rest } = JSON.parse(serialized) as Record<string, unknown>;
    return JSON.stringify(rest);
  };

  it('should stamp the current format version into every snapshot it writes', () => {
    const written: unknown = JSON.parse(capability.serialize(emptyWallet()));

    expect(written).toMatchObject({ version: 'v1' });
  });

  it('should read a snapshot that carries no version as the first format', () => {
    const restored = capability.deserialize(null, withoutVersion(capability.serialize(emptyWallet())));

    expect(Either.isRight(restored)).toBe(true);
  });

  it('should refuse a snapshot whose version this build does not know', () => {
    const fromANewerSdk = JSON.stringify({
      ...(JSON.parse(capability.serialize(emptyWallet())) as Record<string, unknown>),
      version: 'v2',
    });

    const restored = capability.deserialize(null, fromANewerSdk);

    expect(Either.isLeft(restored)).toBe(true);
  });

  it('should name the surface and the version it found when it refuses a snapshot', () => {
    const fromANewerSdk = JSON.stringify({
      ...(JSON.parse(capability.serialize(emptyWallet())) as Record<string, unknown>),
      version: 'v2',
    });

    const restored = capability.deserialize(null, fromANewerSdk);
    const failure = Either.isLeft(restored) ? restored.left.message : 'the snapshot was restored';

    expect(failure).toContain(
      'Refusing a shielded snapshot written in format version "v2": this build reads v1 and does not downgrade.',
    );
  });
});

describe('V1 shielded snapshot carrying an embedded transaction history', () => {
  const capability = makeDefaultV1SerializationCapability();
  const keys = ledger.ZswapSecretKeys.fromSeed(
    Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex'),
  );
  const emptyWallet = () => CoreWallet.initEmpty(keys, NetworkId.NetworkId.Undeployed);

  /**
   * The shielded snapshot written by 1.0.0 embedded the transaction history as `txHistory`, a list of hex-encoded
   * proven ledger transactions, and carried no format version. The field was removed from the schema in #140, and
   * Effect Schema ignores keys it does not know — so a snapshot like this one restores without complaint today and the
   * history is dropped on the way through.
   */
  const withEmbeddedHistory = (txHistory: readonly string[]): string => {
    const { version: _version, ...rest } = JSON.parse(capability.serialize(emptyWallet())) as Record<string, unknown>;
    return JSON.stringify({ ...rest, txHistory });
  };

  const embedded = ['00aa11bb22cc', '33dd44ee55ff'];

  it('should write the embedded history back out exactly as it was read', () => {
    const restored = pipe(capability.deserialize(null, withEmbeddedHistory(embedded)), EitherOps.getOrThrowLeft);

    const rewritten: unknown = JSON.parse(capability.serialize(restored));

    expect(rewritten).toMatchObject({ txHistory: embedded });
  });

  it('should not invent the field for a snapshot that never carried one', () => {
    const restored = pipe(capability.deserialize(null, capability.serialize(emptyWallet())), EitherOps.getOrThrowLeft);

    const rewritten = JSON.parse(capability.serialize(restored)) as Record<string, unknown>;

    expect('txHistory' in rewritten).toBe(false);
  });
});

describe('V1 shielded snapshot carrying what the wallet recorded about each booking', () => {
  const capability = makeDefaultV1SerializationCapability();
  const keys = ledger.ZswapSecretKeys.fromSeed(
    Buffer.from('0000000000000000000000000000000000000000000000000000000000000002', 'hex'),
  );
  const emptyWallet = () => CoreWallet.initEmpty(keys, NetworkId.NetworkId.Undeployed);
  const seenAndTimed = '4c33283181a6b75c30e28d8178563763ddc61ac05a20b615bae6b70fab560a10';
  const timedOnly = '9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7';
  const bookings = {
    [seenAndTimed]: { seen: new Date('2026-10-08T12:00:00Z'), ttl: new Date('2026-10-08T12:10:00Z') },
    [timedOnly]: { ttl: new Date('2026-10-08T12:20:00Z') },
  };

  it('should restore when each booking was first seen and its TTL, so a restart neither extends nor shortens how long a coin stays locked', () => {
    const restored = pipe(
      capability.deserialize(null, capability.serialize({ ...emptyWallet(), bookings })),
      EitherOps.getOrThrowLeft,
    );

    expect(restored.bookings).toEqual(bookings);
  });

  it('should write no field for a wallet with nothing booked, so an idle wallet keeps the bytes it had', () => {
    const rewritten = JSON.parse(capability.serialize(emptyWallet())) as Record<string, unknown>;

    expect('bookings' in rewritten).toBe(false);
  });
});

describe('V1 shielded snapshot carrying what the wallet owes its transaction history', () => {
  const capability = makeDefaultV1SerializationCapability();
  const keys = ledger.ZswapSecretKeys.fromSeed(
    Buffer.from('0000000000000000000000000000000000000000000000000000000000000002', 'hex'),
  );
  const emptyWallet = () => CoreWallet.initEmpty(keys, NetworkId.NetworkId.Undeployed);
  const serializedOwing = () =>
    JSON.parse(
      capability.serialize({
        ...emptyWallet(),
        historyBacklog: HistoryBacklog.fromEntries(historyChangeTrait, owedHistory),
      }),
    ) as Record<string, unknown>;

  it('should restore every owed section, with its transaction, protocol version and coins, so a restart writes what the wallet had not written', () => {
    const restored = pipe(
      capability.deserialize(
        null,
        capability.serialize({
          ...emptyWallet(),
          historyBacklog: HistoryBacklog.fromEntries(historyChangeTrait, owedHistory),
        }),
      ),
      EitherOps.getOrThrowLeft,
    );

    expect(historyOwedBy(restored)).toEqual(owedHistory);
  });

  it('should write no field for a wallet that owes nothing, so its snapshot keeps the bytes it had', () => {
    const rewritten = JSON.parse(
      capability.serialize({ ...emptyWallet(), historyBacklog: HistoryBacklog.empty() }),
    ) as Record<string, unknown>;

    expect('historyBacklog' in rewritten).toBe(false);
    expect(capability.serialize({ ...emptyWallet(), historyBacklog: HistoryBacklog.empty() })).toEqual(
      capability.serialize(emptyWallet()),
    );
  });

  it('should read a snapshot without the field as a wallet that owes nothing', () => {
    const restored = pipe(capability.deserialize(null, capability.serialize(emptyWallet())), EitherOps.getOrThrowLeft);

    expect(historyOwedBy(restored)).toEqual([]);
  });

  it('should owe a transaction once when its snapshot records it twice, merging the later record into the place of the first, so it is written once', () => {
    const first = owedHistory[0];
    const spentLater = { type: ledger.shieldedToken().raw, nonce: 'cc'.repeat(32), value: 7n, mtIndex: 5n };
    const laterPartOfFirst = { ...first, shielded: { receivedCoins: [], spentCoins: [spentLater] } };
    // A wallet owes each transaction once, so a snapshot recording one twice was edited or damaged after it was
    // written: this one is a wallet's own snapshot with the later record appended to what it owes.
    const owingAsJson = (owed: readonly (typeof first)[]) =>
      JSON.parse(
        capability.serialize({
          ...emptyWallet(),
          historyBacklog: HistoryBacklog.fromEntries(historyChangeTrait, owed),
        }),
      ) as Record<string, unknown> & { historyBacklog: readonly unknown[] };
    const owingBoth = owingAsJson([first, owedHistory[1]]);
    const snapshot = JSON.stringify({
      ...owingBoth,
      historyBacklog: [...owingBoth.historyBacklog, ...owingAsJson([laterPartOfFirst]).historyBacklog],
    });
    // The premise: the snapshot itself holds both records, so only restoring it can merge them.
    expect((JSON.parse(snapshot) as { historyBacklog: readonly unknown[] }).historyBacklog).toHaveLength(3);

    const restored = pipe(capability.deserialize(null, snapshot), EitherOps.getOrThrowLeft);

    expect(historyOwedBy(restored)).toEqual([
      { ...first, shielded: { receivedCoins: first.shielded.receivedCoins, spentCoins: [spentLater] } },
      owedHistory[1],
    ]);
  });

  it('should refuse a snapshot whose owed history is malformed, rather than drop what it owes', () => {
    const malformed = JSON.stringify({ ...serializedOwing(), historyBacklog: [{ hash: 42 }] });

    expect(Either.isLeft(capability.deserialize(null, malformed))).toBe(true);
  });
});
