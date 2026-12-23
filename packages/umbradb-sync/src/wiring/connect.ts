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
import { MidnightBech32m, UnshieldedAddress } from '@midnightntwrk/wallet-sdk-address-format';
import type { Platform } from '../platform/platform.js';
import { createUmbraClient } from '../umbradb/client.js';
import { UmbraRefusalError, UmbraUnreachableError } from '../umbradb/errors.js';
import { closable, HttpClient } from '../umbradb/http.js';
import { createMeter } from '../umbradb/meter.js';
import { messageOf, redact } from '../umbradb/redact.js';
import { defaultTiming, type Timing } from '../umbradb/timing.js';
import type { SyncArea, UmbraClient } from '../umbradb/types.js';
import { describeName, type Manifest, servesTable } from '../vendor/umbradb/private-sync/tables/index.js';
import { OpenConnection } from './connection.js';
import { createNode, isNetworkOf } from './node.js';
import { resolveOptions } from './options.js';
import { ConnectError, type ConnectOptions, type UmbraConnection } from './types.js';

/** What a wallet reads of each area: the files of these names, and the tables of those that have one. */
const READ = {
  shielded: ['commitments', 'nullifiers', 'paths', 'date-map'],
  dust: ['spends', 'paths', 'first-coins', 'first-coins-changes', 'generation-paths'],
} as const satisfies Record<SyncArea, readonly string[]>;

/** The Mainnet address of 32 zero bytes: nobody's, for asking whether a route answers. */
const NOBODY = 'mn_addr1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqrkymac';

/** The refusals that say a route or a part of it is not run by this UmbraDB. */
const NOT_SERVED = [
  'not-found',
  'identifiers-unavailable',
  'part-unavailable',
  'not-recorded',
  'before-start',
  'no-block',
  'height-not-stored',
];

const asConnectError = (error: unknown, server: 'umbradb' | 'node'): unknown => {
  const code =
    error instanceof UmbraUnreachableError
      ? (`${server}-unreachable` as const)
      : error instanceof UmbraRefusalError && NOT_SERVED.includes(error.code)
        ? 'module-not-served'
        : error instanceof Error && error.name.startsWith('Umbra')
          ? 'bad-response'
          : undefined;
  return code === undefined ? error : new ConnectError(code, messageOf(error), { cause: error });
};

/** The results of reads made at the same time, or the error of the first that failed, by their order here. */
const together = async <Reads extends readonly Promise<unknown>[]>(
  reads: readonly [...Reads],
): Promise<{ -readonly [Place in keyof Reads]: Awaited<Reads[Place]> }> => {
  const outcomes = await Promise.allSettled(reads);
  const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
  return Promise.all(reads);
};

const checkManifest = (area: SyncArea, manifest: Manifest, genesis: string): void => {
  if (manifest.genesis !== genesis) {
    throw new ConnectError('wrong-chain', `the ${area} files of UmbraDB are of another chain than its blocks`);
  }
  const missing = READ[area].find(
    (name) =>
      manifest.names[name] === undefined ||
      (describeName(`mod-${area}`, name).tableBytes !== undefined && !servesTable(manifest, name)),
  );
  if (missing !== undefined) {
    throw new ConnectError('module-not-served', `UmbraDB does not serve ${area} ${missing}, which a wallet reads`);
  }
};

/** That the routes a wallet needs later answer. Neither read is about anything of the wallet's. */
const probe = async (client: UmbraClient, networkId: string, height: number): Promise<void> => {
  const nobody = MidnightBech32m.parse(NOBODY).decode(UnshieldedAddress, 'mainnet');
  const address = MidnightBech32m.encode(networkId, nobody).asString();
  await together([
    client.unshieldedChanges(address, height, { tells: 'nothing' }).catch((error: unknown) => {
      // The one thing such a request can be refused for: the address is of another network.
      if (error instanceof UmbraRefusalError && error.code === 'invalid-request') {
        throw new ConnectError('wrong-chain', `UmbraDB does not take the unshielded addresses of ${networkId}`);
      }
      throw error;
    }),
    client.transactionsByIdentifier('00'.repeat(32), { tells: 'nothing' }),
  ]);
};

/** A hook of the application's: what it throws is not the package's to fail for. */
const hook =
  <Value>(call: ((value: Value) => void) | undefined): ((value: Value) => void) =>
  (value) => {
    try {
      call?.(value);
    } catch {
      // Nowhere to say it: the log is a hook too.
    }
  };

/**
 * `connect` for one platform. It resolves once every check passed, and rejects with a `ConnectError` that names the
 * first that did not; a wrong option throws a `RangeError`. Nothing stays open after a failure.
 */
export const connectOn =
  (platform: Platform, timing: Timing = defaultTiming) =>
  async (given: ConnectOptions): Promise<UmbraConnection> => {
    const options = resolveOptions(given, platform);
    const { networkId } = options;
    const own: Platform = given.fetch === undefined ? platform : { ...platform, fetch: given.fetch };
    const onLog = hook(given.onLog);
    const log = (line: string): void => onLog(redact(line));
    const meter = createMeter();
    meter.onRecord(hook(given.onRequest));
    const { closed, close } = closable();
    const shared = { fetch: own.fetch, timing, monotonic: own.monotonic, meter, closed };
    // Set once the connection is open: every manifest read from then on has to be of its chain and era.
    const watch: { connection?: OpenConnection } = {};
    const client = createUmbraClient({
      ...shared,
      baseUrl: options.umbradbUrl,
      onManifest: (_, { genesis, eraFirstHeight }) => watch.connection?.expectChain(genesis, eraFirstHeight),
    });
    const node = createNode({
      http: new HttpClient({ ...shared, server: 'node', baseUrl: options.nodeRpcUrl }),
      timing,
      monotonic: own.monotonic,
    });
    const atUmbraDb = <Read>(read: Promise<Read>): Promise<Read> =>
      read.catch((error: unknown) => {
        throw asConnectError(error, 'umbradb');
      });
    const atNode = <Read>(read: Promise<Read>): Promise<Read> =>
      read.catch((error: unknown) => {
        throw asConnectError(error, 'node');
      });

    try {
      const [head, chainName] = await together([atUmbraDb(client.head()), atNode(node.chainName())]);
      if (BigInt(head.protocolVersion) < options.ledger9From) {
        throw new ConnectError(
          'before-ledger-9',
          `the chain is on protocol version ${head.protocolVersion}, on ledger 8`,
        );
      }
      const [first, genesis] = await together([atUmbraDb(client.block(0, 'nothing')), atNode(node.genesis())]);
      if (first.hash !== genesis) {
        throw new ConnectError('wrong-chain', 'UmbraDB and the node are on two chains: their blocks 0 differ');
      }
      if (!isNetworkOf(chainName, networkId)) {
        throw new ConnectError('wrong-chain', `the node runs another network than ${networkId}`);
      }
      const [shielded, dust] = await atUmbraDb(
        together([
          options.shielded ? client.area('shielded').latestManifest() : Promise.resolve(undefined),
          client.area('dust').latestManifest(),
        ]),
      );
      if (shielded !== undefined) checkManifest('shielded', shielded, genesis);
      checkManifest('dust', dust, genesis);
      const { eraFirstHeight } = dust;
      if (eraFirstHeight === undefined) {
        throw new ConnectError('bad-response', 'the dust manifest does not say where its era begins');
      }
      const [parameters] = await atUmbraDb(
        together([client.parameters(head.height, 'nothing'), probe(client, networkId, head.height)]),
      );
      const connection = new OpenConnection({
        options,
        platform: own,
        timing,
        client,
        node,
        genesis,
        head,
        eraFirstHeight,
        parameters,
        onPrivateCall: given.onPrivateCall === undefined ? undefined : hook(given.onPrivateCall),
        onPass: hook(given.onPass),
        log,
        stopRequests: close,
      });
      await atUmbraDb(connection.follow());
      watch.connection = connection;
      return connection;
    } catch (error) {
      close();
      throw error;
    }
  };
