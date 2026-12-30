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
// Comparing one wallet's dust against another's. Two suites need it — the projections-vs-events comparison on a
// ledger-v10 chain, and the hard-fork lane's crossing from event sync into projections sync — and a wallet that
// disagreed with its twin in only one of them would be a finding either suite could miss, so the comparison lives in
// one place rather than in each.
import { Buffer } from 'node:buffer';
import { ScaleBigInt } from '@midnightntwrk/wallet-sdk-address-format';
import { Array as Arr, Option, pipe } from 'effect';
import { type FacadeState } from '@midnightntwrk/wallet-sdk-facade';
import {
  type CoreWallet as V1DustCoreWallet,
  coreStateOf as v1DustCoreStateOf,
} from '@midnightntwrk/wallet-sdk-dust-wallet/v1';
import {
  type CoreWallet as V2DustCoreWallet,
  coreStateOf as v2DustCoreStateOf,
} from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import {
  type CoreWallet as V3DustCoreWallet,
  coreStateOf as v3DustCoreStateOf,
} from '@midnightntwrk/wallet-sdk-dust-wallet/v3';

/**
 * The dust state a facade emission carries is whichever variant produced it, so this reads the union rather than one
 * ledger's class by name. All three versions declare everything compared here.
 */
export type SyncedDustState = V1DustCoreWallet['state'] | V2DustCoreWallet['state'] | V3DustCoreWallet['state'];

/**
 * A dust wallet state's ledger-level dust state, read back by whichever variant produced it.
 *
 * @remarks
 *   The wallet state carries its core state sealed, because it is one ledger version's objects; comparing commitment
 *   trees is exactly the ledger-level detail that only the producing variant's subpath hands over.
 */
export const dustLocalStateOf = (dust: FacadeState['dust']): SyncedDustState =>
  pipe(
    v3DustCoreStateOf(dust),
    Option.orElse(() => v2DustCoreStateOf(dust)),
    Option.orElse(() => v1DustCoreStateOf(dust)),
    Option.getOrThrow,
  ).state;

/** One dust UTxO as its wallet's ledger version reports it. */
export type SyncedDustUtxo = SyncedDustState['utxos'][number];

/** JSON with bigints written out, so two structurally equal readings compare as strings. */
export const stringifyWithBigInts = (value: unknown): string =>
  JSON.stringify(value, (_, item: unknown) => (typeof item === 'bigint' ? item.toString() : item));

/** Set equality under a caller-supplied element equality: same length, and neither side has anything the other lacks. */
export const sameItems = <T>(
  left: readonly T[],
  right: readonly T[],
  equal: (leftItem: T, rightItem: T) => boolean,
): boolean =>
  left.length === right.length &&
  Arr.differenceWith<T>(equal)(left, right).length === 0 &&
  Arr.differenceWith<T>(equal)(right, left).length === 0;

/** A dust state's two tree roots, or a block's, in the indexer's hex encoding. */
export type EncodedDustTreeRoots = Readonly<{ commitment: string; generation: string }>;

const scaleCompactHex = (root: bigint | undefined): string =>
  root === undefined ? '' : Buffer.from(ScaleBigInt.encode(root)).toString('hex');

/**
 * A dust state's tree roots, SCALE-compact hex-encoded: the encoding the dust wallet uses to match its trees against a
 * block, and the one the indexer reports a block's roots in. A root the ledger does not give reads as the empty
 * string.
 */
export const encodedDustTreeRoots = (state: SyncedDustState): EncodedDustTreeRoots => ({
  commitment: scaleCompactHex(state.commitmentTreeRoot()),
  generation: scaleCompactHex(state.generatingTreeRoot()),
});

export const rootsEqual = (state1: SyncedDustState, state2: SyncedDustState): boolean =>
  state1.commitmentTreeRoot() === state2.commitmentTreeRoot() &&
  state1.generatingTreeRoot() === state2.generatingTreeRoot();

/** Two wallets hold the same dust, down to every field of every UTxO, and agree on both tree roots. */
export const dustStatesEqual = (state1: SyncedDustState, state2: SyncedDustState): boolean =>
  rootsEqual(state1, state2) &&
  sameItems(state1.utxos, state2.utxos, (utxo1, utxo2) => stringifyWithBigInts(utxo1) === stringifyWithBigInts(utxo2));

/**
 * What names a dust coin rather than where it sits.
 *
 * @remarks
 *   Across a hard fork the two things are not the same question. `backingNight`, `initialValue` and `ctime` are what the
 *   coin _is_ — they come from the Night that generates it and the moment generation began — while `mtIndex` and `seq`
 *   describe its position in a tree and its place in a spend chain, both of which a wallet learns from whichever source
 *   it syncs by. Comparing two wallets on the first three asks whether they hold the same dust; comparing them on all
 *   of it also asks whether they arrived by the same route, which is precisely what a crossing test must not require.
 */
export const dustCoinIdentity = (
  utxo: SyncedDustUtxo,
): Readonly<{ backingNight: string; initialValue: bigint; ctime: Date }> => ({
  backingNight: utxo.backingNight,
  initialValue: utxo.initialValue,
  ctime: utxo.ctime,
});

/**
 * Two wallets hold the same dust coins at `at`, whatever route each took to them.
 *
 * @remarks
 *   Both states are first put through the ledger's own expiry pass at `at`, because a wallet drops a coin that has
 *   decayed to nothing only when it runs that pass, and wallets run it at different moments: a wallet that syncs by
 *   events runs it when events arrive, one that syncs by projections on every pass. Without it, a coin worth nothing
 *   that one wallet has already dropped and the other still lists reads as a difference between them. Every coin with
 *   any value left at `at` still has to be held by both.
 */
export const sameDustCoins = (state1: SyncedDustState, state2: SyncedDustState, at: Date): boolean =>
  sameItems(
    state1.processTtls(at).utxos,
    state2.processTtls(at).utxos,
    (utxo1, utxo2) => stringifyWithBigInts(dustCoinIdentity(utxo1)) === stringifyWithBigInts(dustCoinIdentity(utxo2)),
  );
