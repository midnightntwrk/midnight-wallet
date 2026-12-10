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
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import * as QueryClient from '../QueryClient.js';

vi.mock('graphql-http', () => ({
  createClient: vi.fn(),
}));

describe('HttpQueryClient', () => {
  describe('layer', () => {
    it('disposes of underlying scoped client', async () => {
      const graphqlHTTP = await import('graphql-http');
      const SpiedHttpQueryClient = await import('../HttpQueryClient.js');

      const dispose = vi.fn();
      const spiedCreateClient = vi
        .spyOn(graphqlHTTP, 'createClient')
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any
        .mockImplementationOnce(() => ({ dispose }) as any);

      await Effect.gen(function* () {
        const client = yield* QueryClient.QueryClient;

        expect(client).toBeDefined();
      }).pipe(
        Effect.provide(SpiedHttpQueryClient.layer({ url: 'http://localhost.com' })),
        Effect.scoped,
        Effect.runPromise,
      );

      expect(spiedCreateClient).toHaveBeenCalled();
      expect(dispose).toHaveBeenCalled();
    });
  });

  describe('query', () => {
    /** Runs one query whose request fails with `networkError`, and returns the error the query fails with. */
    const failureOn = async (networkError: unknown) => {
      const graphqlHTTP = await import('graphql-http');
      const SpiedHttpQueryClient = await import('../HttpQueryClient.js');
      const { parse } = await import('graphql');

      vi.spyOn(graphqlHTTP, 'createClient').mockImplementationOnce(() => ({
        subscribe: (_request: unknown, sink: { error: (error: unknown) => void }) => {
          sink.error(networkError);
          return () => undefined;
        },
        dispose: () => undefined,
        iterate: () => {
          throw new Error('not used by a query');
        },
      }));

      return Effect.gen(function* () {
        const client = yield* QueryClient.QueryClient;
        return yield* client.query(parse('{ __typename }'), {});
      }).pipe(
        Effect.flip,
        Effect.provide(SpiedHttpQueryClient.layer({ url: 'http://localhost.com' })),
        Effect.scoped,
        Effect.runPromise,
      );
    };

    /** Runs one query against a server that answers every request with `status`, and returns the error it fails with. */
    const failureFor = (status: number, statusText: string) => failureOn({ response: { status, statusText } });

    it('should fail with a ServerError when the indexer rate-limits the request, because asking again later can succeed', async () => {
      const error = await failureFor(429, 'Too Many Requests');

      expect(error._tag).toBe('ServerError');
    });

    it('should fail with a ClientError when the indexer rejects the request itself, because asking again cannot succeed', async () => {
      const error = await failureFor(400, 'Bad Request');

      expect(error._tag).toBe('ClientError');
    });

    it.each([
      [500, 'Internal Server Error'],
      [503, 'Service Unavailable'],
    ])(
      'should fail with a ServerError when the indexer answers %i, because asking again later can succeed',
      async (status, statusText) => {
        const error = await failureFor(status, statusText);

        expect(error._tag).toBe('ServerError');
      },
    );

    it('should fail with a ClientError when the indexer answers 499, because every 4xx other than 429 rejects the request itself', async () => {
      const error = await failureFor(499, 'Client Closed Request');

      expect(error._tag).toBe('ClientError');
    });

    it('should fail with a ServerError when the request gets no response at all, because an unreachable indexer can come back', async () => {
      const error = await failureOn(new Error('fetch failed'));

      expect(error._tag).toBe('ServerError');
    });
  });
});
