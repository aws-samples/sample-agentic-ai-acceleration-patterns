// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createHash } from 'crypto';
import { periodMinutesOf } from '../src/api/meters';
import { keys, recordId } from '../src/shared/keys';
import { isPeriodMinutes, PERIOD_MINUTES } from '../src/shared/usage-event';

describe('meter period (spec §4.1, ADR-0009)', () => {
  test('every allowed period divides an hour', () => {
    for (const minutes of PERIOD_MINUTES) {
      expect(60 % minutes).toBe(0);
    }
  });

  test('periodMinutesOf keeps an absent value at the fallback and refuses a non-divisor', () => {
    expect(periodMinutesOf(undefined, 60)).toBe(60);
    expect(periodMinutesOf(undefined, 15)).toBe(15);
    expect(periodMinutesOf(5, 60)).toBe(5);
    for (const bad of [0, 7, 45, 61, 1440, -5]) {
      expect(isPeriodMinutes(bad)).toBe(false);
      expect(() => periodMinutesOf(bad, 60)).toThrow();
    }
  });

  test('a 60-minute period keeps the key and the record id an hour had', () => {
    expect(keys.usage('t', 'a', '2026-11-18T12', 'm', 0).SK).toBe('2026-11-18T12#m#0000');
    expect(recordId('t', 'a', 'm', '2026-11-18T12', 0)).toBe(
      createHash('sha256').update(JSON.stringify(['t', 'a', 'm', '2026-11-18T12', 0])).digest('hex'),
    );
    expect(recordId('t', 'a', 'm', '2026-11-18T12:15', 0)).not.toBe(recordId('t', 'a', 'm', '2026-11-18T12', 0));
  });

  test('a shorter period sorts between its hour and the next', () => {
    const hour = keys.usage('t', 'a', '2026-11-18T12', 'm', 0).SK;
    const sub = keys.usage('t', 'a', '2026-11-18T12:15', 'm', 0).SK;
    const next = keys.usage('t', 'a', '2026-11-18T13', 'm', 0).SK;
    expect(sub.startsWith('2026-11-18T12')).toBe(true);
    expect([next, sub, hour].sort()).toEqual([hour, sub, next].sort());
    expect(sub < '2026-11-18T12~').toBe(true);
    expect(sub > '2026-11-18T12').toBe(true);
  });
});
