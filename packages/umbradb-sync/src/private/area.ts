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
import { ConnectionClosedError } from '../umbradb/errors.js';
import type { AreaClient, SyncArea } from '../umbradb/types.js';
import { orAborted, withSignals } from '../umbradb/wait.js';
import type { Manifest } from '../vendor/umbradb/private-sync/tables/index.js';
import { PassOrderError } from './errors.js';
import { isHeightBusy, isHeightLost, PassReads } from './reads.js';
import { Turns } from './turns.js';
import type { AreaSync, PassHead, PrivateClientContext, Probe, SavedArea, WaitsFor } from './types.js';

/** What a wallet holds of an area as of one height. A state is never changed: a pass makes the next one beside it. */
export interface HeldState {
  readonly manifest: Manifest;
}

/** Bytes that a height added to the public files, by file name. */
export type AddedEntries = Readonly<Record<string, Uint8Array>>;

/** What differs between the areas. */
export interface AreaWork<State extends HeldState, Pass extends PassHead> {
  readonly area: SyncArea;
  /** The state with the public files as of `manifest`, and what they hold of the wallet's put in the queues. */
  grow(reads: PassReads, held: State | undefined, manifest: Manifest): Promise<State>;
  /** Whether the height holds everything the wallet was told is on chain. */
  covers(manifest: Manifest): boolean;
  /** The private calls of a pass over a grown state, and what they settle. */
  read(reads: PassReads, grown: State): Promise<State>;
  passOf(state: State, ms: number): Pass;
  /** What the records of the wallet's coins, held or told, still wait for. */
  waitsFor(state: State): WaitsFor;
  /** What the public files hold at `manifest` that the held state does not, by file, as a `generations` message has it. */
  added(reads: PassReads, held: State, manifest: Manifest): Promise<AddedEntries>;
  /** Whether entries the held state does not have yet hold something of the wallet's. */
  matches(held: State, added: AddedEntries, signal: AbortSignal): Promise<boolean>;
  /**
   * The wallet applied the state: what waited for it outside is part of it now. Gives what is held from here on, which
   * is without the spends the pass told of.
   */
  accepted(state: State): State;
  save(state: State): Promise<SavedArea>;
  close(): Promise<void>;
}

/** Newer heights taken when the server moves on while a pass reads the files, before any private call. */
const FILE_TRIES = 3;
/** Heights a pass makes its private calls at while the server has no room to prepare an older one. */
const CALL_TRIES = 3;

/** One area's private sync: turns, atomic passes and closing, over the area's own work. */
export class PrivateArea<State extends HeldState, Pass extends PassHead> implements AreaSync<Pass> {
  readonly #context: PrivateClientContext;
  readonly #client: AreaClient;
  readonly #work: AreaWork<State, Pass>;
  readonly #turns = new Turns();
  readonly #closed = new AbortController();
  #state: State | undefined;
  /** The pass given and not answered yet: it holds the turn. */
  #open: { readonly pass: Pass; readonly state: State; readonly endTurn: () => void } | undefined;

  constructor(context: PrivateClientContext, work: AreaWork<State, Pass>, state: State | undefined) {
    this.#context = context;
    this.#client = context.client.area(work.area);
    this.#work = work;
    this.#state = state;
  }

  get height(): number | undefined {
    return this.#state?.manifest.height;
  }

  get waitsFor(): WaitsFor {
    return this.#state === undefined ? 'nothing' : this.#work.waitsFor(this.#state);
  }

  pass({ after, signal }: { after?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<Pass> {
    return withSignals([this.#closed.signal, signal], async (own) => {
      const endTurn = await this.#turns.take(own);
      try {
        own.throwIfAborted();
        const { state, pass } = await orAborted(this.#make(after, own), own);
        // Aborted since: nobody would answer the pass, and the turn would never end.
        own.throwIfAborted();
        this.#open = { pass, state, endTurn };
        return pass;
      } catch (error) {
        endTurn();
        throw error;
      }
    });
  }

  accept(pass: Pass): void {
    const { state } = this.#answer(pass);
    this.#state = this.#work.accepted(state);
  }

  reject(pass: Pass): Promise<void> {
    this.#answer(pass);
    return Promise.resolve();
  }

  peek(message: { readonly entries: AddedEntries }): Promise<boolean> {
    return this.#inTurn(undefined, (signal) =>
      this.#state === undefined ? Promise.resolve(true) : this.#work.matches(this.#state, message.entries, signal),
    );
  }

  probe({ signal }: { signal?: AbortSignal | undefined } = {}): Promise<Probe> {
    return this.#inTurn(signal, (own) => {
      const held = this.#state;
      const reads = new PassReads(this.#context, this.#client, own);
      return this.#atNewest(reads, held, (held?.manifest.height ?? 0) - 1, async (manifest) => ({
        height: manifest.height,
        matched:
          held === undefined ||
          !isSameEra(held.manifest, manifest) ||
          (await this.#work.matches(held, await this.#work.added(reads, held, manifest), own)),
      }));
    });
  }

  /** Takes no turn: a held state is never changed, and who saves may be who has to answer the open pass. */
  save(): Promise<SavedArea> {
    return withSignals([this.#closed.signal], (own) => {
      own.throwIfAborted();
      if (this.#state === undefined) throw new Error('nothing to save before the first accepted pass');
      return orAborted(this.#work.save(this.#state), own);
    });
  }

  async close(): Promise<void> {
    this.#closed.abort(new ConnectionClosedError(`the ${this.#work.area} private sync is closed`));
    this.#open?.endTurn();
    this.#open = undefined;
    await this.#turns.run(() => this.#work.close());
    this.#state = undefined;
  }

  /**
   * Runs `work` in its turn. When the area closes or the signal aborts it rejects at once, whether it waits for the
   * turn or for anything in the work, and the turn is the next one's.
   */
  #inTurn<A>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<A>): Promise<A> {
    return withSignals([this.#closed.signal, signal], (own) =>
      this.#turns.run(() => {
        own.throwIfAborted();
        return orAborted(work(own), own);
      }, own),
    );
  }

  #answer(pass: Pass): { readonly state: State } {
    const open = this.#open;
    if (open?.pass !== pass) throw new PassOrderError('the pass answered is not the last one given');
    this.#open = undefined;
    open.endTurn();
    return open;
  }

  async #make(after: number | undefined, signal: AbortSignal): Promise<{ state: State; pass: Pass }> {
    const { monotonic } = this.#context.platform;
    const started = monotonic();
    const reads = new PassReads(this.#context, this.#client, signal);
    const held = this.#state;
    // What only lacked room can be read at the height held, and without reading the files again.
    const read = held === undefined ? -1 : held.manifest.height - (this.waitsFor === 'room' ? 1 : 0);
    let state = await this.#grown(reads, held, Math.max(after ?? -1, read));
    // The first scan can take most of the time a height is served for: its calls are made at a newer one.
    if (held === undefined) state = await this.#grown(reads, state, state.manifest.height - 1);
    state = await this.#called(reads, state);
    signal.throwIfAborted();
    return { state, pass: this.#work.passOf(state, monotonic() - started) };
  }

  /** The state grown to the server's newest height, once that is above `after`. */
  #grown(reads: PassReads, held: State | undefined, after: number): Promise<State> {
    return this.#atNewest(reads, held, after, (manifest) => {
      if (held?.manifest.height === manifest.height) return Promise.resolve(held);
      // Files of another ledger era are other files: nothing held is part of them.
      const kept = held !== undefined && isSameEra(held.manifest, manifest) ? held : undefined;
      return this.#work.grow(reads, kept, manifest);
    });
  }

  /**
   * The state with what its private calls read. When the server has no room to prepare the state's height again, the
   * state grows to the newest one, for which only what the files gained is read and scanned, and every call is made
   * there.
   */
  async #called(reads: PassReads, grown: State): Promise<State> {
    let state = grown;
    for (let tries = 1; ; tries += 1) {
      try {
        return await this.#work.read(reads, state);
      } catch (error) {
        if (!isHeightBusy(error) || tries === CALL_TRIES) throw error;
        state = await this.#grown(reads, state, state.manifest.height);
      }
    }
  }

  /** Reads files at the server's newest height, and again at a newer one when the server moved on meanwhile. */
  async #atNewest<A>(
    reads: PassReads,
    held: State | undefined,
    after: number,
    read: (manifest: Manifest) => Promise<A>,
  ): Promise<A> {
    for (let tries = 1; ; tries += 1) {
      const manifest = await reads.manifestAbove(after, held?.manifest, (newest) => this.#work.covers(newest));
      try {
        return await read(manifest);
      } catch (error) {
        if (!isHeightLost(error) || tries === FILE_TRIES) throw error;
      }
    }
  }
}

const isSameEra = (held: Manifest, now: Manifest): boolean =>
  held.genesis === now.genesis && held.eraFirstHeight === now.eraFirstHeight;
