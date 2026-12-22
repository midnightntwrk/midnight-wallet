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
import { ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { nodePlatform } from '../../../src/platform/node.js';
import type { Platform } from '../../../src/platform/platform.js';
import type { Timing } from '../../../src/umbradb/timing.js';
import { connectOn } from '../../../src/wiring/connect.js';
import type { ConnectOptions, UmbraConnection } from '../../../src/wiring/types.js';
import {
  hash32,
  type NewBlock,
  type StandIn,
  type StandInArea,
  type StandInBlock,
  StandInChain,
  type StandInTransaction,
  startStandIn,
} from '../../standin/index.js';
import { StandInDust, standInPlatform, StandInShielded } from '../../standin/private/index.js';
import { quick, until } from '../../umbradb/setup.js';
import { WindowArea } from './areas.js';
import { FakePort } from './port.js';

export const NETWORK = 'undeployed';
export const forks = { v9: ProtocolVersion.V9NativeForkVersion };
export const SEED = new Uint8Array(32).fill(7);

/** The waits of a wiring test: an advance every 40 ms, and a server that is silent for 1 s is away. */
export const brisk: Partial<Timing> = { advanceMs: 40, silenceMs: 1_000, passWatchdogMs: 3_000 };

/** One stand-in UmbraDB and node with one open connection. */
export interface World<Shielded extends StandInArea = WindowArea, Dust extends StandInArea = WindowArea> {
  readonly chain: StandInChain;
  readonly standIn: StandIn;
  readonly areas: { readonly shielded: Shielded; readonly dust: Dust };
  readonly connection: UmbraConnection;
  /** Every line the connection logged. */
  readonly lines: readonly string[];
  /** The requests of a path after `connect`. */
  readonly asked: (path: string) => ReturnType<StandIn['umbradb']['requestsOf']>;
}

/** The connection followed the chain to its last block: the frame of a block comes a moment after the block does. */
export const followed = ({ chain, connection }: Pick<World, 'chain' | 'connection'>): Promise<void> =>
  until(() => connection.blocks.height === chain.last.height);

const stops: (() => Promise<unknown>)[] = [];

/** Runs `stop` after the test, before what was started earlier. */
export const stopLater = (stop: () => Promise<unknown>): void => void stops.push(stop);

/** Stops everything the test started, the newest first. */
export const stopAll = async (): Promise<void> => {
  const stop = stops.pop();
  if (stop === undefined) return;
  await stop();
  await stopAll();
};

export const openConnection = async (
  standIn: StandIn,
  options: Partial<ConnectOptions> = {},
  timing: Partial<Timing> = {},
  platform: Platform = nodePlatform,
): Promise<{ readonly connection: UmbraConnection; readonly lines: readonly string[] }> => {
  const lines: string[] = [];
  const connection = await connectOn(platform, { ...quick, ...brisk, ...timing })({
    umbradbUrl: standIn.umbradb.url,
    nodeRpcUrl: standIn.node.url,
    networkId: NETWORK,
    ledger9From: forks.v9,
    retrySeconds: 0.05,
    onLog: (line) => void lines.push(line),
    ...options,
  });
  stopLater(() => connection.close());
  return { connection, lines };
};

/** How a world is started: what is left out is the default of `openConnection`. */
export interface GivenWorld {
  readonly chain?: StandInChain;
  readonly options?: Partial<ConnectOptions>;
  readonly timing?: Partial<Timing>;
  readonly platform?: Platform;
}

const worldOf = async <Shielded extends StandInArea, Dust extends StandInArea>(
  chain: StandInChain,
  areas: { readonly shielded: Shielded; readonly dust: Dust },
  given: GivenWorld,
  beforeConnect: (standIn: StandIn) => void = () => undefined,
): Promise<World<Shielded, Dust>> => {
  const standIn = await startStandIn({ chain, areas: [areas.shielded, areas.dust] });
  stopLater(() => standIn.close());
  beforeConnect(standIn);
  const opened = await openConnection(standIn, given.options, given.timing, given.platform);
  const atConnect = new Set(standIn.umbradb.requests);
  const asked: World['asked'] = (path) => standIn.umbradb.requestsOf(path).filter((request) => !atConnect.has(request));
  return { chain, standIn, areas, asked, ...opened };
};

/** A chain whose block times carry milliseconds, as UmbraDB gives them; the ledger has whole seconds. */
const preciseChain = (): StandInChain =>
  new StandInChain({ timeMs: Math.floor(Date.now() / 1000) * 1000 - 3_600_000 + 937 });

/** A world whose private areas give manifests alone, for parts with a fake port. */
export const startWorld = async (given: GivenWorld = {}): Promise<World> => {
  const chain = given.chain ?? preciseChain();
  FakePort.genesis = chain.at(0).hash;
  return worldOf(chain, { shielded: new WindowArea('shielded', chain), dust: new WindowArea('dust', chain) }, given);
};

export type PrivateWorld = World<StandInShielded, StandInDust>;

/** Adds a block six seconds after the last one, the time the private areas write into what was added to them. */
export const appendWhole = (
  { chain, standIn }: Pick<PrivateWorld, 'chain' | 'standIn'>,
  block: NewBlock = {},
): StandInBlock => standIn.append({ timeMs: chain.last.timeMs + 6_000, ...block });

/**
 * A world whose private areas hold real coins and trees, for parts with the package's own ports. A pass follows a match
 * at once.
 *
 * @param prepare Adds what the chain holds before the connection opens.
 */
export const startPrivateWorld = async (
  prepare: (areas: PrivateWorld['areas']) => void,
  given: GivenWorld = {},
): Promise<PrivateWorld> => {
  const chain = new StandInChain();
  const areas = { shielded: new StandInShielded(chain), dust: new StandInDust(chain) };
  const { platform } = standInPlatform();
  const options = { privacyBlocks: '0 0', ...given.options };
  return worldOf(chain, areas, { platform, ...given, options }, (standIn) => {
    standIn.umbradb.fault('/chain/parameters', { kind: 'edit', edit: areas.dust.editParameters });
    prepare(areas);
    appendWhole({ chain, standIn });
  });
};

/** A transaction named by a label, with one identifier. */
export const tx = (label: string, parts: Partial<StandInTransaction> = {}): StandInTransaction => ({
  hash: hash32(label),
  identifiers: [hash32(`identifier of ${label}`)],
  ...parts,
});

/** The next value of `read` that `isWanted` accepts. */
export const eventually = async <Value>(read: () => Value, isWanted: (value: Value) => boolean): Promise<Value> => {
  await until(() => isWanted(read()));
  return read();
};

/** Long enough for whatever would come at once to have come. */
export const aWhile = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
