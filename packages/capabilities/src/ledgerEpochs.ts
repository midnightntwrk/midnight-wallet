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
import { Option } from 'effect';

/**
 * The range of protocol versions each ledger version reads on a chain, from where the chain says each hand-over is.
 *
 * @remarks
 *   An epoch that begins where the next one does is empty: ledger-v8 reads nothing of a chain whose `forks.v9` is the
 *   minimum supported version, and ledger-v9 nothing of one whose `forks.v10` is at `forks.v9`, so nothing is
 *   registered for them there. Ledger-v10's epoch runs from `forks.v10` and is never empty. Every registry the SDK keys
 *   by ledger version — proving backends, validators, ledger parameters codecs — takes its ranges from here, so they
 *   agree on where each ledger version begins.
 *
 *   Defined, like {@link ProtocolVersion.epochIn}, for a schedule of supported versions that do not decrease; what it
 *   returns for anything else is not.
 * @param forks Where each ledger version after the first begins, in ascending order.
 * @returns Each ledger version's range, absent where the chain has no epoch for it.
 */
export const ledgerEpochsOf = (
  forks: ProtocolVersion.ForkSchedule,
): Readonly<{
  v8: Option.Option<ProtocolVersion.ProtocolVersion.Range>;
  v9: Option.Option<ProtocolVersion.ProtocolVersion.Range>;
  v10: ProtocolVersion.ProtocolVersion.Range;
}> => ({
  v8:
    forks.v9 > ProtocolVersion.MinSupportedVersion
      ? Option.some(ProtocolVersion.epochIn(ProtocolVersion.MinSupportedVersion, forks))
      : Option.none(),
  v9: forks.v10 > forks.v9 ? Option.some(ProtocolVersion.epochIn(forks.v9, forks)) : Option.none(),
  v10: ProtocolVersion.epochIn(forks.v10, forks),
});
