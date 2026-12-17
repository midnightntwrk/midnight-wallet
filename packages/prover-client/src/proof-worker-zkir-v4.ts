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
 * The proof worker for ZKIR v4 circuits: ledger-v10's own circuits, generation 11. A worker of its own, so that the
 * zkir-v4 runtime is loaded only when such a circuit is proved.
 */
import { check, prove } from '@midnightntwrk/zkir-v4';
import { serveProofs } from './proof-worker-loop.js';

serveProofs({ check, prove });
