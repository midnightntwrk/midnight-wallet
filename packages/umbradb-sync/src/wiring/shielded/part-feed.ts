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
 * What the shielded and the Dust part share: one port a wallet, its passes one after another, and between them how far
 * the following reached. It decides which update the SDK's wallet gets next, and keeps every failure out of the stream:
 * a failure is an update that says the part is not connected.
 */
import { Effect, Stream } from 'effect';
import type { Following, ShieldedPort } from '../../ports/types.js';
import type { PassHead } from '../../private/types.js';
import { messageOf } from '../../umbradb/redact.js';
import type { SyncArea } from '../../umbradb/types.js';
import { orAborted, wait } from '../../umbradb/wait.js';
import type { PartHistory } from '../history/types.js';
import { behindGate, type UpdateGate } from '../save/gate.js';
import type { UmbraConnection } from '../types.js';
import { isInStep, type NotConnectedUpdate, type PartProgress, type PartUpdate, progressAt } from './part-update.js';
import { PassFailedError, PassWaiters } from './pass-waiters.js';

/** What the two ports have in common, by the pass they give. */
export type PassPort<Pass> = Pick<ShieldedPort, 'demand' | 'following' | 'onFollowing' | 'save' | 'close'> & {
  pass(signal?: AbortSignal): Promise<Pass>;
  accept(pass: Pass): void;
  reject(pass: Pass): Promise<void>;
};

export interface PartFeedOptions<Pass extends PassHead, Port extends PassPort<Pass>, Keys, Change> {
  readonly area: SyncArea;
  readonly connection: UmbraConnection;
  readonly open: (keys: Keys) => Promise<Port>;
  /** Names the wallet the keys are of; it is given to nobody. */
  readonly identity: (keys: Keys) => string;
  /** Undefined when no history is written. */
  readonly history: PartHistory<Pass, Change> | undefined;
  /** The last pass of the wallet this one was restored from. */
  readonly restored?: Pick<PassHead, 'height' | 'complete'> | undefined;
  /** Hears each pass the wallet took, before anything else is given to the wallet. */
  readonly accepted?: (pass: Pass) => void;
  /** A height the part may not go above, for a reason of its own. */
  readonly limit?: () => number | undefined;
}

type Settled<Pass> = { readonly pass: Pass } | { readonly failure: string };
type Outcome = 'applied' | { readonly refused: string };

/** A class of this package holds one wallet: another wallet's keys need a class, and a connection, of their own. */
export class AnotherWalletError extends Error {
  override readonly name = 'AnotherWalletError';
}

export class PartFeed<Pass extends PassHead, Port extends PassPort<Pass>, Keys, Change> {
  readonly #options: PartFeedOptions<Pass, Port, Keys, Change>;
  readonly #closing = new AbortController();
  readonly #wakes = new Set<() => void>();
  /** How many times something changed: a change that comes before the wait for it is not missed. */
  #changes = 0;
  readonly #waiters: PassWaiters;
  #keys: Keys | undefined;
  #opened: Port | undefined;
  #tick: ReturnType<typeof setInterval> | undefined;
  /** A pass is running or waited for. */
  #passing = false;
  /** A pass, or its failure, the wallet has not been told of. */
  #settled: Settled<Pass> | undefined;
  #given: { readonly update: PartUpdate<Pass, Keys, Change>; readonly outcome?: Outcome } | undefined;
  #last: Pick<PassHead, 'height' | 'complete'> | undefined;
  /** Why the last pass failed or was refused, until one is applied. */
  #failure: string | undefined;
  #statusDue = true;
  #health = '';
  /** The height the wallet was last told, while that does not read synced. */
  #behind: number | undefined;
  /** The node did not give its head, and is asked again in `nodeHeadMs`. */
  #isHeadDue = false;
  #endTold = false;
  #tying = false;
  #said: string | undefined;

  constructor(options: PartFeedOptions<Pass, Port, Keys, Change>) {
    this.#options = options;
    this.#last = options.restored;
    this.#waiters = new PassWaiters(options.connection.timing);
    options.connection.onEnd((error) => {
      this.#waiters.fail(error);
      this.#wake();
    });
    options.connection.onClose(() => this.#close());
  }

  /** The port, once the first stream opened it. */
  get port(): Port | undefined {
    return this.#opened;
  }

  /** Aborts when the connection closes. */
  get closed(): AbortSignal {
    return this.#closing.signal;
  }

  /** Logs that work failed, unless the connection ended or closed: that is why, then. */
  failed(line: string): void {
    const { area, connection } = this.#options;
    if (!this.closed.aborted && connection.ended === undefined) connection.log(`${area}: ${line}`);
  }

  /**
   * The updates from here on, each applied behind `gate`. The port is opened with the first keys it is given, and stays
   * open between two streams.
   */
  updates(gate: UpdateGate, keys: Keys): Stream.Stream<PartUpdate<Pass, Keys, Change>, AnotherWalletError> {
    if (this.#keys !== undefined && this.#options.identity(this.#keys) !== this.#options.identity(keys)) {
      return Stream.fail(new AnotherWalletError('this wallet class already holds another wallet: make one a wallet'));
    }
    const next = Effect.promise((signal) => this.#next(signal));
    return Stream.fromEffect(Effect.sync(() => this.#start(keys))).pipe(
      Stream.flatMap(() => Stream.repeatEffect(next)),
      behindGate(
        gate,
        Effect.sync(() => this.#settle()),
      ),
    );
  }

  /** The wallet's state has the update. Called while the update is applied. */
  applied(update: PartUpdate<Pass, Keys, Change>): void {
    this.#given = { update, outcome: 'applied' };
  }

  /** The wallet kept the state it had: the update's pass is taken back. */
  refused(update: PartUpdate<Pass, Keys, Change>, error: unknown): void {
    this.#given = { update, outcome: { refused: messageOf(error) } };
  }

  /** The next update tells where the part stands, if no pass is ready. */
  askStatus(): void {
    this.#statusDue = true;
    this.#wake();
  }

  /**
   * Resolves once the wallet holds a pass of a height above `height`. Rejects when the next pass fails or is refused,
   * when the connection ends or closes, and after `passWatchdogMs`.
   */
  passAbove(height: number): Promise<void> {
    if (this.#last !== undefined && this.#last.height > height) return Promise.resolve();
    const { ended } = this.#options.connection;
    if (ended !== undefined) return Promise.reject(ended);
    const passed = this.#waiters.above(height);
    this.#opened?.demand('spend');
    return passed;
  }

  /**
   * How far the part reached, or its health, may have changed. The wallet is told at once of its health, and of a
   * higher height while it does not read synced; once it does, the next advance is soon enough.
   */
  moved(): void {
    const following = this.#opened?.following();
    if (following === undefined) return;
    const { live, waiting, refused, reached } = following;
    const health = JSON.stringify([live, waiting, refused, reached !== undefined]);
    const isHigher = this.#behind !== undefined && (this.#appliedAt(following) ?? 0) > this.#behind;
    if (health === this.#health && !isHigher) return;
    this.#health = health;
    this.askStatus();
  }

  #start(keys: Keys): void {
    this.#keys = keys;
    if (this.#tick !== undefined || this.#closing.signal.aborted) return;
    this.#tick = setInterval(() => {
      this.#tie();
      this.askStatus();
    }, this.#options.connection.timing.advanceMs);
    this.#pass();
    this.#tie();
  }

  async #close(): Promise<void> {
    clearInterval(this.#tick);
    this.#closing.abort(new PassFailedError('the connection was closed'));
    this.#waiters.fail(new PassFailedError('the connection was closed'));
    await this.#opened?.close();
  }

  async #next(signal: AbortSignal): Promise<PartUpdate<Pass, Keys, Change>> {
    const seen = this.#changes;
    const update = await this.#due(signal);
    if (update !== undefined) return update;
    if (this.#changes === seen) await this.#woken(signal);
    return this.#next(signal);
  }

  /** What the wallet is to be told now. Nothing here is lost when the stream stops before the update is applied. */
  async #due(signal: AbortSignal): Promise<PartUpdate<Pass, Keys, Change> | undefined> {
    const { connection, history } = this.#options;
    if (this.#closing.signal.aborted) return undefined;
    if (connection.ended !== undefined) {
      return this.#endTold ? undefined : this.#notConnected(messageOf(connection.ended));
    }
    const settled = this.#settled;
    if (settled !== undefined && 'failure' in settled) return this.#notConnected(settled.failure);
    if (settled !== undefined && this.#keys !== undefined) {
      const { pass } = settled;
      const progress = await this.#progress(pass.complete ? pass.height : pass.height - 1, !pass.complete);
      signal.throwIfAborted();
      return { kind: 'pass', pass, keys: this.#keys, progress };
    }
    const batch = history?.next();
    if (batch !== undefined) return { kind: 'history', ...batch };
    if (!this.#statusDue) return undefined;
    this.#statusDue = false;
    return this.#status();
  }

  /** How far the following reached, or why the part is not connected. Undefined before there is anything to say. */
  async #status(): Promise<PartUpdate<Pass, Keys, Change> | undefined> {
    const { blocks } = this.#options.connection;
    const following = this.#opened?.following();
    if (following === undefined) return undefined;
    if (following.refused !== undefined) return this.#notConnected(following.refused);
    if (following.waiting && this.#failure !== undefined) return this.#notConnected(this.#failure);
    if (!following.live) {
      return this.#notConnected('the socket to UmbraDB is down or silent, or the heights missed could not be read');
    }
    const applied = this.#appliedAt(following);
    if (applied === undefined || this.#last === undefined || this.#keys === undefined) return undefined;
    const waiting = following.waiting || !this.#last.complete;
    const progress = await this.#progress(applied, waiting);
    if (this.closed.aborted) return undefined;
    if (progress.head === undefined) return this.#notConnected('the node did not give its finalized head');
    const chainTimeMs = waiting ? undefined : blocks.at(applied)?.timeMs;
    return { kind: 'advance', keys: this.#keys, progress, chainTimeMs };
  }

  /** The height the wallet holds everything up to. Undefined before the first pass. */
  #appliedAt({ reached }: Following): number | undefined {
    if (reached === undefined || this.#last === undefined) return undefined;
    const { height, complete } = this.#last;
    // Records of an incomplete pass wait below its height, whatever the following compared since.
    if (!complete) return height - 1;
    return Math.max(Math.min(reached, this.#options.limit?.() ?? reached), Math.min(reached, height));
  }

  /** What the wallet is told of a height, by the node's head now. */
  async #progress(applied: number, waiting: boolean): Promise<PartProgress> {
    const { options, timing } = this.#options.connection;
    // Set before the head is read: a rise meanwhile is one above what the wallet is about to be told.
    this.#behind = applied;
    const progress = progressAt(applied, await this.#head(), waiting, options.maxBehindBlocks);
    if (isInStep(progress)) this.#behind = undefined;
    if (progress.head === undefined && !this.#isHeadDue) {
      this.#isHeadDue = true;
      void wait(timing.nodeHeadMs, this.closed).then(
        () => {
          this.#isHeadDue = false;
          this.askStatus();
        },
        () => undefined,
      );
    }
    return progress;
  }

  #notConnected(reason: string): NotConnectedUpdate {
    if (reason !== this.#said) this.#options.connection.log(`${this.#options.area}: not connected: ${reason}`);
    this.#said = reason;
    return { kind: 'not connected', reason };
  }

  /** The node's finalized head, undefined when it does not come in half of `silenceMs`. */
  async #head(): Promise<number | undefined> {
    const { node, timing } = this.#options.connection;
    const answered = new AbortController();
    try {
      const overdue = wait(timing.silenceMs / 2, answered.signal).then(() => undefined);
      return (await Promise.race([node.finalized(), overdue]))?.height;
    } catch {
      return undefined;
    } finally {
      answered.abort();
    }
  }

  /** The last update was applied, or its stream stopped before it was. Runs before the gate opens. */
  #settle(): void {
    const given = this.#given;
    this.#given = undefined;
    if (given?.outcome === undefined) return;
    const { update, outcome } = given;
    if (update.kind === 'pass') this.#settlePass(update.pass, outcome);
    if (update.kind === 'history') this.#options.history?.given();
    if (update.kind === 'not connected') this.#settleNotice();
    if (update.kind === 'advance' && update.progress.head !== undefined) this.#said = undefined;
  }

  #settleNotice(): void {
    if (this.#options.connection.ended !== undefined) this.#endTold = true;
    if (this.#settled === undefined || !('failure' in this.#settled)) return;
    this.#settled = undefined;
    this.#pass();
  }

  #settlePass(pass: Pass, outcome: Outcome): void {
    const { area, connection, history } = this.#options;
    this.#settled = undefined;
    if (outcome === 'applied') {
      this.#opened?.accept(pass);
      this.#last = { height: pass.height, complete: pass.complete };
      this.#failure = undefined;
      this.#said = undefined;
      this.#options.accepted?.(pass);
      history?.passed(pass);
      this.#waiters.passed(pass.height);
      this.#tie();
      this.#pass();
      return;
    }
    this.#failure = outcome.refused;
    connection.log(`${area}: the pass of height ${pass.height} was not applied: ${outcome.refused}`);
    this.#waiters.fail(new PassFailedError(outcome.refused));
    void Promise.resolve(this.#opened?.reject(pass))
      .catch((error: unknown) => this.failed(`a pass could not be taken back: ${messageOf(error)}`))
      .then(() => this.#pass());
  }

  /** Waits for the port's next pass, one at a time. The wallet is told of it by the next update. */
  #pass(): void {
    const { signal } = this.#closing;
    if (this.#passing || this.#settled !== undefined || signal.aborted || this.#keys === undefined) return;
    this.#passing = true;
    void this.#nextPass(this.#keys, signal)
      .then(
        (pass): Settled<Pass> => ({ pass }),
        (error: unknown): Settled<Pass> => ({ failure: messageOf(error) }),
      )
      .then((settled) => {
        this.#passing = false;
        if (signal.aborted) return;
        this.#settled = settled;
        if ('failure' in settled) {
          this.#failure = settled.failure;
          this.#waiters.fail(new PassFailedError(settled.failure));
        }
        this.#wake();
      });
  }

  async #nextPass(keys: Keys, signal: AbortSignal): Promise<Pass> {
    const { connection, open } = this.#options;
    if (this.#opened === undefined) {
      if (this.#failure !== undefined) await wait(connection.options.retrySeconds * 1000, signal);
      const port = await open(keys);
      if (signal.aborted) {
        await port.close();
        signal.throwIfAborted();
      }
      this.#opened = port;
      port.onFollowing(() => this.moved());
      if (!this.#waiters.isEmpty) port.demand('spend');
    }
    return this.#opened.pass(signal);
  }

  #tie(): void {
    const { history } = this.#options;
    if (history === undefined || this.#tying) return;
    this.#tying = true;
    void history
      .tie(this.#closing.signal)
      .catch((error: unknown) => this.failed(`history waits: ${messageOf(error)}`))
      .then(() => {
        this.#tying = false;
        this.#wake();
      });
  }

  #wake(): void {
    this.#changes += 1;
    [...this.#wakes].forEach((wake) => wake());
  }

  async #woken(signal: AbortSignal): Promise<void> {
    const woken = Promise.withResolvers<void>();
    this.#wakes.add(woken.resolve);
    try {
      await orAborted(woken.promise, signal);
    } finally {
      this.#wakes.delete(woken.resolve);
    }
  }
}
