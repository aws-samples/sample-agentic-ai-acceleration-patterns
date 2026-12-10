// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { dedupe, ExistingRecord, MeterVersion, recountHour } from '../src/recount/rule';
import { formatMicros, parseValue } from '../src/shared/decimal';
import { type EnrichedUsageEvent, periodOf } from '../src/shared/usage-event';

let n = 0;
const ev = (overrides: Partial<EnrichedUsageEvent> = {}): EnrichedUsageEvent => ({
  eventId: `01JD00000000000000000${String(n++).padStart(5, '0')}`,
  tenantId: 'tenant-a',
  meterId: 'tokens',
  value: '10',
  time: '2026-11-18T12:05:00Z',
  applicationId: 'app-1',
  emitterId: '01JD0000000000000000000000',
  emitterAccountId: '111122223333',
  emitterRole: 'demo-ue-01JD0000000000000000000000',
  receivedAt: '2026-11-18T12:05:01Z',
  ...overrides,
});
const meters: Record<string, MeterVersion> = {
  tokens: { meterId: 'tokens', version: 1, rule: 'SUM', periodMinutes: 60 },
  calls: { meterId: 'calls', version: 3, rule: 'COUNT', periodMinutes: 60 },
  peak: { meterId: 'peak', version: 1, rule: 'MAX', periodMinutes: 60 },
  users: { meterId: 'users', version: 1, rule: 'UNIQUE_COUNT', periodMinutes: 60 },
  quick: { meterId: 'quick', version: 1, rule: 'SUM', periodMinutes: 15 },
};
const meterAt = (id: string): MeterVersion | undefined => meters[id];

describe('decimal arithmetic (spec §4.8)', () => {
  test('sums are exact at 6 fractional digits', () => {
    expect(formatMicros(parseValue('0.1') + parseValue('0.2'))).toBe('0.3');
    expect(formatMicros(parseValue('999999999999.999999'))).toBe('999999999999.999999');
    expect(() => parseValue('1e3')).toThrow(RangeError);
  });
});

describe('dedupe (spec §4.9 step 1, P-5)', () => {
  test('one event per (applicationId, tenantId, eventId); the earliest receivedAt wins', () => {
    const first = ev({ eventId: '01JD0000000000000000000AAA', value: '5', receivedAt: '2026-11-18T12:05:00Z' });
    const retry = { ...first, value: '7', receivedAt: '2026-11-18T12:06:00Z' };
    expect(dedupe([retry, first])).toEqual([first]);
  });

  test('another application with the same event id is a different event', () => {
    const a = ev({ eventId: '01JD0000000000000000000BBB' });
    const b = { ...a, applicationId: 'app-2' };
    expect(dedupe([a, b])).toHaveLength(2);
  });

  test('ties on receivedAt break on canonical JSON, whatever the read order', () => {
    const a = ev({ eventId: '01JD0000000000000000000CCC', value: '1' });
    const b = { ...a, value: '2' };
    expect(dedupe([a, b])).toEqual(dedupe([b, a]));
    expect(dedupe([b, a])[0].value).toBe('1');
  });
});

describe('recountHour (spec §4.9, ADR-0003)', () => {
  const events = [
    ev({ value: '10' }),
    ev({ value: '2.5' }),
    ev({ meterId: 'calls' }),
    ev({ meterId: 'calls' }),
    ev({ meterId: 'peak', value: '4' }),
    ev({ meterId: 'peak', value: '9' }),
    ev({ meterId: 'users', value: 'u1' as string }),
  ];

  test('a first count writes one HOURLY per group under each meter rule', () => {
    const records = recountHour(events.filter((e) => e.meterId !== 'users'), [], meterAt);
    expect(records.map((r) => [r.meterId, r.kind, r.seq, r.quantity, r.total, r.eventCount])).toEqual([
      ['calls', 'HOURLY', 0, '2', '2', 2],
      ['peak', 'HOURLY', 0, '9', '9', 2],
      ['tokens', 'HOURLY', 0, '12.5', '12.5', 2],
    ]);
  });

  test('the same objects and records write nothing (P-4)', () => {
    const subset = events.filter((e) => e.meterId === 'tokens');
    const first = recountHour(subset, [], meterAt);
    const existing: ExistingRecord[] = first.map((r) => ({ ...r }));
    expect(recountHour([...subset, ...subset], existing, meterAt)).toEqual([]);
  });

  test('a late event gives an ADJUSTMENT for the difference, with the new total (P-7)', () => {
    const subset = events.filter((e) => e.meterId === 'tokens');
    const existing: ExistingRecord[] = recountHour(subset, [], meterAt).map((r) => ({ ...r }));
    const late = ev({ value: '0.25', receivedAt: '2026-11-18T13:40:00Z' });
    expect(recountHour([...subset, late], existing, meterAt)).toEqual([
      expect.objectContaining({ kind: 'ADJUSTMENT', seq: 1, quantity: '0.25', total: '12.75', eventCount: 3 }),
    ]);
  });

  test('a group whose meter has no version at the hour is skipped', () => {
    expect(recountHour([ev({ meterId: 'gone' })], [], meterAt)).toEqual([]);
  });

  test('UNIQUE_COUNT counts distinct values', () => {
    const users = [ev({ meterId: 'users', value: '1' }), ev({ meterId: 'users', value: '1' }), ev({ meterId: 'users', value: '2' })];
    expect(recountHour(users, [], meterAt)[0].quantity).toBe('2');
  });
});

describe('periodOf (spec §4.7, ADR-0009)', () => {
  test('60 minutes is the hour key', () => {
    expect(periodOf('2026-11-18T12:59:59.999Z', 60)).toBe('2026-11-18T12');
  });

  test('a shorter period is the clock-aligned start of its slice', () => {
    expect(periodOf('2026-11-18T12:00:00Z', 15)).toBe('2026-11-18T12:00');
    expect(periodOf('2026-11-18T12:14:59Z', 15)).toBe('2026-11-18T12:00');
    expect(periodOf('2026-11-18T12:15:00Z', 15)).toBe('2026-11-18T12:15');
    expect(periodOf('2026-11-18T12:59:00Z', 20)).toBe('2026-11-18T12:40');
    expect(periodOf('2026-11-18T12:07:30Z', 1)).toBe('2026-11-18T12:07');
  });
});

describe('recountHour with periods (spec §4.9, ADR-0009)', () => {
  const quick = (time: string, value = '1'): EnrichedUsageEvent => ev({ meterId: 'quick', value, time });

  test('a 15-minute meter writes one record per period; an hourly meter one per hour', () => {
    const records = recountHour(
      [quick('2026-11-18T12:01:00Z', '2'), quick('2026-11-18T12:14:00Z', '3'), quick('2026-11-18T12:20:00Z', '4'), ev({ value: '10' })],
      [],
      meterAt,
    );
    expect(records.map((r) => [r.meterId, r.period, r.periodMinutes, r.quantity])).toEqual([
      ['quick', '2026-11-18T12:00', 15, '5'],
      ['quick', '2026-11-18T12:15', 15, '4'],
      ['tokens', '2026-11-18T12', 60, '10'],
    ]);
  });

  test('a late event adjusts only its own period', () => {
    const first = recountHour([quick('2026-11-18T12:01:00Z'), quick('2026-11-18T12:20:00Z')], [], meterAt);
    const existing: ExistingRecord[] = first.map((r) => ({ ...r }));
    const late = quick('2026-11-18T12:02:00Z', '5');
    const next = recountHour([quick('2026-11-18T12:01:00Z'), quick('2026-11-18T12:20:00Z'), late], existing, meterAt);
    expect(next).toEqual([expect.objectContaining({ period: '2026-11-18T12:00', kind: 'ADJUSTMENT', seq: 1, quantity: '5', total: '6' })]);
  });

  test('UNIQUE_COUNT is per period', () => {
    const quickUnique: Record<string, MeterVersion> = { ...meters, quick: { ...meters.quick, rule: 'UNIQUE_COUNT' } };
    const records = recountHour(
      [quick('2026-11-18T12:01:00Z', 'a'), quick('2026-11-18T12:20:00Z', 'a')],
      [],
      (id) => quickUnique[id],
    );
    expect(records.map((r) => r.quantity)).toEqual(['1', '1']);
  });
});
