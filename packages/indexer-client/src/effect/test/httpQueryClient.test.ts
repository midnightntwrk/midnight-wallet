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
import { Cause, Effect, Exit } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientError, ServerError } from '@midnightntwrk/wallet-sdk-utilities/networking';
import { TransactionHistoryDetail } from '../../graphql/queries/TransactionHistoryDetail.js';
import * as QueryClient from '../QueryClient.js';
import * as HttpQueryClient from '../HttpQueryClient.js';

describe('HttpQueryClient', () => {
  describe('layer', () => {
    // Ensures that we cannot construct a layer for HttpQueryClient when we use common incorrect URI schemes.
    it.each(['ftp:', 'mailto:', 'ws:', 'wss:', 'file:'])(
      'should fail when constructed with %s as the URI scheme',
      async (scheme) => {
        await Effect.gen(function* () {
          // We should never be able to resolve a QueryClient since the configuration used to create the
          // associated HttpQueryClient layer is invalid with the protocol schemes being used.
          return yield* QueryClient.QueryClient;
        }).pipe(
          Effect.flatMap((_) => Effect.fail('Unexpectedly resolved a QueryClient')),
          Effect.provide(HttpQueryClient.layer({ url: `${scheme}//localhost.com` })),
          // Ensure the reported invalid protocol scheme is the one used.
          Effect.catchTag('InvalidProtocolSchemeError', (err) =>
            err.invalidScheme !== scheme
              ? Effect.fail(`Expected '${scheme}' but received '${err.invalidScheme}'`)
              : Effect.succeed(void 0),
          ),
          Effect.scoped,
          Effect.runPromise,
        );
      },
    );
  });

  describe('query', () => {
    // The layer takes only a URL, and graphql-http sends through the global `fetch`, so the fake indexer stands in
    // there: it answers every request with the same status and records how many it received.
    const indexerAnswering = (status: number, statusText: string) => {
      const fetch = vi.fn(() => Promise.resolve(new Response(null, { status, statusText })));
      vi.stubGlobal('fetch', fetch);
      return fetch;
    };

    const lookUpTransaction = TransactionHistoryDetail.run({ transactionHash: '00' }).pipe(
      Effect.provide(HttpQueryClient.layer({ url: 'http://127.0.0.1:8088/api/v4/graphql' })),
      Effect.scoped,
    );

    const failureOf = <A, E>(exit: Exit.Exit<A, E>): unknown =>
      Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should fail a 429 with ServerError after one request, so rate limiting is treated as temporary', async () => {
      const fetch = indexerAnswering(429, 'Too Many Requests');

      const exit = await Effect.runPromiseExit(lookUpTransaction);

      expect(failureOf(exit)).toBeInstanceOf(ServerError);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      [400, 'Bad Request'],
      [404, 'Not Found'],
    ])(
      'should fail a %i with ClientError after one request, because the request itself is refused',
      async (status, statusText) => {
        const fetch = indexerAnswering(status, statusText);

        const exit = await Effect.runPromiseExit(lookUpTransaction);

        expect(failureOf(exit)).toBeInstanceOf(ClientError);
        expect(fetch).toHaveBeenCalledTimes(1);
      },
    );

    it('should return the data of a response with no body property, because fetch on React Native does not provide one', async () => {
      const data = { transactions: [] };
      const response = Response.json({ data }, { headers: { 'content-type': 'application/graphql-response+json' } });
      Object.defineProperty(response, 'body', { value: undefined });
      vi.stubGlobal('fetch', () => Promise.resolve(response));

      const exit = await Effect.runPromiseExit(lookUpTransaction);

      expect(exit).toEqual(Exit.succeed(data));
    });

    it('should send a request answered 503 four times in all before failing with ServerError, because the client allows up to three transport retries on a gateway error', async () => {
      const fetch = indexerAnswering(503, 'Service Unavailable');

      const exit = await Effect.runPromiseExit(lookUpTransaction);

      expect(failureOf(exit)).toBeInstanceOf(ServerError);
      expect(fetch).toHaveBeenCalledTimes(4);
    });
  });
});
