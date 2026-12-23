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
import { ChainChangedError, RecordCheckError, StateMismatchError } from '../private/errors.js';
import type { AreaSync, PassHead, SavedArea } from '../private/types.js';
import { ConnectionClosedError, UmbraAnswerError } from '../umbradb/errors.js';
import { messageOf } from '../umbradb/redact.js';
import type { GenerationMessage, SyncArea, TopicEvent } from '../umbradb/types.js';
import { withSignals } from '../umbradb/wait.js';
import { Bell } from './bell.js';
import { PassDue } from './pass-due.js';
import type { Following, PassReason, PassReport, PortContext, PortStats } from './types.js';

/** Messages kept while a pass runs. An older one is let go, and what it held is read from the files. */
const MESSAGES_KEPT = 64;

export interface PortOptions<Pass> {
  readonly area: SyncArea;
  /** When the state of a pass stops covering a new transaction, by the wall clock. Undefined for no clock. */
  readonly autoReadAt: (pass: Pass) => number | undefined;
  /** The same for the state the port starts with. */
  readonly savedAutoReadAt?: number | undefined;
}

/**
 * One part's following and its passes. Each message is compared on the device; a run of heights that was missed is
 * compared by one probe of the public files; a private read is made only when `PassDue` says so.
 */
export class PartPort<Pass extends PassHead, Sync extends AreaSync<Pass>> {
  protected readonly sync: Sync;
  protected readonly due: PassDue;
  readonly #context: PortContext;
  readonly #options: PortOptions<Pass>;
  readonly #closed = new AbortController();
  readonly #bell = new Bell();
  readonly #listeners = new Set<(following: Following) => void>();
  readonly #unsubscribe: () => void;
  readonly #following: Promise<void>;
  readonly #counts = { passes: 0, failedPasses: 0, probes: 0, messages: 0, matches: 0, gaps: 0 };
  #lastReason: PassReason | undefined;
  /** Messages not compared yet, in order. */
  #messages: readonly GenerationMessage[] = [];
  /** Every height up to it was compared. Undefined before the first accepted pass. */
  #compared: number | undefined;
  /** Heights were missed, or a saved state starts: the files say what they held. */
  /** The server's height when the newest socket opened, until it was compared with ours. */
  #connectedAt: number | undefined;
  #isGap: boolean;
  /** The last read of the files for a gap failed. */
  #isGapUnread = false;
  /** Before it, by the monotonic clock, no gap is read. */
  #nextProbeAt = -Infinity;
  /** Set while a gap is read: a pass that is due reads the same files, and does not wait for it. */
  #overtake: (() => void) | undefined;
  /** From a pass's start until the wallet's answer. Nothing is compared meanwhile. */
  #isPassing = false;
  #refused: string | undefined;
  #told = '';

  constructor(context: PortContext, sync: Sync, options: PortOptions<Pass>) {
    const { platform, privacyBlocks, retrySeconds, topics } = context;
    this.#context = context;
    this.#options = options;
    this.sync = sync;
    this.#compared = sync.height;
    this.#isGap = sync.height !== undefined;
    this.due = new PassDue({
      privacyBlocks,
      retryMs: retrySeconds * 1000,
      monotonic: platform.monotonic,
      now: platform.now,
    });
    if (sync.height !== undefined) {
      this.due.taken({ height: sync.height, waitsFor: sync.waitsFor, autoReadAt: options.savedAutoReadAt });
    }
    this.#unsubscribe = topics.generations(options.area, (event) => this.#hear(event));
    this.#following = this.#follow().catch((error: unknown) => {
      if (!this.#closed.signal.aborted) throw error;
    });
  }

  async pass(signal?: AbortSignal): Promise<Pass> {
    return withSignals([this.#closed.signal, signal], async (own) => {
      const reason = await this.#untilDue(own);
      this.#lastReason = reason;
      this.#isPassing = true;
      this.due.started();
      this.#overtake?.();
      this.#tell();
      // A spend waits for a state above the last one; any other pass for one of every height compared.
      const held = reason === 'spend' ? this.sync.height : undefined;
      const after = Math.max(held ?? -1, (this.#compared ?? 0) - 1);
      const started = this.#context.platform.monotonic();
      try {
        const pass = await this.#watched('pass', own, (watched) => this.sync.pass({ after, signal: watched }));
        this.#counts.passes += 1;
        const unreadable = pass.unreadable === 0 ? '' : `, outputs or coins that could not be read: ${pass.unreadable}`;
        this.#log(`pass at height ${pass.height} (${reason}): ${Math.round(pass.ms)} ms${unreadable}`);
        return pass;
      } catch (error) {
        const ms = Math.round(this.#context.platform.monotonic() - started);
        // Ended by who asked, or by `close`: nothing failed.
        if (!own.aborted) {
          this.#log(`pass (${reason}) failed after ${ms} ms: ${messageOf(error)}`);
          this.#report({ area: this.#options.area, reason, outcome: 'failed', ms });
        }
        this.#counts.failedPasses += 1;
        this.noteRefusal(error);
        this.passEnded(() => this.due.failed());
        throw error;
      }
    });
  }

  accept(pass: Pass): void {
    // The state went with the port.
    if (this.#closed.signal.aborted) return;
    this.sync.accept(pass);
    this.#reportAnswer(pass, 'taken');
    // Heights above the pass's were compared while it was asked for, with the state before it: once more, then.
    this.#isGap = this.#compared !== undefined && this.#compared > pass.height;
    this.#isGapUnread = false;
    this.#nextProbeAt = -Infinity;
    this.#compared = pass.height;
    this.#refused = undefined;
    this.due.heard(pass.height);
    const { waitsFor } = this.sync;
    this.passEnded(() => {
      this.due.taken({ height: pass.height, waitsFor, autoReadAt: this.#options.autoReadAt(pass) });
    });
  }

  async reject(pass: Pass): Promise<void> {
    if (this.#closed.signal.aborted) return;
    await this.sync.reject(pass);
    this.#reportAnswer(pass, 'refused');
    this.#counts.failedPasses += 1;
    this.passEnded(() => this.due.failed());
  }

  demand(_reason: 'spend'): void {
    this.due.spend();
    this.changed();
  }

  following(): Following {
    const { platform, timing, topics } = this.#context;
    const heardMs = topics.lastHeardMs;
    const matchedAt = this.due.matchedAt;
    return {
      live:
        topics.connected &&
        heardMs !== undefined &&
        platform.monotonic() - heardMs <= timing.silenceMs &&
        !this.#isGapUnread,
      reached:
        this.#compared === undefined || matchedAt === undefined
          ? this.#compared
          : Math.min(this.#compared, matchedAt - 1),
      waiting: (this.#isPassing && this.#lastReason !== 'another try') || this.due.isWaiting,
      refused: this.#refused,
    };
  }

  onFollowing(listener: (following: Following) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  stats(): PortStats {
    return { ...this.#counts, lastReason: this.#lastReason };
  }

  save(): Promise<SavedArea> {
    return this.sync.save();
  }

  async close(): Promise<void> {
    this.#closed.abort(new ConnectionClosedError(`the ${this.#options.area} port is closed`));
    this.#unsubscribe();
    this.#listeners.clear();
    await this.sync.close();
    await this.#following;
  }

  /** The first height nothing is known of yet. */
  protected get next(): number {
    return (this.#compared ?? 0) + 1;
  }

  protected get isPassing(): boolean {
    return this.#isPassing;
  }

  /** The pass is over: `settle` tells the decision how. */
  protected passEnded(settle: () => void): void {
    this.#isPassing = false;
    settle();
    this.changed();
  }

  /** Remembers that UmbraDB's answers do not fit each other or their form. */
  protected noteRefusal(error: unknown): void {
    const kinds = [UmbraAnswerError, StateMismatchError, RecordCheckError, ChainChangedError];
    if (kinds.some((kind) => error instanceof kind)) {
      this.#refused = messageOf(error);
      this.changed();
    }
    if (error instanceof ChainChangedError) this.#context.onChainChanged?.(error);
  }

  /** Something the decision, or what is told of it, depends on changed. */
  protected changed(): void {
    this.#bell.ring();
    this.#tell();
  }

  #tell(): void {
    const following = this.following();
    const text = JSON.stringify(following);
    if (text === this.#told) return;
    this.#told = text;
    for (const listener of this.#listeners) listener(following);
  }

  #log(line: string): void {
    this.#context.onLog?.(`${this.#options.area} ${line}`);
  }

  #reportAnswer({ height, blockTimeMs, ms }: Pass, outcome: 'taken' | 'refused'): void {
    if (this.#lastReason === undefined) return;
    this.#report({ area: this.#options.area, reason: this.#lastReason, outcome, height, blockTimeMs, ms });
  }

  #report(report: PassReport): void {
    this.#context.onPass?.(report);
  }

  async #untilDue(signal: AbortSignal): Promise<PassReason> {
    for (;;) {
      const next = this.due.next();
      if ('reason' in next) return next.reason;
      await this.#bell.next(next.askInMs, signal);
    }
  }

  /** Cancels a pass, or a read of less, that takes longer than a pass may. */
  async #watched<A>(what: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<A>): Promise<A> {
    const { passWatchdogMs } = this.#context.timing;
    const overdue = new AbortController();
    const timer = setTimeout(
      () => overdue.abort(new Error(`the ${this.#options.area} ${what} did not end within ${passWatchdogMs} ms`)),
      passWatchdogMs,
    );
    try {
      return await withSignals([signal, overdue.signal], work);
    } finally {
      clearTimeout(timer);
    }
  }

  #hear(event: TopicEvent<GenerationMessage>): void {
    // A frame missed on an open socket shows in the next message's height, so nothing is asked for before one comes.
    if (event.kind === 'connected') this.#connectedAt = event.height;
    if (event.kind === 'frame') {
      for (const message of event.messages) this.due.heard(message.height);
      this.#counts.messages += event.messages.length;
      this.#messages = [...this.#messages, ...event.messages].slice(-MESSAGES_KEPT);
    }
    this.changed();
  }

  /** Compares what comes, between two passes, until the port is closed. */
  async #follow(): Promise<never> {
    const { signal } = this.#closed;
    const { monotonic } = this.#context.platform;
    for (;;) {
      signal.throwIfAborted();
      const early = this.#nextProbeAt - monotonic();
      if (this.#isPassing || this.#compared === undefined) await this.#bell.next(undefined, signal);
      else if (this.#isGap && early > 0) await this.#bell.next(early, signal);
      else if (this.#isGap) await this.#fillGap(signal);
      else if (this.#messages.length > 0) await this.#compare(this.#compared);
      else if (this.#missedBefore(this.#compared)) this.#foundGap();
      else await this.#bell.next(undefined, signal);
    }
  }

  /** Whether the server had more than `compared` when the socket opened: no message brings that. Asked once a socket. */
  #missedBefore(compared: number): boolean {
    const height = this.#connectedAt;
    this.#connectedAt = undefined;
    return height !== undefined && height > compared;
  }

  #foundGap(): void {
    this.#counts.gaps += 1;
    this.#isGap = true;
  }

  async #compare(compared: number): Promise<void> {
    const [message, ...later] = this.#messages;
    if (message.height > compared + 1) return this.#foundGap();
    this.#messages = later;
    if (message.height <= compared) return;
    try {
      const isMatched = await this.sync.peek(message);
      this.#learned(message.height, message.height, isMatched);
    } catch (error) {
      if (this.#closed.signal.aborted) return;
      this.#log(`message of height ${message.height} was not compared: ${messageOf(error)}`);
      this.#isGap = true;
    }
  }

  async #fillGap(signal: AbortSignal): Promise<void> {
    const { platform, retrySeconds, timing } = this.#context;
    const overtaken = new AbortController();
    this.#overtake = () => overtaken.abort(new Error('a pass reads the files'));
    try {
      this.#counts.probes += 1;
      const { height, matched } = await withSignals([signal, overtaken.signal], (own) =>
        this.#watched('read of missed heights', own, (watched) => this.sync.probe({ signal: watched })),
      );
      this.#isGap = false;
      this.#isGapUnread = false;
      // A server behind the one that sent the messages is given time before it is asked again.
      this.#nextProbeAt = platform.monotonic() + timing.heightPollMs;
      // The answers fit again, and no pass is to come that would say so.
      if (!this.due.isWaiting) this.#refused = undefined;
      this.due.heard(height);
      this.#learned(this.next, height, matched);
    } catch (error) {
      if (signal.aborted || overtaken.signal.aborted) return;
      this.#log(`probe failed: ${messageOf(error)}`);
      this.#isGapUnread = true;
      this.#nextProbeAt = platform.monotonic() + retrySeconds * 1000;
      this.noteRefusal(error);
      this.changed();
    } finally {
      this.#overtake = undefined;
    }
  }

  /** The heights from `first` to `last` were compared. */
  #learned(first: number, last: number, isMatched: boolean): void {
    if (isMatched) {
      this.#counts.matches += 1;
      this.due.matched('match', first);
    }
    this.#compared = Math.max(this.#compared ?? 0, last);
    this.changed();
  }
}
