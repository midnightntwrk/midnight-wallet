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
/**
 * A saved wallet: one value with everything its parts resume from. It names its chain and the heights of its parts, and
 * a digest of each piece, so a value that is cut, altered, of another chain or put together from two saves is refused.
 *
 * Layout: 8 bytes of magic, the format and the header's length (32 bits each, little-endian), the header's SHA-256, the
 * header (JSON), then the sections it lists, one after another.
 */
import { Array as EArray, Data, Either, Schema } from 'effect';
import type { SavedArea } from '../../private/types.js';
import { SavedDustStateSchema, type SavedDustPart } from '../dust/wallet.js';
import { SavedShieldedStateSchema, type SavedShieldedPart } from '../shielded/wallet.js';
import type { UmbraConnection } from '../types.js';
import { heightOf } from '../unshielded/movements.js';
import { snapshotFacts } from './snapshots.js';

export interface WalletParts {
  /** What each SDK wallet's `serializeState()` gives. */
  readonly snapshots: { readonly shielded: string; readonly unshielded: string; readonly dust: string };
  /** The transaction lifecycle store's `serializeState()`. */
  readonly lifecycle: string;
  /** The history storage's entries, as the application's storage serializes them. */
  readonly history: string;
  readonly shielded: SavedShieldedPart;
  readonly dust: SavedDustPart;
}

export type EnvelopeRefusal =
  | 'not an envelope'
  | 'newer format'
  | 'damaged'
  | 'other network'
  | 'other genesis'
  | 'other era'
  | 'different heights';

/** A saved wallet was refused: nothing of it is used, and the application starts a first sync. */
export class EnvelopeError extends Data.TaggedError('UmbraDb.Envelope')<{
  readonly reason: EnvelopeRefusal;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type EnvelopeChain = Pick<UmbraConnection, 'genesis' | 'eraFirstHeight'> & {
  readonly options: Pick<UmbraConnection['options'], 'networkId'>;
};

const MAGIC = new TextEncoder().encode('MNUMBRA\n');
const FORMAT = 1;
const DIGEST_BYTES = 32;
const HEADER_AT = MAGIC.length + 8 + DIGEST_BYTES;
/** This package, as a value it writes names it. */
export const WRITTEN_BY = '@midnightntwrk/wallet-sdk-umbradb-sync@0.0.1';

const AreaSchema = Schema.Struct({
  genesis: Schema.String,
  height: Schema.Number,
  eraFirstHeight: Schema.NullOr(Schema.Number),
  files: Schema.Record({
    key: Schema.String,
    value: Schema.Struct({ from: Schema.Number, rewritten: Schema.optional(Schema.Boolean) }),
  }),
  blobs: Schema.Array(Schema.String),
});

const HeaderSchema = Schema.Struct({
  writtenBy: Schema.String,
  networkId: Schema.String,
  genesis: Schema.String,
  eraFirstHeight: Schema.Number,
  heights: Schema.Struct({ shielded: Schema.Number, unshielded: Schema.Number, dust: Schema.Number }),
  areas: Schema.Struct({ shielded: AreaSchema, dust: AreaSchema }),
  sections: Schema.Array(Schema.Struct({ name: Schema.String, bytes: Schema.Number, sha256: Schema.String })),
});
type Header = Schema.Schema.Type<typeof HeaderSchema>;

const headerCodec = Schema.parseJson(HeaderSchema);
const shieldedStateCodec = Schema.parseJson(SavedShieldedStateSchema);
const dustStateCodec = Schema.parseJson(SavedDustStateSchema);
const jsonCodec = Schema.parseJson(Schema.Unknown);

type Sections = Readonly<Record<string, Uint8Array>>;

/**
 * One value of all the parts, which were taken at one moment.
 *
 * @throws EnvelopeError When the parts are of different heights.
 */
export const sealEnvelope = async (parts: WalletParts, chain: EnvelopeChain): Promise<Uint8Array> => {
  const heights = Either.getOrThrowWith(heightsOf(parts), (error) => error);
  const sections = Object.entries(sectionsOf(parts));
  const header: Header = {
    writtenBy: WRITTEN_BY,
    networkId: chain.options.networkId,
    genesis: chain.genesis,
    eraFirstHeight: chain.eraFirstHeight,
    heights,
    areas: { shielded: describeArea(parts.shielded.area), dust: describeArea(parts.dust.area) },
    sections: await Promise.all(
      sections.map(async ([name, bytes]) => ({ name, bytes: bytes.length, sha256: await digest(bytes) })),
    ),
  };
  const head = utf8(Schema.encodeSync(headerCodec)(header));
  const numbers = new DataView(new ArrayBuffer(8));
  numbers.setUint32(0, FORMAT, true);
  numbers.setUint32(4, head.length, true);
  return joined([
    MAGIC,
    new Uint8Array(numbers.buffer),
    fromHex(await digest(head)),
    head,
    ...sections.map(([, b]) => b),
  ]);
};

/**
 * The parts of a value `sealEnvelope` gave, once it is whole and of this connection's chain. It sends nothing.
 *
 * @throws EnvelopeError Naming the reason, for any other value.
 */
export const openEnvelope = async (bytes: Uint8Array, chain: EnvelopeChain): Promise<WalletParts> => {
  const header = await headerOf(bytes);
  const other = (reason: EnvelopeRefusal, what: string): EnvelopeError =>
    new EnvelopeError({ reason, message: `the saved wallet is of another ${what} than the connection` });
  if (header.networkId !== chain.options.networkId) throw other('other network', 'network');
  const genesis = [header.genesis, header.areas.shielded.genesis, header.areas.dust.genesis];
  if (genesis.some((one) => one !== chain.genesis)) throw other('other genesis', 'chain (its genesis differs)');
  if (header.eraFirstHeight !== chain.eraFirstHeight) throw other('other era', 'Dust era');

  const parts = Either.getOrThrowWith(partsOf(header, await wholeSections(bytes, header)), (error) => error);
  const heights = Either.getOrThrowWith(heightsOf(parts), (error) => error);
  const isSame = (['shielded', 'unshielded', 'dust'] as const).every((part) => heights[part] === header.heights[part]);
  if (!isSame) throw differentHeights('its parts are of other heights than it names');
  return parts;
};

const damaged = (what: string, cause?: unknown): EnvelopeError =>
  new EnvelopeError({ reason: 'damaged', message: `the saved wallet is damaged: ${what}`, cause });

const differentHeights = (what: string): EnvelopeError =>
  new EnvelopeError({ reason: 'different heights', message: `the saved wallet is refused: ${what}` });

const headerOf = async (bytes: Uint8Array): Promise<Header> => {
  if (!MAGIC.every((byte, index) => bytes[index] === byte)) {
    throw new EnvelopeError({
      reason: 'not an envelope',
      message: 'this is no saved wallet of this package: a snapshot of an SDK wallet cannot be resumed on UmbraDB',
    });
  }
  if (bytes.length < HEADER_AT) throw damaged('it ends in its first bytes');
  const numbers = new DataView(bytes.buffer, bytes.byteOffset + MAGIC.length, 8);
  const format = numbers.getUint32(0, true);
  if (format > FORMAT) {
    throw new EnvelopeError({
      reason: 'newer format',
      message: `the saved wallet has format ${format}; this version of the package reads up to ${FORMAT}`,
    });
  }
  if (format !== FORMAT) throw damaged('it names no format');
  const head = bytes.subarray(HEADER_AT, HEADER_AT + numbers.getUint32(4, true));
  if ((await digest(head)) !== toHex(bytes.subarray(HEADER_AT - DIGEST_BYTES, HEADER_AT))) {
    throw damaged('its header is not the one written');
  }
  return Either.getOrThrowWith(Schema.decodeUnknownEither(headerCodec)(text(head)), (cause) =>
    damaged('its header has another form', cause),
  );
};

/** Every section, by name, each with the length and digest the header gives, and nothing after the last. */
const wholeSections = async (bytes: Uint8Array, header: Header): Promise<Sections> => {
  const start = HEADER_AT + new DataView(bytes.buffer, bytes.byteOffset).getUint32(MAGIC.length + 4, true);
  const [end, placed] = EArray.mapAccum(header.sections, start, (at, { name, bytes: length, sha256 }) => [
    at + length,
    { name, sha256, content: bytes.subarray(at, at + length) },
  ]);
  if (end !== bytes.length) throw damaged('its length is not the one written');
  await Promise.all(
    placed.map(async ({ name, sha256, content }) => {
      if ((await digest(content)) !== sha256) throw damaged(`${name} is not the one written`);
    }),
  );
  return Object.fromEntries(placed.map(({ name, content }) => [name, content]));
};

const sectionsOf = ({ snapshots, lifecycle, history, shielded, dust }: WalletParts): Sections => ({
  'snapshot/shielded': utf8(snapshots.shielded),
  'snapshot/unshielded': utf8(snapshots.unshielded),
  'snapshot/dust': utf8(snapshots.dust),
  lifecycle: utf8(lifecycle),
  history: utf8(history),
  'package/shielded': utf8(Schema.encodeSync(shieldedStateCodec)(shielded.state)),
  'package/dust': utf8(Schema.encodeSync(dustStateCodec)(dust.state)),
  ...areaSections(shielded.area),
  ...areaSections(dust.area),
});

const areaSections = ({ area, state, files, blobs }: SavedArea): Sections => ({
  [`${area}/state`]: utf8(JSON.stringify(state ?? null)),
  ...Object.fromEntries(Object.entries(files).map(([name, { bytes }]) => [`${area}/file/${name}`, bytes])),
  ...Object.fromEntries(Object.entries(blobs).map(([key, bytes]) => [`${area}/blob/${key}`, bytes])),
});

const describeArea = ({ genesis, height, eraFirstHeight, files, blobs }: SavedArea): Header['areas']['dust'] => ({
  genesis,
  height,
  eraFirstHeight,
  files: Object.fromEntries(
    Object.entries(files).map(([name, { from, rewritten }]) => [
      name,
      { from, ...(rewritten === undefined ? {} : { rewritten }) },
    ]),
  ),
  blobs: Object.keys(blobs),
});

const partsOf = (header: Header, sections: Sections): Either.Either<WalletParts, EnvelopeError> =>
  Either.gen(function* () {
    const section = (name: string): Either.Either<Uint8Array, EnvelopeError> =>
      Either.fromNullable(sections[name], () => damaged(`it has no ${name}`));
    const string = (name: string): Either.Either<string, EnvelopeError> => Either.map(section(name), text);
    const decoded = <Value>(name: string, codec: Schema.Schema<Value, string>): Either.Either<Value, EnvelopeError> =>
      Either.flatMap(string(name), (json) =>
        Either.mapLeft(Schema.decodeUnknownEither(codec)(json), (cause) => damaged(`${name} has another form`, cause)),
      );
    const areaOf = (area: SavedArea['area']): Either.Either<SavedArea, EnvelopeError> =>
      Either.gen(function* () {
        const { genesis, height, eraFirstHeight, files, blobs } = header.areas[area];
        const contents = yield* Either.all(
          Object.fromEntries(Object.keys(files).map((name) => [name, section(`${area}/file/${name}`)])),
        );
        return {
          area,
          genesis,
          height,
          eraFirstHeight,
          files: Object.fromEntries(
            Object.entries(files).map(([name, { from, rewritten }]) => [
              name,
              { from, bytes: contents[name] ?? new Uint8Array(), ...(rewritten === undefined ? {} : { rewritten }) },
            ]),
          ),
          blobs: yield* Either.all(
            Object.fromEntries(blobs.map((key) => [key, section(`${area}/blob/${key}`)] as const)),
          ),
          state: yield* decoded(`${area}/state`, jsonCodec),
        };
      });
    return {
      snapshots: {
        shielded: yield* string('snapshot/shielded'),
        unshielded: yield* string('snapshot/unshielded'),
        dust: yield* string('snapshot/dust'),
      },
      lifecycle: yield* string('lifecycle'),
      history: yield* string('history'),
      shielded: { state: yield* decoded('package/shielded', shieldedStateCodec), area: yield* areaOf('shielded') },
      dust: { state: yield* decoded('package/dust', dustStateCodec), area: yield* areaOf('dust') },
    };
  });

/**
 * The height each part resumes from. A part's private state, the package's own and the SDK's snapshot must be of one
 * pass: the Dust snapshot names the pass's height, the shielded one a height the following reached since.
 */
const heightsOf = ({ snapshots, shielded, dust }: WalletParts): Either.Either<Header['heights'], EnvelopeError> =>
  Either.gen(function* () {
    const facts = yield* Either.all({
      shielded: snapshotFacts(snapshots.shielded),
      unshielded: snapshotFacts(snapshots.unshielded),
      dust: snapshotFacts(snapshots.dust),
    }).pipe(Either.mapLeft((cause) => damaged('a wallet snapshot has another form', cause)));
    const { block, history } = shielded.state;
    const isWhole =
      block.height === shielded.area.height &&
      facts.shielded.offset >= (block.complete ? block.height : block.height - 1) &&
      (history.start === undefined || history.start.height <= block.height) &&
      dust.state.block.height === dust.area.height &&
      facts.dust.offset === dust.area.height;
    if (!isWhole) return yield* Either.left(differentHeights('its parts were not saved at one moment'));
    return {
      shielded: block.height,
      unshielded: Math.max(0, heightOf(facts.unshielded.appliedId)),
      dust: dust.area.height,
    };
  });

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const digest = async (bytes: Uint8Array): Promise<string> =>
  toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))));

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

const joined = (pieces: readonly Uint8Array[]): Uint8Array => {
  const whole = new Uint8Array(pieces.reduce((size, { length }) => size + length, 0));
  pieces.reduce((at, piece) => {
    whole.set(piece, at);
    return at + piece.length;
  }, 0);
  return whole;
};
