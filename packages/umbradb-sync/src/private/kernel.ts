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
import type { Platform } from '../platform/platform.js';
import { Kernel } from '../vendor/universal-client/scan/web/kernel.js';
import type { TreeHash } from '../vendor/umbradb/private-sync/merkle/index.js';
import { kernelTreeHash } from './tree.js';

const kernels = new WeakMap<Platform, Promise<Kernel>>();

/** The platform's scan kernel on the calling thread, one instance for every wallet. */
export const openKernel = (platform: Platform): Promise<Kernel> => {
  const opened = kernels.get(platform) ?? platform.scanKernel().then((module) => new Kernel(module));
  kernels.set(platform, opened);
  return opened;
};

export const openTreeHash = async (platform: Platform): Promise<TreeHash> => kernelTreeHash(await openKernel(platform));
