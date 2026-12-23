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
import type { Platform } from '../platform/platform.js';
import type { PrivacyBlocks } from '../ports/types.js';
import type { ConnectOptions, ResolvedOptions } from './types.js';

/** `"<blocks> <spread>"`: two whole numbers, one space between them, and nothing else. */
export const parsePrivacyBlocks = (text: string): PrivacyBlocks => {
  const [, blocks, spread] = /^(\d{1,6}) (\d{1,6})$/.exec(text) ?? [];
  if (blocks === undefined || spread === undefined) {
    throw new RangeError('privacyBlocks is "<blocks> <spread>", two whole numbers, for example "10 5"');
  }
  return { blocks: Number(blocks), spread: Number(spread) };
};

const httpAddress = (name: string, text: string): string => {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url === undefined || !['http:', 'https:'].includes(url.protocol) || url.search !== '' || url.hash !== '') {
    throw new RangeError(`${name} is an http or https address without a query`);
  }
  return url.href.replace(/\/+$/, '');
};

const wholeNumber = (name: string, value: number, least: number): number => {
  if (!Number.isSafeInteger(value) || value < least) {
    throw new RangeError(`${name} is a whole number from ${least}`);
  }
  return value;
};

/** The options with their defaults, each checked; a wrong one throws a `RangeError` that names it. */
export const resolveOptions = (options: ConnectOptions, platform: Platform): ResolvedOptions => {
  if (!/^[A-Za-z1-9-]+$/.test(options.networkId)) {
    throw new RangeError('networkId is the SDK’s id of the network, for example "preprod"');
  }
  const retrySeconds = options.retrySeconds ?? 30;
  if (!Number.isFinite(retrySeconds) || retrySeconds <= 0) throw new RangeError('retrySeconds is a number above 0');
  return {
    umbradbUrl: httpAddress('umbradbUrl', options.umbradbUrl),
    nodeRpcUrl: httpAddress('nodeRpcUrl', options.nodeRpcUrl),
    networkId: options.networkId,
    ledger9From: options.ledger9From ?? ProtocolVersion.V9NativeForkVersion,
    threads: wholeNumber('threads', options.threads ?? 8, 1),
    privacyBlocks: parsePrivacyBlocks(options.privacyBlocks ?? platform.privacyBlocks() ?? '0 0'),
    retrySeconds,
    dustAutoRead: options.dustAutoRead ?? false,
    maxBehindBlocks: wholeNumber('maxBehindBlocks', options.maxBehindBlocks ?? 5, 0),
    history: options.history ?? true,
    historyBeforeSession: options.historyBeforeSession ?? false,
    shielded: options.shielded ?? true,
  };
};
