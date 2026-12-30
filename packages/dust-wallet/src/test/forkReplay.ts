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

/**
 * The indexer's ledger-v9 replay of a dust timeline — test scaffolding only.
 *
 * @remarks
 *   After the hard fork the indexer replays the timeline: the history a wallet already synced is served again, this time
 *   as events of ledger-v9, numbered onwards from whatever event id it had reached. That is why a migrated dust wallet
 *   starts with no dust and simply syncs — it re-discovers its own dust from the replay rather than carrying it
 *   across.
 *
 *   **What the replay is here.** A ledger `Event` cannot cross a version boundary as-is: ledger-v8 frames its events
 *   `midnight:event[v9]:` and ledger-v9 frames them `midnight:event[v14]:`, and each refuses the other's header
 *   outright (`expected header tag 'midnight:event[v14]:', got 'midnight:event[v9]:'`). What ledger-v8 and ledger-v9
 *   _do_ agree on is everything after that header: the payload of a `dustInitialUtxo` event is byte-identical between
 *   them. So the replay is modelled by re-framing each ledger-v8 event under the ledger-v9 header — the same event,
 *   re-emitted by ledger-v9, which is precisely what an indexer replay is.
 *
 *   That agreement is not assumed. `forkSimulation.test.ts` opens by asserting it directly: a re-framed event applied by
 *   ledger-v9 produces the same dust — same nonces, same backing Night, same values, same Merkle indices, same tree
 *   roots — as the original applied by ledger-v8. If a future ledger release changes the dust event encoding, that
 *   assertion fails and this whole model is retired loudly rather than quietly modelling something false.
 *
 *   This is where dust does better than the shielded proof: shielded re-mints equivalent coins to reproduce equivalent
 *   commitments, and needs the real v8-to-v9 state translation to close the fidelity gap. Dust replays the same event
 *   bytes, so the ledger-v8 and V2 wallets are directly comparable without any translation at all.
 *
 *   **Two modelling choices are load-bearing and deliberate.**
 *
 *   - **The replay continues the ledger-v8 event numbering.** The indexer numbers its replay onwards from the id it had
 *       reached when the fork happened, never from zero, so the replay opens just past the boundary and a migrated
 *       wallet parks its cursor there and meets it head-on. Numbering the replay from one instead, while the migration
 *       parks, would put most of it behind the cursor and the wallet would come back holding only the tail of its own
 *       history. (The mirror image is not symmetric — a cursor behind the replay reads all of it anyway — so what
 *       separates parking from resetting is the migrated cursor itself, asserted where the migration produced it.)
 *   - **Every replayed event carries the ledger-v9 protocol version.** Tagging the whole replay inside the new variant's
 *       activation range is what keeps any of it from being deferred straight back to a variant that has already handed
 *       over.
 */

import { type ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { type WalletSyncSubscription as V1Item } from '../v1/Sync.js';
import { type WalletSyncSubscription as V2Item } from '../v2/SyncSchema.js';
import { type WalletSyncSubscription as V3Item } from '../v3/SyncSchema.js';

/** The serialization header ledger-v8 frames an `Event` with. */
const v8Header = 'midnight:event[v9]:';

/** The serialization header ledger-v9 frames an `Event` with. */
const v9Header = 'midnight:event[v14]:';

/** The serialization header ledger-v10 frames an `Event` with. */
const v10Header = 'midnight:event[v15]:';

const headerBytes = (header: string): readonly number[] => [...header].map((character) => character.charCodeAt(0));

const hasHeader = (bytes: Uint8Array, header: readonly number[]): boolean =>
  header.every((byte, index) => bytes[index] === byte);

/**
 * Re-frames a ledger-v8 event's bytes under ledger-v9's header.
 *
 * @remarks
 *   The whole of the modelling. Only the header is rewritten; the payload is passed through untouched, which is what
 *   makes the replayed event the _same_ event rather than an equivalent one.
 * @param bytes A serialized ledger-v8 `Event`.
 * @returns The same event, framed for ledger-v9.
 * @throws Error if `bytes` is not a ledger-v8 event — a harness that re-framed the wrong thing must not look like a
 *   fork that went wrong.
 */
export const reframeAsV9 = (bytes: Uint8Array): Uint8Array => {
  const from = headerBytes(v8Header);
  if (!hasHeader(bytes, from)) {
    throw new Error(`Not a ledger-v8 event: expected the header ${v8Header}`);
  }
  return Uint8Array.from([...headerBytes(v9Header), ...bytes.subarray(from.length)]);
};

/**
 * Re-frames a ledger-v9 event's bytes under ledger-v10's header.
 *
 * @remarks
 *   Not a replay: the v10 fork carries dust state across in place and re-emits nothing. This is how a V3 test holds the
 *   same dust event as ledger-v10 frames it, beside the ledger-v9 original, so it can tell the two apart by version
 *   alone. Only the header is rewritten, as in {@link reframeAsV9}.
 * @param bytes A serialized ledger-v9 `Event`.
 * @returns The same event, framed for ledger-v10.
 * @throws Error if `bytes` is not a ledger-v9 event.
 */
export const reframeAsV10 = (bytes: Uint8Array): Uint8Array => {
  const from = headerBytes(v9Header);
  if (!hasHeader(bytes, from)) {
    throw new Error(`Not a ledger-v9 event: expected the header ${v9Header}`);
  }
  return Uint8Array.from([...headerBytes(v10Header), ...bytes.subarray(from.length)]);
};

/**
 * One event on the indexer's wire: its id, its bytes, and the protocol version it was reported under.
 *
 * @remarks
 *   Bytes rather than an `Event` instance, because `replayEventsWithChanges` takes ownership of the events it is handed
 *   (wasm-bindgen moves them) — so every delivery deserializes its own instance. Held in the ledger-v8 encoding, and
 *   framed on the wire by the ledger that reported it ({@link ChainFraming}): the indexer serves an event's bytes as
 *   they were stored, so every subscription is handed the same item and a variant has to leave unread the ones another
 *   ledger framed.
 */
export type TimelineEvent = Readonly<{
  /** The indexer's event id. One id space, shared by the ledger-v8 timeline and the replay that continues it. */
  id: number;
  /** The event as ledger-v8 serialized it. */
  bytes: Uint8Array;
  /** The protocol version the indexer reported this event under. */
  protocolVersion: number;
}>;

/**
 * Numbers a run of events from `firstId`, all reported at `protocolVersion`.
 *
 * @param eventBytes Serialized ledger-v8 events, in chain order.
 * @param firstId The id of the first event — 1 for the ledger-v8 timeline, the boundary id for the replay continuing
 *   it.
 * @param protocolVersion The version every one of these events is reported under.
 * @returns The numbered run, in the order given.
 */
export const numberedFrom = (
  eventBytes: readonly Uint8Array[],
  firstId: number,
  protocolVersion: number,
): readonly TimelineEvent[] => eventBytes.map((bytes, offset) => ({ id: firstId + offset, bytes, protocolVersion }));

/**
 * The tip an item is reported against: the last id in the batch it arrives in.
 *
 * @remarks
 *   The indexer reports its own highest id alongside each event, and every batch this harness delivers runs to the tip
 *   the source has reached — the ledger-v8 timeline up to the boundary event, the replay up to its last event — so the
 *   batch's own last id _is_ that tip.
 */
const tipOf = (batch: readonly TimelineEvent[]): number => batch.at(-1)?.id ?? 0;

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** Which ledger framed an event the chain reported at a given protocol version. */
export type ChainFraming = (protocolVersion: number) => 'v8' | 'v9' | 'v10';

/**
 * The framing of a chain that crosses both forks: ledger-v8 below `forks.v9`, ledger-v9 from it, ledger-v10 from
 * `forks.v10`.
 *
 * @remarks
 *   Re-framing is all either fork changes about a dust event: the v9 fork's replay re-emits the same events under
 *   ledger-v9's header, and the v10 fork carries dust state across in place and re-emits nothing.
 * @param forks The chain's fork schedule.
 * @returns The framing.
 */
export const framingAcross =
  (forks: ProtocolVersion.ForkSchedule): ChainFraming =>
  (protocolVersion) =>
    BigInt(protocolVersion) >= forks.v10 ? 'v10' : BigInt(protocolVersion) >= forks.v9 ? 'v9' : 'v8';

/** The framing of a chain on ledger-v9 throughout, which a single-variant wallet's V2 variant reads all of. */
export const ledgerV9Throughout: ChainFraming = () => 'v9';

const framed = (event: TimelineEvent, framing: ChainFraming): Uint8Array => {
  const ledger = framing(event.protocolVersion);
  return ledger === 'v8'
    ? event.bytes
    : ledger === 'v9'
      ? reframeAsV9(event.bytes)
      : reframeAsV10(reframeAsV9(event.bytes));
};

/**
 * The batch as every variant's subscription sees it: each event framed by the ledger that reported it.
 *
 * @remarks
 *   Hex rather than an `Event` instance, because that is what the indexer serves and what the subscription carries:
 *   whether a ledger version can read a given item is decided by the capability that applies it, not here.
 * @param batch The events, held in the ledger-v8 encoding as every {@link TimelineEvent} is.
 * @param framing Which ledger framed each event, by the version the chain reported it at.
 * @returns The items, one per event, in the order given.
 */
export const asWireItems = (batch: readonly TimelineEvent[], framing: ChainFraming): V1Item[] & V2Item[] & V3Item[] => {
  const maxId = tipOf(batch);
  return batch.map((event) => ({
    id: event.id,
    maxId,
    protocolVersion: event.protocolVersion,
    raw: hexOf(framed(event, framing)),
  }));
};
