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
import { hash32, refusal, type StandInArea } from '../standin/index.js';

/** An area with one file, `commitments`, answered by range as UmbraDB answers it, at most `partBytes` at a time. */
export const fileArea = (file: { bytes: Uint8Array; etag?: string; partBytes?: number }): StandInArea => ({
  area: 'shielded',
  generations: () => undefined,
  answer: ({ path, headers }) => {
    if (!path.endsWith('/file/commitments')) return undefined;
    const { bytes, partBytes = 8_388_608 } = file;
    const etag = file.etag ?? hash32(Buffer.from(bytes).toString('hex'));
    const [, first = '', last = ''] = /^bytes=(\d+)-(\d*)$/.exec(headers['range'] ?? '') ?? [];
    const start = Number(first);
    if (start >= bytes.length) {
      const refused = refusal(416, 'range-not-satisfiable');
      return { ...refused, headers: { etag: `"${etag}"`, 'content-range': `bytes */${bytes.length}` } };
    }
    if (headers['if-match'] !== undefined && headers['if-match'] !== `"${etag}"`) {
      return refusal(412, 'precondition-failed');
    }
    const end = Math.min(last === '' ? bytes.length : Number(last) + 1, bytes.length, start + partBytes);
    return {
      status: 206,
      headers: { etag: `"${etag}"`, 'content-range': `bytes ${start}-${end - 1}/${bytes.length}` },
      body: bytes.slice(start, end),
    };
  },
});
