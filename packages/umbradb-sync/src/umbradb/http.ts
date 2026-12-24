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
import { ConnectionClosedError, UmbraAnswerError, UmbraRefusalError, UmbraUnreachableError } from './errors.js';
import type { Timing } from './timing.js';
import type { Disclosure, Meter, RequestRecord } from './types.js';
import { wait, withSignals } from './wait.js';

export interface HttpRequest {
  readonly path: string;
  /** Its name in messages and records; the path with the names of the query's values when left out. */
  readonly route?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  /** With a body the request is a `POST`, without one a `GET`. Every request is a read, so it may be sent again. */
  readonly body?: Uint8Array<ArrayBuffer>;
  readonly tells: Disclosure;
  /** An answer of more bytes is refused, and not read to its end. */
  readonly maxBytes: number;
  /** Refusals handed back as answers. */
  readonly also?: number;
  readonly signal?: AbortSignal | undefined;
}

export interface HttpAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

export interface HttpOptions {
  readonly server: RequestRecord['server'];
  readonly baseUrl: string;
  readonly fetch: typeof fetch;
  readonly timing: Timing;
  readonly monotonic: () => number;
  readonly meter: Meter;
  /** Aborts when the connection closes. */
  readonly closed: AbortSignal;
}

/** One request and the times it is sent again. */
const ATTEMPTS = 4;
const ERROR_BYTES = 65_536;
/** A private call the server has no room for: the first is sent again as it was, the second at a newer height. */
const NO_ROOM: readonly (string | undefined)[] = ['server-busy', 'height-busy'];

/** A failure that asking again may mend, and how long the server asks to wait. */
class Retryable {
  readonly error: Error;
  readonly afterMs: number;
  constructor(error: Error, afterMs = 0) {
    this.error = error;
    this.afterMs = afterMs;
  }
}

const NAMES = { umbradb: 'UmbraDB', node: 'the node' } as const;

/**
 * The HTTP requests of a connection to one server. A request ends within `requestMs`, its body included; a redirect is
 * never followed; a failure that may pass (no connection, a cut body, a 5xx, 429, a height not published yet) is asked
 * again a few times. A private call the server has no room for is left to its caller. Every attempt is recorded.
 */
export class HttpClient {
  readonly baseUrl: string;
  readonly #options: HttpOptions;

  constructor(options: HttpOptions) {
    this.#options = options;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
  }

  send(request: HttpRequest): Promise<HttpAnswer> {
    const { requestRetryMs, requestRetryMaxMs } = this.#options.timing;
    return withSignals([this.#options.closed, request.signal], async (signal) => {
      for (let attempt = 1; ; attempt += 1) {
        signal.throwIfAborted();
        const outcome = await this.#attempt(request, signal);
        signal.throwIfAborted();
        if (!(outcome instanceof Retryable)) return outcome;
        // A server that asks for longer than the package waits here has failed this read; its caller tries later.
        if (attempt === ATTEMPTS || outcome.afterMs > requestRetryMaxMs) throw outcome.error;
        await wait(Math.max(outcome.afterMs, Math.min(requestRetryMs * 2 ** (attempt - 1), requestRetryMaxMs)), signal);
      }
    });
  }

  async #attempt(request: HttpRequest, signal: AbortSignal): Promise<HttpAnswer | Retryable> {
    const { server, meter, monotonic, timing } = this.#options;
    const query = Object.entries(request.query ?? {});
    const names = query.map(([name]) => name).join('&');
    const route = request.route ?? (names === '' ? request.path : `${request.path}?${names}`);
    const started = monotonic();
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), timing.requestMs);
    let status: number | undefined;
    let body: Uint8Array = new Uint8Array();
    try {
      return await withSignals([signal, timer.signal], async (either) => {
        const response = await this.#options.fetch(`${this.baseUrl}${request.path}${searchOf(query)}`, {
          method: request.body === undefined ? 'GET' : 'POST',
          redirect: 'manual',
          cache: 'no-store',
          credentials: 'omit',
          signal: either,
          ...(request.headers === undefined ? {} : { headers: request.headers }),
          ...(request.body === undefined ? {} : { body: request.body }),
        });
        status = response.status;
        const isAnswer = response.ok || response.status === request.also;
        body = await readBody(
          response,
          isAnswer ? request.maxBytes : ERROR_BYTES,
          `${NAMES[server]}'s answer of ${route}`,
        );
        return isAnswer ? { status, headers: response.headers, body } : this.#refusal(response, body, route);
      });
    } catch (error) {
      if (error instanceof UmbraAnswerError || error instanceof UmbraRefusalError) throw error;
      const why = timer.signal.aborted ? `no whole answer within ${timing.requestMs} ms` : reasonOf(error);
      return new Retryable(new UmbraUnreachableError(`${NAMES[server]} did not answer ${route}: ${why}`, status));
    } finally {
      clearTimeout(timeout);
      meter.record({
        server,
        method: request.body === undefined ? 'GET' : 'POST',
        route,
        tells: request.tells,
        status,
        bytesUp: request.body?.length ?? 0,
        bytesDown: body.length,
        ms: monotonic() - started,
      });
    }
  }

  #refusal(response: Response, body: Uint8Array, route: string): Retryable {
    const { status } = response;
    const name = NAMES[this.#options.server];
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
      throw new UmbraAnswerError(`${name} redirected ${route}: redirects are not followed`);
    }
    const { code, latestHeight } = refusalIn(body);
    const seconds = response.headers.get('retry-after');
    const retryAfterSeconds = seconds !== null && /^\d{1,6}$/.test(seconds) ? Number(seconds) : undefined;
    const afterMs = (retryAfterSeconds ?? 0) * 1_000;
    if ((status >= 500 && !NO_ROOM.includes(code)) || (status === 429 && code !== 'answer-too-large')) {
      const said = code === undefined ? '' : ` (${code})`;
      return new Retryable(
        new UmbraUnreachableError(`${name} answered ${route} with ${status}${said}`, status),
        afterMs,
      );
    }
    if (code === undefined) throw new UmbraAnswerError(`${name} answered ${route} with ${status} and no code`);
    const refusal = new UmbraRefusalError(`${name} refused ${route}: ${code}`, {
      status,
      code,
      latestHeight,
      retryAfterSeconds,
    });
    if (code === 'height-ahead') return new Retryable(refusal, afterMs);
    throw refusal;
  }
}

/** The signal of a connection's requests, and what closes it: every request then fails with the reason. */
export const closable = (): { readonly closed: AbortSignal; readonly close: (reason?: Error) => void } => {
  const controller = new AbortController();
  return { closed: controller.signal, close: (reason = new ConnectionClosedError()) => controller.abort(reason) };
};

const searchOf = (query: readonly (readonly [string, string])[]): string =>
  query.length === 0 ? '' : `?${query.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&')}`;

/** The system's code of a failed connection (`ECONNREFUSED`), and never the text around it. */
const reasonOf = (error: unknown): string => {
  const cause = error instanceof Error ? error.cause : undefined;
  return typeof cause === 'object' && cause !== null && 'code' in cause && /^[A-Z0-9_]{1,40}$/.test(String(cause.code))
    ? String(cause.code)
    : 'the connection failed';
};

const readBody = async (response: Response, maxBytes: number, what: string): Promise<Uint8Array> => {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new UmbraAnswerError(`${what} is longer than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const [only] = chunks;
  if (only !== undefined && chunks.length === 1) return only;
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
};

/** The code and the latest height of a refusal, in the core's envelope or a module's own. */
const refusalIn = (body: Uint8Array): { readonly code?: string; readonly latestHeight?: number } => {
  const outer = objectIn(body);
  const { code } =
    'error' in outer && typeof outer.error === 'object' && outer.error !== null
      ? { code: undefined, ...outer.error }
      : { code: undefined, ...outer };
  const latest = 'latest' in outer ? outer.latest : undefined;
  return {
    ...(typeof code === 'string' && /^[a-z0-9-]{1,64}$/.test(code) ? { code } : {}),
    ...(typeof latest === 'number' && Number.isSafeInteger(latest) && latest >= 0 ? { latestHeight: latest } : {}),
  };
};

const objectIn = (body: Uint8Array): object => {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body));
    return typeof value === 'object' && value !== null ? value : {};
  } catch {
    return {};
  }
};
