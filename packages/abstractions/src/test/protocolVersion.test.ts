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
import { Schema } from 'effect';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as ProtocolVersion from '../ProtocolVersion.js';

describe('ProtocolVersion', () => {
  describe('is', () => {
    it('should return true for valid values', () => {
      expect(ProtocolVersion.is(100n)).toBeTruthy();
      expect(ProtocolVersion.is(ProtocolVersion.ProtocolVersion(100n))).toBeTruthy();
    });

    it('should return false for invalid values', () => {
      expect(ProtocolVersion.is('some-string')).toBeFalsy();
      expect(ProtocolVersion.is(100)).toBeFalsy();
      expect(ProtocolVersion.is(100.0)).toBeFalsy();
      expect(ProtocolVersion.is({ protocolVersion: 100n })).toBeFalsy();
    });
  });

  describe('V9NativeForkVersion', () => {
    it('is the version a midnight-node 2.x reports on its ledger events, 2000000', () => {
      expect(ProtocolVersion.V9NativeForkVersion).toBe(2_000_000n);
      expect(ProtocolVersion.is(ProtocolVersion.V9NativeForkVersion)).toBeTruthy();
    });

    it('lies strictly inside the supported range, so it splits it into two non-empty epochs', () => {
      expect(ProtocolVersion.V9NativeForkVersion).toBeGreaterThan(ProtocolVersion.MinSupportedVersion);
      expect(ProtocolVersion.V9NativeForkVersion).toBeLessThan(ProtocolVersion.MaxSupportedVersion);
    });
  });

  describe('V10NativeForkVersion', () => {
    it('is the version a midnight-node 3.x reports on its ledger events, 3000000', () => {
      expect(ProtocolVersion.V10NativeForkVersion).toBe(3_000_000n);
      expect(ProtocolVersion.is(ProtocolVersion.V10NativeForkVersion)).toBeTruthy();
    });

    it('lies above V9NativeForkVersion and below MaxSupportedVersion, so neither epoch it bounds is empty', () => {
      expect(ProtocolVersion.V10NativeForkVersion).toBeGreaterThan(ProtocolVersion.V9NativeForkVersion);
      expect(ProtocolVersion.V10NativeForkVersion).toBeLessThan(ProtocolVersion.MaxSupportedVersion);
    });
  });

  it.each([ProtocolVersion.MinSupportedVersion, ProtocolVersion.MaxSupportedVersion])(
    'should be encodable and decodable',
    (input) => {
      const encodedString = Schema.encodeSync(ProtocolVersion.ProtocolVersionSchema)(input);

      expect(encodedString).toBe(Number(input).toString());

      const protocolVersion = Schema.decodeSync(ProtocolVersion.ProtocolVersionSchema)(encodedString);

      expect(ProtocolVersion.is(protocolVersion)).toBeTruthy();
      expect(protocolVersion).toBe(input);
    },
  );
});

describe('ForkSchedule', () => {
  it('names where each ledger version after the first begins, keyed by ledger version', () => {
    const schedule: ProtocolVersion.ForkSchedule = {
      v9: ProtocolVersion.V9NativeForkVersion,
      v10: ProtocolVersion.V10NativeForkVersion,
    };
    expect(schedule.v9).toBe(ProtocolVersion.V9NativeForkVersion);
    expect(schedule.v10).toBe(ProtocolVersion.V10NativeForkVersion);
  });

  it('requires where ledger-v10 begins, because a wrong guess decides which ledger version reads the chain', () => {
    // A type-level fact: the directive fails the typecheck unless leaving `v10` out is a compile error.
    // @ts-expect-error -- `v10` is required.
    const withoutV10: ProtocolVersion.ForkSchedule = { v9: ProtocolVersion.V9NativeForkVersion };
    expect(withoutV10.v9).toBe(ProtocolVersion.V9NativeForkVersion);
  });

  it('has no entry for ledger-v8, which begins at MinSupportedVersion', () => {
    // A type-level fact stated as a value: were `v8` a key, this annotation would be `true` and the assignment would
    // not compile.
    const v8Scheduled: 'v8' extends keyof ProtocolVersion.ForkSchedule ? true : false = false;
    expect(v8Scheduled).toBe(false);
  });
});

describe('NativeForkSchedule', () => {
  it('has ledger-v9 begin at V9NativeForkVersion and ledger-v10 at V10NativeForkVersion, the versions the 2.x and 3.x runtimes report', () => {
    expect(ProtocolVersion.NativeForkSchedule).toStrictEqual({
      v9: ProtocolVersion.V9NativeForkVersion,
      v10: ProtocolVersion.V10NativeForkVersion,
    });
  });

  it('is a ForkSchedule, so a configuration can name it where it would otherwise write the literal', () => {
    const schedule: ProtocolVersion.ForkSchedule = ProtocolVersion.NativeForkSchedule;
    expect(schedule.v9).toBe(ProtocolVersion.V9NativeForkVersion);
    expect(schedule.v10).toBe(ProtocolVersion.V10NativeForkVersion);
  });
});

describe('V9NativeForkSchedule', () => {
  it('is NativeForkSchedule under the name it shipped with, so a configuration that names it keeps compiling', () => {
    expect(ProtocolVersion.V9NativeForkSchedule).toStrictEqual({
      v9: ProtocolVersion.V9NativeForkVersion,
      v10: ProtocolVersion.V10NativeForkVersion,
    });
    expect(ProtocolVersion.V9NativeForkSchedule).toBe(ProtocolVersion.NativeForkSchedule);
  });
});

describe('epochIn', () => {
  const { MinSupportedVersion: min, MaxSupportedVersion: max, ProtocolVersion: version } = ProtocolVersion;
  const nodeLines: ProtocolVersion.ForkSchedule = { v9: version(2_000_000n), v10: version(3_000_000n) };

  it.each([
    { at: 0n, epoch: [min, 2_000_000n], ledger: 'ledger-v8' },
    { at: 1_999_999n, epoch: [min, 2_000_000n], ledger: 'ledger-v8' },
    { at: 2_000_000n, epoch: [2_000_000n, 3_000_000n], ledger: 'ledger-v9' },
    { at: 2_999_999n, epoch: [2_000_000n, 3_000_000n], ledger: 'ledger-v9' },
    { at: 3_000_000n, epoch: [3_000_000n, max], ledger: 'ledger-v10' },
    { at: max - 1n, epoch: [3_000_000n, max], ledger: 'ledger-v10' },
  ])('places $at in the $ledger epoch, bounded by the schedule entries either side of it', ({ at, epoch }) => {
    expect(ProtocolVersion.epochIn(version(at), nodeLines)).toStrictEqual(epoch);
  });

  it('has no ledger-v8 epoch when ledger-v9 begins at MinSupportedVersion', () => {
    const schedule: ProtocolVersion.ForkSchedule = { v9: min, v10: version(3_000_000n) };
    expect(ProtocolVersion.epochIn(min, schedule)).toStrictEqual([min, 3_000_000n]);
    expect(ProtocolVersion.epochIn(version(3_000_000n), schedule)).toStrictEqual([3_000_000n, max]);
  });

  it('has no ledger-v9 epoch when ledger-v10 begins where ledger-v9 does', () => {
    const schedule: ProtocolVersion.ForkSchedule = { v9: version(3_000_000n), v10: version(3_000_000n) };
    expect(ProtocolVersion.epochIn(version(2_999_999n), schedule)).toStrictEqual([min, 3_000_000n]);
    expect(ProtocolVersion.epochIn(version(3_000_000n), schedule)).toStrictEqual([3_000_000n, max]);
  });

  it('is one epoch over the whole supported range when every ledger version begins at MinSupportedVersion', () => {
    const schedule: ProtocolVersion.ForkSchedule = { v9: min, v10: min };
    expect(ProtocolVersion.epochIn(min, schedule)).toStrictEqual([min, max]);
    expect(ProtocolVersion.epochIn(version(3_000_000n), schedule)).toStrictEqual([min, max]);
  });

  const supported = fc.bigInt({ min, max: max - 1n }).map(version);
  const schedules = fc
    .tuple(supported, supported)
    .map(([a, b]): ProtocolVersion.ForkSchedule => (a <= b ? { v9: a, v10: b } : { v9: b, v10: a }));

  it('returns an epoch that contains the version it was asked about', () => {
    fc.assert(
      fc.property(schedules, supported, (schedule, at) => {
        expect(ProtocolVersion.withinRange(at, ProtocolVersion.epochIn(at, schedule))).toBe(true);
      }),
    );
  });

  it('bounds the epoch by the schedule: both ends are schedule boundaries, and none lies strictly inside it', () => {
    fc.assert(
      fc.property(schedules, supported, (schedule, at) => {
        const [start, end] = ProtocolVersion.epochIn(at, schedule);
        const boundaries = [min, schedule.v9, schedule.v10, max];
        expect(boundaries).toContain(start);
        expect(boundaries).toContain(end);
        expect(boundaries.filter((boundary) => start < boundary && boundary < end)).toStrictEqual([]);
      }),
    );
  });

  it('partitions the timeline: two versions get the same epoch or epochs that do not overlap', () => {
    fc.assert(
      fc.property(schedules, supported, supported, (schedule, a, b) => {
        const [startA, endA] = ProtocolVersion.epochIn(a, schedule);
        const [startB, endB] = ProtocolVersion.epochIn(b, schedule);
        const same = startA === startB && endA === endB;
        const disjoint = endA <= startB || endB <= startA;
        expect(same || disjoint).toBe(true);
      }),
    );
  });
});
