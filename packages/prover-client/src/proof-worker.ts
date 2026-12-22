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
 * The proof worker for ZKIR v2 circuits: the wallet's own zswap and Dust circuits on ledger-v8 and ledger-v9, and
 * contract circuits compiled before compactc 0.36.0.
 */
import { check, prove } from '@midnightntwrk/zkir-v2';
import { serveProofs } from './proof-worker-loop.js';

serveProofs({ check, prove });
