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
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { type DefaultShieldedConfiguration } from '@midnightntwrk/wallet-sdk-shielded';
import { exit } from 'process';
import { randomUUID } from 'node:crypto';
import { DockerComposeEnvironment, type StartedDockerComposeEnvironment, Wait } from 'testcontainers';
import { type StartedGenericContainer } from 'testcontainers/build/generic-container/started-generic-container';
import { type MidnightNetwork, sleep } from './helpers/network.js';
import { logger } from './logger.js';
import { NETWORK_PRESETS, type RemoteNetworkPreset } from '@midnightntwrk/wallet-sdk-testkit/core';
import { InMemoryTransactionHistoryStorage, NetworkId, ProtocolVersion } from '@midnightntwrk/wallet-sdk-abstractions';
import { WalletEntrySchema, mergeWalletEntries } from '@midnightntwrk/wallet-sdk-facade';
import { type DefaultV2Configuration as DefaultDustV2Configuration } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { type DefaultDustConfiguration } from '@midnightntwrk/wallet-sdk-dust-wallet';
import { buildTestEnvironmentVariables, getComposeDirectory } from '@midnightntwrk/wallet-sdk-utilities/testing';
import { type DefaultProvingConfiguration } from '@midnightntwrk/wallet-sdk-capabilities/proving';
import { type DefaultSubmissionConfiguration } from '@midnightntwrk/wallet-sdk-capabilities/submission';

export function useTestContainersFixture() {
  let fixture: TestContainersFixture | undefined;

  beforeAll(async () => {
    logger.info(`Spinning up ${process.env['NETWORK']} test environment...`);
    const uid = randomUUID();
    const network = process.env['NETWORK'] as MidnightNetwork;
    let composeEnvironment: StartedDockerComposeEnvironment;

    const envVarsToPass = ['APP_INFRA_SECRET'] as const;

    switch (network) {
      case 'undeployed': {
        const environmentVars = buildTestEnvironmentVariables(envVarsToPass, {
          additionalVars: {
            TESTCONTAINERS_UID: uid,
          },
        });

        composeEnvironment = await new DockerComposeEnvironment(getComposeDirectory(), 'docker-compose-dynamic.yml')
          .withWaitStrategy(`proof-server_${uid}`, Wait.forListeningPorts())
          .withWaitStrategy(`node_${uid}`, Wait.forListeningPorts())
          .withWaitStrategy(`indexer_${uid}`, Wait.forListeningPorts())
          .withEnvironment(environmentVars)
          .up();

        // wait for another block to be produced
        await sleep(6);
        break;
      }
      case 'devnet':
      case 'qanet':
      case 'preview':
      case 'preprod':
      case 'stagenet': {
        const environmentVars = buildTestEnvironmentVariables(envVarsToPass, {
          additionalVars: {
            TESTCONTAINERS_UID: uid,
            NETWORK_ID: network,
          },
        });

        composeEnvironment = await new DockerComposeEnvironment(
          getComposeDirectory(),
          'docker-compose-remote-dynamic.yml',
        )
          .withWaitStrategy(`proof-server_${uid}`, Wait.forLogMessage('Actix runtime found; starting in Actix runtime'))
          .withEnvironment(environmentVars)
          .withStartupTimeout(100_000)
          .up();
        break;
      }
      default: {
        logger.warn(`Unrecognized network: ${String(network)}`);
        exit(1);
      }
    }
    logger.info('Test environment started');
    fixture = new TestContainersFixture(composeEnvironment, uid);
  }, 120_000);

  afterAll(async () => {
    logger.info('Tearing down test environment...');
    await fixture?.down();
    logger.info('Test environment torn down');
  }, 60_000);

  return () => fixture!;
}

/**
 * The testkit's endpoint preset for a remote network, so the remote lanes reach the same hosts the testkit ships.
 *
 * `NETWORK` is read without parsing, so a name outside the presets is reported here rather than as a missing URL.
 */
const remotePreset = (network: Exclude<MidnightNetwork, 'undeployed'>): RemoteNetworkPreset => {
  if (!Object.hasOwn(NETWORK_PRESETS, network)) {
    throw new Error(`Unrecognized network: ${String(network)}`);
  }
  return NETWORK_PRESETS[network];
};

export class TestContainersFixture {
  public readonly composeEnvironment: StartedDockerComposeEnvironment;
  private readonly uid: string | undefined;

  constructor(composeEnvironment: StartedDockerComposeEnvironment, uid?: string) {
    this.composeEnvironment = composeEnvironment;
    this.uid = uid;
  }

  public async down() {
    await this.composeEnvironment.down({ timeout: 10_000, removeVolumes: true });
  }

  public static readonly PROOF_SERVER_PORT = 6300;
  public static readonly NODE_PORT_RPC = 9944;
  public static readonly INDEXER_PORT = 8088;
  static readonly network = process.env['NETWORK'] as MidnightNetwork;

  public getProofServerContainer(): StartedGenericContainer {
    return this.composeEnvironment.getContainer(`proof-server_${this.uid}`);
  }

  public getNodeContainer(): StartedGenericContainer {
    return this.composeEnvironment.getContainer(`node_${this.uid}`);
  }

  public getIndexerContainer(): StartedGenericContainer {
    return this.composeEnvironment.getContainer(`indexer_${this.uid}`);
  }

  public getProverUri(): string {
    const proofServerPort = this.getProofServerContainer().getMappedPort(TestContainersFixture.PROOF_SERVER_PORT);
    return `http://localhost:${proofServerPort}`;
  }

  private getIndexerPort(): number {
    return this.getIndexerContainer().getMappedPort(TestContainersFixture.INDEXER_PORT);
  }

  public getIndexerUri(): string {
    const network = TestContainersFixture.network;
    return network === 'undeployed'
      ? `http://localhost:${this.getIndexerPort()}/api/v3/graphql`
      : remotePreset(network).indexerHttpUrl;
  }

  public getIndexerWsUri(): string {
    const network = TestContainersFixture.network;
    return network === 'undeployed'
      ? `ws://localhost:${this.getIndexerPort()}/api/v4/graphql/ws`
      : remotePreset(network).indexerWsUrl;
  }

  public getNodeUri(): string {
    const network = TestContainersFixture.network;
    return network === 'undeployed'
      ? `ws://localhost:${this.getNodeContainer().getMappedPort(TestContainersFixture.NODE_PORT_RPC)}`
      : remotePreset(network).nodeUrl;
  }

  public getNetworkId(): NetworkId.NetworkId {
    const network = TestContainersFixture.network;
    return network === 'undeployed' ? NetworkId.NetworkId.Undeployed : remotePreset(network).networkId;
  }

  public getWalletConfig(): DefaultShieldedConfiguration &
    DefaultSubmissionConfiguration &
    DefaultProvingConfiguration {
    return {
      indexerClientConnection: {
        indexerHttpUrl: this.getIndexerUri(),
        indexerWsUrl: this.getIndexerWsUri(),
      },
      provingServerUrl: new URL(this.getProverUri()),
      relayURL: new URL(this.getNodeUri()),
      networkId: this.getNetworkId(),
      txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
      // The local stacks run the ledger-v10 node line from genesis, so the wallet reaches its V3 variant there; a
      // deployed network reports its own version. The final mainnet fork constants are still an open question.
      forks: ProtocolVersion.NativeForkSchedule,
    };
  }

  public getDustWalletConfig(): DefaultDustV2Configuration &
    Required<Pick<DefaultDustConfiguration, 'skipLedgerV8DustHistory'>> {
    return {
      // A fresh wallet on a remote network that crossed the v9 fork starts its Dust at the boundary, when the search
      // finds it, instead of replaying the ledger-v8 history; on a chain that runs ledger-v9 or later from its first
      // block there is nothing to skip.
      // The fork lane's fixture turns this off, because the replay is what it checks.
      skipLedgerV8DustHistory: true,
      networkId: this.getNetworkId(),
      costParameters: {
        feeBlocksMargin: 5,
      },
      txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
      indexerClientConnection: {
        indexerHttpUrl: this.getIndexerUri(),
      },
    };
  }
}
