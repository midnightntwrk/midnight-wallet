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
import type { DefaultConfiguration } from '@midnightntwrk/wallet-sdk-facade';

/**
 * The indexer address the facade's configuration type asks for and nothing here uses. It is a port of this machine
 * where nothing listens, so a request made to it by mistake fails at once and leaves the machine nowhere.
 *
 * @example
 *   ```typescript
 *   const configuration = { ...rest, indexerClientConnection: indexerPlaceholder };
 *   ```;
 */
export const indexerPlaceholder: DefaultConfiguration['indexerClientConnection'] = {
  indexerHttpUrl: 'http://127.0.0.1:9/api/v4/graphql',
  indexerWsUrl: 'ws://127.0.0.1:9/api/v4/graphql/ws',
};
