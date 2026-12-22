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
import type { ServerResponse } from 'node:http';
import type { StandInAnswer } from './types.js';

/** What goes wrong with an answer. Every fault but `slow` and `edit` replaces the real one. */
export type Fault =
  /** The connection is cut without an answer. */
  | { readonly kind: 'down' }
  /** The real answer, as of the request's arrival, given after so many milliseconds or once the promise settles. */
  | { readonly kind: 'slow'; readonly until: number | Promise<unknown> }
  | { readonly kind: 'answer'; readonly answer: StandInAnswer }
  | { readonly kind: 'redirect'; readonly to: string }
  /** The real answer's text, changed. */
  | { readonly kind: 'edit'; readonly edit: (text: string) => string }
  /** The real answer's headers and the first half of its body, then the connection is cut. */
  | { readonly kind: 'cut' };

interface Planned {
  readonly route: string | RegExp;
  readonly fault: Fault;
  left: number;
}

/** The faults planned for a server's routes, the newest first. */
export class Faults {
  #planned: readonly Planned[] = [];

  /** @returns A function that ends the fault. */
  plan(route: string | RegExp, fault: Fault, times: number): () => void {
    const planned = { route, fault, left: times };
    this.#planned = [planned, ...this.#planned];
    return () => {
      this.#planned = this.#planned.filter((held) => held !== planned);
    };
  }

  /** The fault of the next answer of `route`, counted as given. */
  take(route: string): Fault | undefined {
    const planned = this.#planned.find(
      (held) => held.left > 0 && (typeof held.route === 'string' ? held.route === route : held.route.test(route)),
    );
    if (planned === undefined) return undefined;
    planned.left -= 1;
    return planned.fault;
  }
}

/** Sends `answer` with the fault applied. */
export const send = async (
  response: ServerResponse,
  answer: StandInAnswer,
  fault: Fault | undefined,
): Promise<number | undefined> => {
  if (fault?.kind === 'down') {
    response.destroy();
    return undefined;
  }
  if (fault?.kind === 'slow') {
    const { until } = fault;
    await (typeof until === 'number' ? new Promise((resolve) => setTimeout(resolve, until)) : until);
  }
  const given =
    fault?.kind === 'answer'
      ? fault.answer
      : fault?.kind === 'redirect'
        ? { status: 302, headers: { location: fault.to }, body: '' }
        : answer;
  const text = fault?.kind === 'edit' ? fault.edit(Buffer.from(given.body).toString()) : given.body;
  const body = Buffer.from(text);
  response.writeHead(given.status, { ...given.headers, 'content-length': body.length });
  if (fault?.kind === 'cut') {
    response.write(body.subarray(0, Math.floor(body.length / 2)), () => response.destroy());
  } else {
    response.end(body);
  }
  return given.status;
};
