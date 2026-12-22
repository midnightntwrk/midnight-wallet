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
import { UmbraAnswerError } from './errors.js';
import type { HttpAnswer, HttpClient } from './http.js';
import type { FileTail } from './types.js';

/** The most bytes a file route gives in one answer. */
const PART_BYTES = 8 * 1_048_576;

interface PublicFile {
  readonly path: string;
  readonly signal: AbortSignal | undefined;
}

/** What one answer brought: `bytes` from the byte asked on, and the file's size and tag. */
interface Part {
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly etag: string;
}

const tagOf = (answer: HttpAnswer, path: string): string => {
  const [, etag] = /^"([0-9a-f]{64})"$/.exec(answer.headers.get('etag') ?? '') ?? [];
  if (etag === undefined) throw new UmbraAnswerError(`${path} answered without the file's tag`);
  return etag;
};

/** Bytes from `start` on, up to `end` when it is given, under `etag` when it is given: at most one part of them. */
const readPart = async (
  http: HttpClient,
  { path, signal }: PublicFile,
  start: number,
  end: number | undefined,
  etag: string | undefined,
): Promise<Part> => {
  const answer = await http.send({
    path,
    headers: {
      range: `bytes=${start}-${end === undefined ? '' : end - 1}`,
      ...(etag === undefined ? {} : { 'if-match': `"${etag}"` }),
    },
    tells: 'the public files read, by range',
    maxBytes: PART_BYTES,
    also: 416,
    signal,
  });
  const given = tagOf(answer, path);
  if (etag !== undefined && given !== etag) throw new UmbraAnswerError(`${path} answered another version of the file`);
  const { body, headers, status } = answer;
  const contentRange = headers.get('content-range') ?? '';
  if (status === 416) {
    const [, size] = /^bytes \*\/(\d{1,15})$/.exec(contentRange) ?? [];
    if (size === undefined) throw new UmbraAnswerError(`${path} refused a range and did not say the file's size`);
    return { bytes: new Uint8Array(), size: Number(size), etag: given };
  }
  // A server or a cache that does not read ranges answers the whole file, which holds the bytes asked.
  if (status === 200) return { bytes: body.subarray(start, end), size: body.length, etag: given };
  const [first, last, size] = (/^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/.exec(contentRange) ?? [])
    .slice(1)
    .map(Number);
  if (first === undefined || last === undefined || size === undefined) {
    throw new UmbraAnswerError(`${path} answered a range and did not say which`);
  }
  if (
    first !== start ||
    last >= (end ?? size) ||
    last >= size ||
    body.length !== last - first + 1 ||
    body.length === 0
  ) {
    throw new UmbraAnswerError(`${path} answered another range than the one asked`);
  }
  return { bytes: body, size, etag: given };
};

const joined = (parts: readonly Uint8Array[]): Uint8Array => {
  const [only] = parts;
  if (only !== undefined && parts.length === 1) return only;
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
};

/** A file from byte `from` to its end, in parts under the first answer's tag. */
export const readFileTail = async (
  http: HttpClient,
  file: PublicFile,
  height: number,
  from: number,
): Promise<FileTail> => {
  const first = await readPart(http, file, from, undefined, undefined);
  if (first.size < from) throw new UmbraAnswerError(`${file.path} is shorter than the copy held`);
  const parts = [first.bytes];
  for (let at = from + first.bytes.length; at < first.size;) {
    const { bytes, size } = await readPart(http, file, at, undefined, first.etag);
    if (size !== first.size || bytes.length === 0) {
      throw new UmbraAnswerError(`${file.path} changed its size under one tag`);
    }
    parts.push(bytes);
    at += bytes.length;
  }
  return { bytes: joined(parts), size: first.size, etag: first.etag, height };
};

/** Bytes `[start, end)` of the version `etag` names, in parts. */
export const readFileRange = async (
  http: HttpClient,
  file: PublicFile,
  start: number,
  end: number,
  etag: string,
): Promise<Uint8Array> => {
  const parts: Uint8Array[] = [];
  for (let at = start; at < end;) {
    const { bytes } = await readPart(http, file, at, end, etag);
    if (bytes.length === 0) throw new UmbraAnswerError(`${file.path} is shorter than the range asked`);
    parts.push(bytes);
    at += bytes.length;
  }
  return joined(parts);
};
