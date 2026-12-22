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
import type { Meter, MeterTotals, RequestRecord } from './types.js';

interface Sum {
  readonly requests: number;
  readonly bytesUp: number;
  readonly bytesDown: number;
}

const NOTHING: Sum = { requests: 0, bytesUp: 0, bytesDown: 0 };

const plus = (sum: Sum, request: RequestRecord): Sum => ({
  requests: sum.requests + 1,
  bytesUp: sum.bytesUp + request.bytesUp,
  bytesDown: sum.bytesDown + request.bytesDown,
});

/** A route with every number in its path as `*`, so the totals have one entry a route and not one a height. */
const routeKind = ({ server, route }: RequestRecord): string => {
  const kind = route.replace(/\/\d+(?=\/|$)/g, '/*');
  return server === 'node' ? `node ${kind}` : kind;
};

/** Counts the bodies of every request, both ways. */
export const createMeter = (): Meter => {
  const byRoute = new Map<string, Sum>();
  const listeners = new Set<(request: RequestRecord) => void>();
  let all = NOTHING;
  return {
    record: (request) => {
      const kind = routeKind(request);
      all = plus(all, request);
      byRoute.set(kind, plus(byRoute.get(kind) ?? NOTHING, request));
      for (const listener of listeners) listener(request);
    },
    totals: (): MeterTotals => ({ ...all, byRoute: new Map(byRoute) }),
    onRecord: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};
