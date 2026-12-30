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

import * as ledger from '@midnightntwrk/ledger-v10';
import {
  Array as Arr,
  Clock,
  Duration,
  Effect,
  Either,
  identity,
  Option,
  ParseResult,
  pipe,
  Schedule,
  Schema,
  type Scope,
  Sink,
  Stream,
} from 'effect';
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { CoreWallet } from './CoreWallet.js';
import { V10 } from '@midnightntwrk/wallet-sdk-capabilities/simulation';
import { BlockHash, ZswapEventTip, ZswapEvents } from '@midnightntwrk/wallet-sdk-indexer-client';
import {
  ConnectionHelper,
  HttpQueryClient,
  WsSubscriptionClient,
} from '@midnightntwrk/wallet-sdk-indexer-client/effect';
import { OutOfOrderSyncUpdateError, SyncWalletError, type WalletError } from './WalletError.js';
import { WsURL } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { type TransactionHistoryService } from './TransactionHistory.js';
import { EitherOps } from '@midnightntwrk/wallet-sdk-utilities';
import { type BatchUpdatesConfig, type IndexerClientConnection } from '../types/ShieldedWalletTypes.js';

export interface SyncService<TState, TStartAux, TUpdate> {
  updates: (state: TState, auxData: TStartAux) => Stream.Stream<TUpdate, WalletError, Scope.Scope>;
}

export type ChangesResult = {
  readonly changes: ledger.ZswapStateChanges[];
  readonly protocolVersion: number;
};

export interface SyncCapability<TState, TUpdate, TResult> {
  /**
   * Folds a sync update into the wallet state.
   *
   * @param state The state to fold into.
   * @param update The update to apply.
   * @param activeRange The half-open protocol version range the running variant owns. Anything the source reports at or
   *   beyond its end belongs to a later variant and must be left unapplied for that variant to fetch.
   */
  applyUpdate: (
    state: TState,
    update: TUpdate,
    activeRange: ProtocolVersion.ProtocolVersion.Range,
  ) => [TState, TResult];
}

/** The result of splitting a batch of version-tagged items at a variant's activation boundary. */
export type BoundarySplit<T> = {
  /** The leading items this variant owns, in source order. */
  readonly applied: readonly T[];
  /** The trailing items belonging to a later protocol version, left for the next variant to re-fetch. */
  readonly deferred: readonly T[];
  /**
   * The protocol version to record on the state: the first deferred item's version when there is one — that is the
   * signal that triggers migration — otherwise the last applied item's version. `None` for an empty batch.
   */
  readonly observedVersion: Option.Option<ProtocolVersion.ProtocolVersion>;
};

/**
 * Splits a batch of version-tagged items at the end of a variant's activation range.
 *
 * @remarks
 *   The split is positional, not a filter: everything from the first out-of-range item onwards is deferred, even if a
 *   later item reports an in-range version again. A batch is a contiguous slice of one timeline, so applying past a
 *   boundary and then resuming behind it would leave a hole no cursor can describe.
 *
 *   This is the one place the boundary rule lives; both the indexer capability (per event) and the simulator capability
 *   (per block) go through it, so they cannot drift apart.
 * @param items The batch, in source order.
 * @param versionOf Reads the protocol version an item was reported at.
 * @param activeRange The variant's half-open activation range.
 * @returns The applied/deferred split and the version to record.
 */
export const splitAtVersionBoundary = <T>(
  items: readonly T[],
  versionOf: (item: T) => number,
  activeRange: ProtocolVersion.ProtocolVersion.Range,
): BoundarySplit<T> => {
  const [, end] = activeRange;
  const boundary = items.findIndex((item) => BigInt(versionOf(item)) >= end);
  const [applied, deferred] =
    boundary < 0 ? [items, [] as readonly T[]] : [items.slice(0, boundary), items.slice(boundary)];
  const signalling = deferred.at(0) ?? applied.at(-1);

  return {
    applied,
    deferred,
    observedVersion:
      signalling === undefined
        ? Option.none()
        : Option.some(ProtocolVersion.ProtocolVersion(BigInt(versionOf(signalling)))),
  };
};

/**
 * Checks that freshly delivered events arrive in strictly ascending id order.
 *
 * @remarks
 *   Order is all that can be checked, never contiguity: zswap events share one id sequence with dust and contract events
 *   in the indexer, so gaps in a zswap stream are normal. A skipped commitment-inserting event is caught by the
 *   ledger's own insertion check instead. An empty batch is trivially ordered.
 * @param fresh The events left after the cursor filter, in source order.
 * @param appliedIndex The highest event id already applied; the first fresh id must exceed it.
 * @returns The batch unchanged, or the first id that fails to exceed its predecessor as an
 *   {@link OutOfOrderSyncUpdateError}.
 */
const expectAscending = <T extends { readonly id: number }>(
  fresh: readonly T[],
  appliedIndex: bigint,
): Either.Either<readonly T[], OutOfOrderSyncUpdateError> =>
  pipe(
    Arr.zipWith(
      fresh,
      Arr.prepend(
        Arr.map(fresh, (item) => BigInt(item.id)),
        appliedIndex,
      ),
      (item, previous) => ({ item, previous }),
    ),
    Arr.findFirst(({ item, previous }) => BigInt(item.id) <= previous),
    Option.match({
      onNone: () => Either.right(fresh),
      onSome: ({ item, previous }) =>
        Either.left(
          new OutOfOrderSyncUpdateError({
            message: `Zswap event ${item.id} delivered at or below its predecessor ${previous}; batch refused, applied index stays at ${appliedIndex}`,
            expected: previous,
            received: BigInt(item.id),
          }),
        ),
    }),
  );

/** Records a batch's observed protocol version on the state, monotonically. A batch that observed none is a no-op. */
export const annotateVersion = (
  state: CoreWallet,
  observedVersion: Option.Option<ProtocolVersion.ProtocolVersion>,
): CoreWallet =>
  Option.match(observedVersion, {
    onNone: () => state,
    onSome: (version) => CoreWallet.withProtocolVersion(state, version),
  });

export type { BatchUpdatesConfig, IndexerClientConnection } from '../types/ShieldedWalletTypes.js';

/**
 * How often the sync source re-asks the chain which protocol version it is on.
 *
 * @remarks
 *   The event subscription this source reads has no progress arm: it says nothing at all when there is nothing to say. A
 *   wallet therefore observes the chain's protocol version only through events, and on a chain that crosses a protocol
 *   boundary and then produces no shielded traffic it observes no version at all — it stays on the variant it was
 *   running, and everything built through it stays routed to that variant's ledger. Asking on a timer is what closes
 *   that, and the cost of asking is one small query per interval on a chain that has not moved.
 */
export type VersionWatchConfig = {
  /**
   * Milliseconds between checks; the first runs as sync starts. Zero or less turns the watcher off entirely, which is
   * what a source driving a wallet from something other than a live chain wants — and leaves a wallet on a chain that
   * has never produced a zswap event with nothing to tell it that it is at the tip.
   *
   * @default 30000
   */
  readonly intervalMs?: number;
};

export type DefaultSyncConfiguration = {
  indexerClientConnection: IndexerClientConnection;
  batchUpdates?: BatchUpdatesConfig;
  versionWatch?: VersionWatchConfig;
};

export type DefaultSyncContext = {
  transactionHistoryService: TransactionHistoryService;
};

const Uint8ArraySchema = Schema.declare(
  (input: unknown): input is Uint8Array => input instanceof Uint8Array,
).annotations({
  identifier: 'Uint8Array',
});

export type SecretKeysResource = <A>(cb: (keys: ledger.ZswapSecretKeys) => A) => A;
export const SecretKeysResource = {
  create: (secretKeys: ledger.ZswapSecretKeys): SecretKeysResource => {
    return (cb) => {
      const result = cb(secretKeys);
      secretKeys.clear();
      return result;
    };
  },
};

/** A batch of the indexer's event timeline, still encoded — possibly empty, when it is the source's heartbeat. */
export type EventsWalletSyncUpdate = {
  _tag: 'Events';
  updates: EventsSyncUpdate[];
  secretKeys: ledger.ZswapSecretKeys;
  /**
   * The instant the source stamped this update: the clock a booking is expired against. The capability reads no clock
   * of its own, so the source alone decides what time it is.
   */
  now: Date;
};

/**
 * What the chain says about itself when its timeline says nothing.
 *
 * @remarks
 *   An observation, not a piece of the chain: it moves no cursor, inserts nothing and produces no changes. What it can do
 *   is record a protocol version, which is enough, because recording one outside the running variant's activation range
 *   is exactly what makes the runtime hand over.
 *
 *   `highestEventId` is what makes the record safe to make. Handing over parks the sync cursor where it stands, and the
 *   variant that takes over re-fetches from there — so an event still unread below the source's tip would reach it as
 *   bytes of the version that preceded it, which its ledger cannot deserialize, and which may in any case be carrying a
 *   coin the crossed local state does not yet contain. The signal therefore travels with the far end of the source's
 *   event timeline, so the capability can refuse it while anything remains unread. `null` means the source provably
 *   holds no zswap event at all, which is the one case where nothing can be unread — and so also the one case where a
 *   wallet that has read nothing is at the tip, which a timeline with no event can never tell it.
 */
export type VersionSignalSyncUpdate = Readonly<{
  _tag: 'VersionSignal';
  /** The protocol version the source's tip was reported under. */
  version: number;
  /** The highest event id the source holds, or `null` when it provably holds no event. */
  highestEventId: number | null;
}>;
export const VersionSignalSyncUpdate = {
  create: (version: number, highestEventId: number | null): VersionSignalSyncUpdate => {
    return {
      _tag: 'VersionSignal',
      version,
      highestEventId,
    };
  },
};

/**
 * What the indexer-backed sync source emits.
 *
 * @remarks
 *   Ordinarily a batch of events; on a timer, an empty batch that only carries the keys and the time; and, when the chain
 *   has moved to a version its timeline has not mentioned, what the chain says about its own version.
 */
export type WalletSyncUpdate = EventsWalletSyncUpdate | VersionSignalSyncUpdate;
export const WalletSyncUpdate = {
  create: (updates: EventsSyncUpdate[], secretKeys: ledger.ZswapSecretKeys, now: Date): EventsWalletSyncUpdate => {
    return {
      _tag: 'Events',
      updates,
      secretKeys,
      now,
    };
  },
};

const LedgerEventSchema = Schema.declare(
  (input: unknown): input is ledger.Event => input instanceof ledger.Event,
).annotations({
  identifier: 'ledger.Event',
});

const LedgerEventFromUint8Array: Schema.Schema<ledger.Event, Uint8Array> = Schema.transformOrFail(
  Uint8ArraySchema,
  LedgerEventSchema,
  {
    encode: (event) =>
      Effect.try({
        try: () => event.serialize(),
        catch: (error) => new ParseResult.Unexpected(error, 'Could not serialize ledger event'),
      }),
    decode: (bytes) =>
      Effect.try({
        try: () => ledger.Event.deserialize(bytes),
        catch: (error) => new ParseResult.Unexpected(error, 'Could not deserialize ledger event'),
      }),
  },
);

const HexedLedgerEvent: Schema.Schema<ledger.Event, string> = pipe(
  Schema.Uint8ArrayFromHex,
  Schema.compose(LedgerEventFromUint8Array),
);

const EventsSyncUpdatePayload = Schema.Struct({
  id: Schema.Number,
  raw: Schema.String,
  protocolVersion: Schema.Number,
  maxId: Schema.Number,
});

/**
 * One event of the source's timeline, still encoded.
 *
 * @remarks
 *   The event is carried as the source served it rather than as a `ledger.Event`, because whether this ledger version may
 *   read it at all is not the source's question to answer. A batch spanning a protocol boundary carries events of the
 *   version that follows this one, which this ledger version cannot deserialize — the serialization header names a
 *   different version — and after a hand-over the inclusive cursor re-delivers an event of the version that preceded
 *   it, which it equally cannot. Both are ordinary, and neither is an error: they belong to the variant either side.
 *
 *   So the bytes travel undecoded, and only the capability, which knows the activation range, decides what to apply and
 *   reads it — see {@link readEvent}. The source decodes each event too, but leniently and only to find the transaction
 *   it belongs to: an event it cannot decode ends a transaction there rather than failing the batch. Each applied event
 *   is therefore decoded twice, once by each.
 */
export const EventsSyncUpdate = Schema.TaggedStruct('EventsSyncUpdate', {
  id: Schema.Number,
  protocolVersion: Schema.Number,
  maxId: Schema.Number,
  raw: Schema.String,
});

export type EventsSyncUpdate = Schema.Schema.Type<typeof EventsSyncUpdate>;

const EventsSyncUpdateFromPayload = Schema.transform(EventsSyncUpdatePayload, EventsSyncUpdate, {
  strict: true,
  decode: (input) => ({
    _tag: 'EventsSyncUpdate' as const,
    id: input.id,
    protocolVersion: input.protocolVersion,
    maxId: input.maxId,
    raw: input.raw,
  }),
  encode: (update) => ({
    id: update.id,
    raw: update.raw,
    protocolVersion: update.protocolVersion,
    maxId: update.maxId,
  }),
});

/**
 * Reads an event this variant is going to apply.
 *
 * @remarks
 *   The counterpart of {@link EventsSyncUpdate} carrying its event encoded: a capability calls this on the batch prefix it
 *   owns, and never on what it defers. Failure here is a genuine one — an event this variant claimed and cannot read —
 *   and is raised rather than returned, because `SyncCapability.applyUpdate` is total in its own domain and the variant
 *   already turns a throw from it into a typed synchronization error.
 * @param update The update to read.
 * @returns The event it carries.
 * @throws ParseError if the bytes are not an event this ledger version can deserialize.
 */
export const readEvent = (update: EventsSyncUpdate): ledger.Event => Schema.decodeSync(HexedLedgerEvent)(update.raw);

/** How often the chain is asked its version when the configuration does not say. */
const DEFAULT_VERSION_WATCH_INTERVAL_MS = 30_000;

/**
 * The interval the source re-asks the chain its version and checks in on, in milliseconds. Zero or less means neither
 * happens. Read in one place so the two timers cannot disagree about it.
 */
const versionWatchIntervalMs = (config: DefaultSyncConfiguration): number =>
  config.versionWatch?.intervalMs ?? DEFAULT_VERSION_WATCH_INTERVAL_MS;

/**
 * Wraps a batch into an update stamped with the source's clock.
 *
 * @remarks
 *   Effect's `Clock`, not the machine's: whatever runs the source decides what time it is, which is also what lets a test
 *   make a booking's deadline pass without waiting for it.
 */
const stamped = (
  updates: EventsSyncUpdate[],
  secretKeys: ledger.ZswapSecretKeys,
): Effect.Effect<EventsWalletSyncUpdate> =>
  Effect.map(Clock.currentTimeMillis, (millis) => WalletSyncUpdate.create(updates, secretKeys, new Date(millis)));

/**
 * The transaction an event came from, or nothing for an event this ledger version cannot read.
 *
 * @remarks
 *   An event that does not decode — normally one of another ledger version, which no transaction of this one spans, and
 *   otherwise corrupt bytes — stands as a transaction of its own. Decoding here only names an event's transaction: the
 *   capability decodes again what it applies, and fails loudly on anything it cannot read.
 */
const transactionOf = (update: EventsSyncUpdate): Option.Option<string> =>
  Option.map(
    Either.getRight(Schema.decodeEither(HexedLedgerEvent)(update.raw)),
    (event) => event.source.transactionHash,
  );

/** The events of one transaction, in timeline order. */
type Transaction = Arr.NonEmptyReadonlyArray<EventsSyncUpdate>;

/** The transaction the timeline is in the middle of, if any: its hash and the events of it seen so far. */
type OpenTransaction = Option.Option<Readonly<{ hash: string; events: Transaction }>>;

const noOpenTransaction: OpenTransaction = Option.none();

/**
 * Adds the next event of the timeline to the open transaction, and returns the transactions now complete.
 *
 * @remarks
 *   A transaction is complete once an event of another transaction follows it, or once its last event is the last the
 *   source holds (`maxId`). The second rule rests on a guarantee of the indexer: it stores a block, with every event of
 *   its transactions, in one database transaction (`save_block` in `chain-indexer/src/infra/storage.rs`), and reads
 *   `maxId` as the highest stored id (a `MAX(id)` subquery in `indexer-api/src/infra/storage/ledger_events.rs`). So
 *   `maxId` always ends a block, never a transaction part-way.
 */
const closeCompletedTransactions = (
  open: OpenTransaction,
  update: EventsSyncUpdate,
): readonly [OpenTransaction, readonly Transaction[]] => {
  const hash = transactionOf(update);
  const [completed, events]: readonly [readonly Transaction[], Transaction] = Option.match(
    Option.filter(open, (current) => Option.contains(hash, current.hash)),
    {
      onSome: (current) => [[], Arr.append(current.events, update)],
      onNone: () => [Option.toArray(Option.map(open, (current) => current.events)), Arr.of(update)],
    },
  );
  const ends = Option.isNone(hash) || update.id >= update.maxId;

  return ends
    ? [noOpenTransaction, [...completed, events]]
    : [Option.map(hash, (transactionHash) => ({ hash: transactionHash, events })), completed];
};

/**
 * The timeline's events gathered into whole transactions, in order.
 *
 * @remarks
 *   A transaction stays open until it is known to be whole, so a timeline that stops, fails or ends part-way through one
 *   delivers none of it: the cursor stays in front of it and the next run fetches it again, whole.
 */
const wholeTransactions = <E, R>(events: Stream.Stream<EventsSyncUpdate, E, R>): Stream.Stream<Transaction, E, R> =>
  pipe(events, Stream.mapAccum(noOpenTransaction, closeCompletedTransactions), Stream.mapConcat(identity));

/**
 * The timeline's events in batches of whole transactions, each delivered as soon as it holds `size` events or more.
 *
 * @remarks
 *   The capability writes tx history per batch, so a transaction cut across two batches would be written in two parts. A
 *   transaction is therefore never cut: the one that fills a batch goes in whole, so a batch can exceed `size` by the
 *   rest of that transaction. The timeout closes a batch that is not yet full, and since a batch only ever holds whole
 *   transactions, it closes one only between transactions.
 */
const batchedByTransaction =
  (size: number, timeout: Duration.Duration) =>
  <E, R>(events: Stream.Stream<EventsSyncUpdate, E, R>): Stream.Stream<EventsSyncUpdate[], E, R> =>
    pipe(
      wholeTransactions(events),
      Stream.aggregateWithin(
        Sink.fold(
          Arr.empty<EventsSyncUpdate>(),
          (batch) => batch.length < size,
          (batch, transaction: Transaction) => [...batch, ...transaction],
        ),
        Schedule.spaced(timeout),
      ),
    );

/**
 * How long one event-id probe is given to produce its single answer.
 *
 * @remarks
 *   Only a stall guard. The probe subscribes at a cursor whose event provably exists, so the answer arrives at once or
 *   the transport is broken; without a bound, a half-open socket would leave the poll loop parked on a tick that never
 *   completes and the wallet would stop asking altogether. A bound turns that into a skipped tick.
 */
const EVENT_TIP_PROBE_TIMEOUT = Duration.seconds(10);

/**
 * Asks the source how far its zswap event timeline goes.
 *
 * @remarks
 *   Over the event subscription rather than a query, because the schema has no query that reaches a zswap ledger event:
 *   `block`/`transactions` reach one only through a block that happens to contain zswap events, which on a quiet chain
 *   is precisely the block that does not. `maxId` is a property of the whole timeline, so any single event answers it —
 *   the first one delivered is taken and the subscription closed.
 *
 *   The cursor is the wallet's own. The event it last applied provably exists, so the source answers immediately and has
 *   the least backfill to abandon; a wallet that has applied nothing asks from the start, where the first event is.
 * @param config The sync configuration, for the keep-alive the source's subscriptions use.
 * @param url Where to subscribe.
 * @param resumeFrom The wallet's cursor; below zero means "from the very start".
 * @returns The highest event id, or nothing if the source did not answer.
 */
const highestEventId = (config: DefaultSyncConfiguration, url: URL | string, resumeFrom: bigint) =>
  pipe(
    ZswapEventTip.run({ id: resumeFrom < 0n ? null : Number(resumeFrom) }),
    Stream.runHead,
    Effect.map(Option.map((answer) => answer.zswapLedgerEvents.maxId)),
    Effect.provide(WsSubscriptionClient.layer({ url, keepAlive: config.indexerClientConnection.keepAlive })),
    Effect.scoped,
    Effect.timeout(EVENT_TIP_PROBE_TIMEOUT),
  );

/**
 * One check of the chain's protocol version, gated on the wallet being caught up on the source's event ids.
 *
 * @remarks
 *   The order of the two questions is load-bearing. The tip is read **first**: a tip reported at a version means the
 *   source has indexed through the block that carries it, so every event below it is already counted in the `maxId`
 *   read afterwards. Asked the other way round, an event indexed between the two answers could be one of the version
 *   that preceded the tip — unread, uncounted, and exactly what the gate exists to catch.
 *
 *   Two short-circuits, both of them answers rather than shortcuts. A tip whose commitment tree has never grown cannot
 *   have had a nullifier spent against it either, so such a chain provably holds no zswap event: nothing can be unread,
 *   and the signal goes out with `null` on every tick, version news or not, because it is the only thing that tells a
 *   wallet on such a chain that it is at the tip. Otherwise, a tip at or below the version the wallet already held is a
 *   signal that could only be a no-op, so no probe is opened and nothing is emitted — which is what keeps a settled
 *   wallet from polling a subscription for the rest of its life.
 *
 *   Everything else is swallowed. A tick that fails says nothing about the chain, so it must neither reach the state nor
 *   take the sync stream down with it; the next tick is the retry, and costs nothing to wait for.
 * @param config The sync configuration, for the indexer to ask.
 * @param url Where to run the event-id probe.
 * @param resumeFrom The wallet's cursor, for the probe.
 * @param knownVersion The version the wallet already held when this stream opened — a lower bound on what it holds now.
 * @returns The signal, or nothing when there is nothing to say or nobody said it.
 */
const readVersionSignal = (
  config: DefaultSyncConfiguration,
  url: URL | string,
  resumeFrom: bigint,
  knownVersion: ProtocolVersion.ProtocolVersion,
): Effect.Effect<Option.Option<VersionSignalSyncUpdate>> =>
  pipe(
    BlockHash.run({ offset: null }),
    Effect.provide(HttpQueryClient.layer({ url: config.indexerClientConnection.indexerHttpUrl })),
    Effect.scoped,
    Effect.flatMap((answer) =>
      Option.match(Option.fromNullable(answer.block), {
        onNone: () => Effect.succeedNone,
        onSome: (tip) =>
          tip.zswapEndIndex === 0
            ? Effect.succeedSome(VersionSignalSyncUpdate.create(tip.protocolVersion, null))
            : BigInt(tip.protocolVersion) <= knownVersion
              ? Effect.succeedNone
              : pipe(
                  highestEventId(config, url, resumeFrom),
                  Effect.map(Option.map((maxId) => VersionSignalSyncUpdate.create(tip.protocolVersion, maxId))),
                ),
      }),
    ),
    Effect.catchAll(() => Effect.succeedNone),
  );

/**
 * The chain's version, asked as sync starts and re-asked on a timer for as long as it runs.
 *
 * @remarks
 *   The first check does not wait an interval: on a chain whose zswap timeline is empty it is what reports a fresh wallet
 *   synced, and the timeline itself never will.
 *
 *   Deliberately silent about ticks that say nothing: a tick that finds the chain where the wallet left it, or that
 *   cannot reach the chain at all, emits no element rather than an empty one, so nothing downstream has to know that
 *   polling is how the answer was arrived at.
 * @param config The sync configuration, carrying the interval.
 * @param url Where to run the event-id probe.
 * @param resumeFrom The wallet's cursor, for the probe.
 * @param knownVersion The version the wallet held when this stream opened.
 * @returns The signals, or an empty stream when watching is turned off.
 */
const versionWatch = (
  config: DefaultSyncConfiguration,
  url: URL | string,
  resumeFrom: bigint,
  knownVersion: ProtocolVersion.ProtocolVersion,
): Stream.Stream<VersionSignalSyncUpdate> => {
  const intervalMs = versionWatchIntervalMs(config);

  return intervalMs <= 0
    ? Stream.empty
    : pipe(
        Stream.repeatEffectWithSchedule(
          readVersionSignal(config, url, resumeFrom, knownVersion),
          Schedule.spaced(Duration.millis(intervalMs)),
        ),
        Stream.filterMap(identity),
      );
};

/**
 * An empty batch on every version-watch interval, unconditionally, carrying the wallet's keys and the source's time.
 *
 * @remarks
 *   The one update a caught-up wallet is guaranteed to receive. On a chain with no shielded traffic that is already on
 *   the wallet's version there is no event to batch and no version news to signal, yet a booking nothing settles still
 *   has to be released once its lifetime has passed — and a release needs both the keys and a time to measure the
 *   lifetime against, which is exactly what this carries.
 * @param config The sync configuration, carrying the interval.
 * @param secretKeys The wallet's keys.
 * @returns The heartbeats, or an empty stream when watching is turned off.
 */
const heartbeat = (
  config: DefaultSyncConfiguration,
  secretKeys: ledger.ZswapSecretKeys,
): Stream.Stream<EventsWalletSyncUpdate> => {
  const intervalMs = versionWatchIntervalMs(config);

  return intervalMs <= 0
    ? Stream.empty
    : pipe(
        Stream.fromSchedule(Schedule.spaced(Duration.millis(intervalMs))),
        Stream.mapEffect(() => stamped([], secretKeys)),
      );
};

export const makeEventsSyncService = (
  config: DefaultSyncConfiguration,
): SyncService<CoreWallet, ledger.ZswapSecretKeys, WalletSyncUpdate> => {
  return {
    updates: (
      state: CoreWallet,
      secretKeys: ledger.ZswapSecretKeys,
    ): Stream.Stream<WalletSyncUpdate, WalletError, Scope.Scope> => {
      const { indexerClientConnection } = config;

      const webSocketUrlResult = ConnectionHelper.createWebSocketUrl(
        indexerClientConnection.indexerHttpUrl,
        indexerClientConnection.indexerWsUrl,
      );
      if (Either.isLeft(webSocketUrlResult)) {
        return Stream.fail(
          new SyncWalletError(
            new Error(`Could not derive WebSocket URL from indexer HTTP URL: ${webSocketUrlResult.left.message}`),
          ),
        );
      }

      const indexerWsUrlResult = WsURL.make(webSocketUrlResult.right);

      if (Either.isLeft(indexerWsUrlResult)) {
        return Stream.fail(
          new SyncWalletError(new Error(`Invalid indexer WS URL: ${indexerWsUrlResult.left.message}`)),
        );
      }

      const indexerWsUrl = indexerWsUrlResult.right;
      const appliedIndex = state.progress?.appliedIndex ?? 0n;
      const highestRelevantWalletIndex = state.progress?.highestRelevantWalletIndex ?? 0n;
      // How far this wallet knows the timeline to go: the highest id an event has told it of, and never less than its
      // own cursor, because the event it last applied exists. The cursor is all a restored wallet has, since a
      // snapshot saves the position and not the highest id.
      const knownTip = highestRelevantWalletIndex > appliedIndex ? highestRelevantWalletIndex : appliedIndex;

      // The boundary is load-bearing, not waste: this subscription emits only events (no tip/progress
      // sentinel), and `isConnected`/the tip (`maxId`) are set only when an event is received — bar a
      // timeline with no event at all, which only the version watch can report (`readVersionSignal`). So the
      // cursor must stay `<= appliedIndex` — never `appliedIndex + 1`. Requesting one event later would
      // deliver nothing to a wallet already at the tip, so `applyUpdate` would never run and sync would
      // hang.
      //
      // A fresh wallet has `appliedIndex === 0n` (the "nothing applied yet" sentinel), so `resumeFrom`
      // is `-1n` and the `variables` mapping below opens the subscription with no `id` — the indexer
      // streams from the very start. A restored wallet has `appliedIndex >= 1`, so `resumeFrom` is
      // `appliedIndex - 1` and the inclusive cursor re-delivers the boundary event.
      const resumeFrom = appliedIndex - 1n;

      const batchSize = config.batchUpdates?.size ?? 10;
      const batchTimeout = Duration.millis(config.batchUpdates?.timeout ?? 1);
      const batchSpacing = config.batchUpdates?.spacing ?? 4;
      const bufferSize = config.indexerClientConnection.bufferSize ?? 10000;
      const resumeThreshold = config.indexerClientConnection.resumeThreshold ?? 100;
      const { stallTimeout } = config.indexerClientConnection;

      const eventsStream = pipe(
        // Backpressure caps the in-flight queue between the WS push and the
        // apply loop. Without it the JS heap grows linearly with catch-up
        // depth, since `Stream.asyncPush({ bufferSize: 'unbounded' })`
        // buffers every event the indexer pushes regardless of apply rate.
        ZswapEvents.runWithBackpressure({
          bufferSize,
          resumeThreshold,
          from: resumeFrom,
          // `resumeFrom < 0n` means a fresh wallet: send no `id` so the indexer streams from the very
          // start, rather than relying on `id: 0` sorting below the first real event id.
          variables: (cursor) => ({ id: cursor < 0n ? null : Number(cursor) }),
          key: (r) => BigInt(r.zswapLedgerEvents.id),
          // An indexer that stops writing to this subscription while its socket stays open raises nothing, so the
          // subscription is told how to recognise it: every event names the highest id the timeline holds, and a
          // session behind that id that goes silent is given up on, which fails the stream into the retry that
          // reconnects. `knownTip` covers a session that is silent from its first event. A wallet that has applied
          // no event holds zero for it, which is no tip: named as one it would count as an event owed, and a chain
          // with no zswap events would never let the wallet rest.
          stall: {
            tip: (r) => BigInt(r.zswapLedgerEvents.maxId),
            ...(knownTip > 0n ? { knownTip } : {}),
            // Named only when configured, so that the default stays the subscription's to hold.
            ...(stallTimeout === undefined ? {} : { timeout: Duration.millis(stallTimeout) }),
          },
        }),
        Stream.provideLayer(
          WsSubscriptionClient.layer({ url: indexerWsUrl, keepAlive: config.indexerClientConnection.keepAlive }),
        ),
        Stream.mapError((error) => new SyncWalletError(error)),
        Stream.mapEffect((subscription) =>
          pipe(
            subscription.zswapLedgerEvents,
            Schema.decodeUnknownEither(EventsSyncUpdateFromPayload),
            Either.mapLeft((err) => new SyncWalletError(err)),
            EitherOps.toEffect,
          ),
        ),
        batchedByTransaction(batchSize, batchTimeout),
        Stream.mapEffect((batch) => stamped(batch, secretKeys)),
      );

      const timeline =
        batchSpacing > 0 ? Stream.schedule(eventsStream, Schedule.spaced(Duration.millis(batchSpacing))) : eventsStream;

      // Three streams, each with one job. The timeline carries the chain's events. The version watch says only which
      // version the chain is on, and only when that is news. The heartbeat beats on the same interval whatever the chain
      // is doing, with the keys and the time: on a chain with no shielded traffic and no new version it is all a
      // caught-up wallet receives, and it is enough to release a booking whose lifetime has passed.
      //
      // The timeline is what the source is for, so it decides when the source is done: `haltStrategy: 'left'` stops the
      // timers with it rather than leaving them running against a stream nobody is reading. It has nothing to say about
      // failure — a failing timeline still fails the merged stream, where the variant's retry can see it.
      const ticks = versionWatch(config, indexerWsUrl, resumeFrom, state.protocolVersion);
      const heartbeats = heartbeat(config, secretKeys);
      return Stream.merge(timeline, Stream.merge(ticks, heartbeats), { haltStrategy: 'left' });
    },
  };
};

/** The result of an update that observed nothing of the chain. */
const noChanges = (state: CoreWallet): ChangesResult => ({
  changes: [],
  protocolVersion: Number(state.protocolVersion),
});

/**
 * Connects a wallet the timeline has shown nothing, on the source's proof that its zswap timeline is empty.
 *
 * @remarks
 *   With nothing to read, a cursor and a tip of zero already stand at the tip; all that is missing is the connection,
 *   which the timeline only ever sets on an event it delivers. The proof is read off the tip, apart from the timeline,
 *   so it can land after the timeline has shown this wallet events — for that wallet it can only be stale, and it
 *   changes nothing. A wallet already connected is likewise left exactly as it was.
 * @param wallet The wallet the empty-timeline signal reached.
 * @returns The wallet, connected or untouched.
 */
const connectOnEmptyTimeline = (wallet: CoreWallet): CoreWallet => {
  const { appliedIndex, highestRelevantWalletIndex, isConnected } = wallet.progress;
  return !isConnected && appliedIndex === 0n && highestRelevantWalletIndex === 0n
    ? CoreWallet.updateProgress(wallet, { isConnected: true })
    : wallet;
};

/**
 * Folds what the chain said about its own version into the wallet state.
 *
 * @remarks
 *   The same recording the event path makes through {@link annotateVersion}, and — from a source that holds no zswap event
 *   at all — the connection a timeline with no event never makes ({@link connectOnEmptyTimeline}). Nothing else: no
 *   cursor moves, no coin changes hands, no tree grows. A signal is an observation about the chain, not a piece of it —
 *   which is also why it does not resolve pending coin hashes: it carries no keys, and the first batch of the timeline
 *   does.
 *
 *   One situation makes the observation unsafe to record, and it leaves the state exactly as it was: unread events below
 *   the source's tip mean the hand-over would park the cursor in front of history the next variant cannot read — and
 *   those events carry the version themselves, so nothing is lost by waiting for them. Not an error: the next tick asks
 *   again.
 *
 *   A version at or below the one already recorded needs no guard of its own — {@link annotateVersion} never goes
 *   backwards — so a source briefly answering from a lagging replica cannot drag a wallet back over a boundary.
 * @param wallet The wallet to record on.
 * @param update What the chain said, and how far its event timeline goes.
 * @returns The wallet, annotated, connected or untouched, and an empty result.
 */
const applyVersionSignal = (wallet: CoreWallet, update: VersionSignalSyncUpdate): [CoreWallet, ChangesResult] => {
  const appliedIndex = wallet.progress?.appliedIndex ?? 0n;
  const unreadEvents = update.highestEventId !== null && BigInt(update.highestEventId) > appliedIndex;
  const recorded = unreadEvents
    ? wallet
    : annotateVersion(wallet, Option.some(ProtocolVersion.ProtocolVersion(BigInt(update.version))));

  return [update.highestEventId === null ? connectOnEmptyTimeline(recorded) : recorded, noChanges(wallet)];
};

/**
 * Releases expired bookings, but only once the wallet has caught up with the chain: while a replay is running, a booked
 * coin may already have been spent by a transaction the replay has not delivered, and releasing it would offer a coin
 * that is gone.
 *
 * @param wallet The wallet to sweep.
 * @param secretKeys The keys a release needs.
 * @param now The time the update was stamped with by its source. It is the only clock read here, so every deadline is
 *   set and checked against the same one.
 * @returns The wallet with expired bookings released and the rest dated, or the wallet as it was while sync is behind.
 */
const expireBookingsIfCaughtUp = (wallet: CoreWallet, secretKeys: ledger.ZswapSecretKeys, now: Date): CoreWallet =>
  wallet.progress.isStrictlyComplete() ? CoreWallet.expireBookings(wallet, secretKeys, now) : wallet;

/**
 * Applies an update from the indexer, then, for a batch of events, expires the wallet's bookings against the time the
 * batch was stamped with. A batch, empty or not, carries the keys a release needs and the time to measure a lifetime
 * against; the source sends an empty one on every version-watch interval, so a quiet chain still releases. A version
 * signal carries neither and sweeps nothing. No clock is read here.
 */
export const makeEventsSyncCapability = (): SyncCapability<CoreWallet, WalletSyncUpdate, ChangesResult> => {
  const applyWithoutExpiry: SyncCapability<CoreWallet, WalletSyncUpdate, ChangesResult> = {
    applyUpdate: (
      wallet: CoreWallet,
      wrappedUpdate: WalletSyncUpdate,
      activeRange: ProtocolVersion.ProtocolVersion.Range,
    ): [CoreWallet, ChangesResult] => {
      if (wrappedUpdate._tag === 'VersionSignal') {
        return applyVersionSignal(wallet, wrappedUpdate);
      }

      // First, and before any early return: a wallet that crossed the ledger-version boundary arrives with its whole
      // local state but neither hashes for it nor a way to un-book the spends it carried, and this update is the first
      // place its keys are at hand. An empty batch is exactly the case that must not skip this — a wallet whose
      // timeline has gone quiet still has to be able to name and to spend the coins it crossed with.
      const state = CoreWallet.completeCrossing(wallet, wrappedUpdate.secretKeys);

      if (wrappedUpdate.updates.length === 0) {
        return [state, noChanges(state)];
      }

      // The subscription resumes at the last-applied index and its cursor is inclusive, so the
      // boundary event (id === appliedIndex) is re-delivered. Replaying it would re-insert
      // commitments already in the zswap state ("non-linear insertion" error), so only events
      // strictly after the applied index are replayed. The boundary is still used (below) to
      // refresh the tip and mark the wallet connected — that is how an already-caught-up wallet
      // learns it is synced when no new events exist.
      const appliedIndex = state.progress?.appliedIndex ?? 0n;
      const freshUpdates = wrappedUpdate.updates.filter((u) => BigInt(u.id) > appliedIndex);

      // The tip is a property of the source, not of what this variant chose to apply, so it is read from
      // the batch tail even when the tail belongs to the next protocol version.
      const lastUpdate = wrappedUpdate.updates.at(-1)!;
      const highestRelevantWalletIndex = BigInt(lastUpdate.maxId);

      // Refuse the whole batch: applying the sound prefix would move the cursor and hide the fault behind
      // `isConnected: true`. State and cursor stay untouched, so the retry re-fetches the same range; a transient
      // reorder heals, a persistent one fails visibly.
      //
      // `SyncCapability.applyUpdate` has no typed error channel, so throwing preserves its public tuple-returning API;
      // `RunningV3Variant` catches this at the capability boundary. See #572 for the planned `Either`-based API.
      const orderedUpdates = Either.getOrThrowWith(expectAscending(freshUpdates, appliedIndex), identity);

      const { applied, observedVersion } = splitAtVersionBoundary(
        orderedUpdates,
        (update) => update.protocolVersion,
        activeRange,
      );

      // Read strictly here: `applied` is exactly the slice this variant owns, so nothing outside its activation range —
      // nor anything below its cursor — is ever applied, and an event of it that cannot be read fails the update.
      const [newState, newChanges]: [CoreWallet, ledger.ZswapStateChanges[]] =
        applied.length === 0
          ? [state, []]
          : CoreWallet.replayEventsWithChanges(state, wrappedUpdate.secretKeys, applied.map(readEvent));

      // `appliedIndex` stops at the last event this variant actually replayed. The next variant resumes one
      // below it on an inclusive cursor, so the deferred suffix is re-fetched rather than skipped.
      const updatedState = CoreWallet.updateProgress(annotateVersion(newState, observedVersion), {
        highestRelevantWalletIndex,
        appliedIndex: applied.length === 0 ? appliedIndex : BigInt(applied.at(-1)!.id),
        isConnected: true,
      });

      return [
        updatedState,
        {
          changes: newChanges,
          // Tags the changes that were actually produced, so tx-history records the version they were applied
          // under rather than the one that is about to trigger the hand-over.
          protocolVersion: applied.at(-1)?.protocolVersion ?? Number(state.protocolVersion),
        },
      ];
    },
  };

  return {
    applyUpdate: (wallet, wrappedUpdate, activeRange) => {
      const [state, changes] = applyWithoutExpiry.applyUpdate(wallet, wrappedUpdate, activeRange);
      return wrappedUpdate._tag === 'Events'
        ? [expireBookingsIfCaughtUp(state, wrappedUpdate.secretKeys, wrappedUpdate.now), changes]
        : [state, changes];
    },
  };
};

export type SimulatorSyncConfiguration = {
  simulator: V10.Simulator;
};

/** What the simulator-backed sync source emits: the simulator's state, from which the pending blocks are read. */
export type SimulatorSyncUpdate = {
  _tag: 'Events';
  update: V10.SimulatorState;
  secretKeys: ledger.ZswapSecretKeys;
};
export const SimulatorSyncUpdate = {
  create: (update: V10.SimulatorState, secretKeys: ledger.ZswapSecretKeys): SimulatorSyncUpdate => {
    return {
      _tag: 'Events',
      update,
      secretKeys,
    };
  },
};

export const makeSimulatorSyncService = (
  config: SimulatorSyncConfiguration,
): SyncService<CoreWallet, ledger.ZswapSecretKeys, SimulatorSyncUpdate> => {
  return {
    updates: (_state: CoreWallet, secretKeys: ledger.ZswapSecretKeys) => {
      // The initial state is read immediately so the genesis block is processed, then every later state the simulator
      // publishes. A blank state, with no block yet, is skipped. A state is also skipped when neither its last block
      // nor its clock is newer than the last one emitted, so the same block is not processed twice — but a clock that
      // has moved still goes through: time passing with no new block is what expires a booking.
      return pipe(
        Stream.fromEffect(config.simulator.getLatestState()),
        Stream.concat(config.simulator.state$),
        Stream.filterMap((simulatorState) =>
          pipe(
            Option.fromNullable(V10.getLastBlock(simulatorState)),
            Option.map((lastBlock) => ({ simulatorState, blockNumber: lastBlock.number })),
          ),
        ),
        Stream.changesWith(
          (previous, current) =>
            current.blockNumber <= previous.blockNumber &&
            current.simulatorState.currentTime.getTime() <= previous.simulatorState.currentTime.getTime(),
        ),
        Stream.map(({ simulatorState }) => SimulatorSyncUpdate.create(simulatorState, secretKeys)),
      );
    },
  };
};

/**
 * Applies the simulator's state, then expires the wallet's bookings against the simulator's clock rather than the wall
 * clock, since simulator time is what drives the wallet here.
 */
export const makeSimulatorSyncCapability = (): SyncCapability<CoreWallet, SimulatorSyncUpdate, ChangesResult> => {
  const applyWithoutExpiry: SyncCapability<CoreWallet, SimulatorSyncUpdate, ChangesResult> = {
    applyUpdate: (
      wallet: CoreWallet,
      update: SimulatorSyncUpdate,
      activeRange: ProtocolVersion.ProtocolVersion.Range,
    ): [CoreWallet, ChangesResult] => {
      const { update: simulatorState, secretKeys } = update;

      // The same first step as the indexer capability's, for the same reason: this is where a migrated wallet's keys
      // and its carried state first meet, and a block that turns out to hold nothing must not skip it.
      const state = CoreWallet.completeCrossing(wallet, secretKeys);

      const lastBlock = V10.getLastBlock(simulatorState);
      if (lastBlock === undefined) {
        return [state, noChanges(state)];
      }

      // appliedIndex semantics: the first block number we haven't processed yet.
      // Initial: appliedIndex = 0 (haven't processed any blocks)
      // After processing block N: appliedIndex = N + 1 (next block to process)
      //
      // The boundary is applied at block granularity here — a block carries exactly one protocol version,
      // stamped when it was produced — but it is the same rule and the same helper the indexer path uses.
      const pending = simulatorState.blocks.filter((block) => block.number >= state.progress.appliedIndex);
      const { applied, observedVersion } = splitAtVersionBoundary(
        pending,
        (block) => Number(block.protocolVersion),
        activeRange,
      );

      const events = applied.flatMap((block) => block.transactions.flatMap((tx) => tx.result.events));

      const [newState, newChanges]: [CoreWallet, ledger.ZswapStateChanges[]] =
        applied.length === 0 ? [state, []] : CoreWallet.replayEventsWithChanges(state, secretKeys, events);

      const lastAppliedBlock = applied.at(-1);
      return [
        CoreWallet.updateProgress(annotateVersion(newState, observedVersion), {
          // The simulator is the chain itself, so reaching it is being connected. Its tip is counted as the cursor is,
          // by the next block to process, so a wallet that has applied every block is exactly at it.
          appliedIndex: lastAppliedBlock === undefined ? state.progress.appliedIndex : lastAppliedBlock.number + 1n,
          highestRelevantWalletIndex: lastBlock.number + 1n,
          isConnected: true,
        }),
        {
          changes: newChanges,
          protocolVersion:
            lastAppliedBlock === undefined ? Number(state.protocolVersion) : Number(lastAppliedBlock.protocolVersion),
        },
      ];
    },
  };

  return {
    applyUpdate: (wallet, update, activeRange) => {
      const [state, changes] = applyWithoutExpiry.applyUpdate(wallet, update, activeRange);
      return [CoreWallet.expireBookings(state, update.secretKeys, update.update.currentTime), changes];
    },
  };
};
