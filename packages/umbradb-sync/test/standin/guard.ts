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
import { Socket } from 'node:net';
import { afterEach, beforeEach } from 'vitest';

/**
 * The loopback ports a test may reach: those of every stand-in server started, the closed ones too, which an HTTP
 * client may still try once for a request that was cancelled.
 */
export const allowedPorts = new Set<number>();

const isAllowed = (host: string, port: number): boolean =>
  ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host) && allowedPorts.has(port);

/** Where a `Socket.connect` call goes; undefined for a path of this machine. */
const targetOf = (args: readonly unknown[]): { readonly host: string; readonly port: number } | undefined => {
  const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) {
    if ('path' in first && typeof first.path === 'string') return undefined;
    return {
      host: 'host' in first && typeof first.host === 'string' ? first.host : 'localhost',
      port: 'port' in first ? Number(first.port) : 0,
    };
  }
  return typeof first === 'string' && !/^\d+$/.test(first)
    ? undefined
    : { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(first) };
};

/**
 * Called once at the top of a test file: a test that fetches from, or opens a TCP connection to, anything but the
 * stand-in servers then fails, and the connection is not made.
 */
export const onlyLoopback = (): void => {
  const realFetch = globalThis.fetch;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the socket as `this`
  const realConnect: (this: Socket, ...args: never[]) => Socket = Socket.prototype.connect;
  let refused: string[] = [];

  beforeEach(() => {
    refused = [];
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (isAllowed(url.hostname, Number(url.port))) return realFetch(input, init);
      refused.push(url.host);
      return Promise.reject(new TypeError(`the test may not fetch from ${url.host}`));
    };
    Socket.prototype.connect = function (this: Socket, ...args: never[]): Socket {
      const target = targetOf(args);
      if (target === undefined || isAllowed(target.host, target.port)) return realConnect.apply(this, args);
      const named = `${target.host}:${target.port}`;
      refused.push(named);
      return this.destroy(new Error(`the test may not connect to ${named}`));
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    Socket.prototype.connect = realConnect;
    if (refused.length > 0) throw new Error(`the test reached for ${[...new Set(refused)].join(', ')}`);
  });
};
