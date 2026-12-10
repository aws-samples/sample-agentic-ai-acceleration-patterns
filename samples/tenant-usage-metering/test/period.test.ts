// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createHash } from 'crypto';
import type { AdminDeps } from '../src/api/deps';
import { meterOut, periodMinutesOf } from '../src/api/meters';
import { readUsage, recordOut } from '../src/api/reads';
import { usageRecordedDetail } from '../src/publisher/publisher';
import { type ExistingRecord, type MeterVersion, recountHour } from '../src/recount/rule';
import type { MeterVersionItem, UsageRecordItem } from '../src/shared/items';
import { keys, recordId } from '../src/shared/keys';
import {
  type EnrichedUsageEvent,
  isPeriodMinutes,
  PERIOD_MINUTES,
  periodOf,
  storedPeriod,
  storedPeriodMinutes,
  usageSortRange,
} from '../src/shared/usage-event';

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

  test('periodOf gives the clock-aligned key for every allowed length and refuses any other', () => {
    const at = '2026-11-18T12:47:59Z';
    const expected: Record<number, string> = {
      1: '2026-11-18T12:47',
      5: '2026-11-18T12:45',
      10: '2026-11-18T12:40',
      15: '2026-11-18T12:45',
      20: '2026-11-18T12:40',
      30: '2026-11-18T12:30',
      60: '2026-11-18T12',
    };
    for (const minutes of PERIOD_MINUTES) {
      expect(periodOf(at, minutes)).toBe(expected[minutes]);
    }
    for (const bad of [0, 7, 45, 61, Number.NaN]) {
      expect(() => periodOf(at, bad)).toThrow(RangeError);
    }
  });

  test('a record written before periods existed reads as its hour, 60 minutes', () => {
    expect(storedPeriod({ hour: '2026-11-18T12' })).toBe('2026-11-18T12');
    expect(storedPeriod({ hour: '2026-11-18T12', period: '2026-11-18T12:15' })).toBe('2026-11-18T12:15');
    expect(storedPeriodMinutes({})).toBe(60);
    expect(storedPeriodMinutes({ periodMinutes: 15 })).toBe(15);
  });

  test('an old stored row (no period) is unchanged by a recount of its hour', () => {
    const legacy = { hour: '2026-11-18T12', meterId: 'tokens', seq: 0, quantity: '10' };
    const existing: ExistingRecord[] = [{ tenantId: 'tenant-a', applicationId: 'app-1', ...legacy, period: storedPeriod(legacy) }];
    const event: EnrichedUsageEvent = {
      eventId: '01JD0000000000000000000001',
      tenantId: 'tenant-a',
      meterId: 'tokens',
      value: '10',
      time: '2026-11-18T12:05:00Z',
      applicationId: 'app-1',
      emitterId: '01JD0000000000000000000000',
      emitterAccountId: '111122223333',
      emitterRole: 'demo-ue-01JD0000000000000000000000',
      receivedAt: '2026-11-18T12:05:01Z',
    };
    const version: MeterVersion = { meterId: 'tokens', version: 1, rule: 'SUM', periodMinutes: storedPeriodMinutes({}) };
    expect(recountHour([event], existing, () => version)).toEqual([]);
    expect(recountHour([event], [{ ...existing[0], period: '' }], () => version)).not.toEqual([]);
  });

  test('the readers and the published detail fill in an old record and an old meter version', () => {
    const oldRecord = { recordId: 'r', kind: 'HOURLY', tenantId: 't', applicationId: 'a', meterId: 'm', hour: '2026-11-18T12', seq: 0 };
    const out = recordOut(oldRecord as unknown as UsageRecordItem);
    expect([out.period, out.periodMinutes]).toEqual(['2026-11-18T12', 60]);
    const detail = usageRecordedDetail(oldRecord as unknown as UsageRecordItem);
    expect([detail.period, detail.periodMinutes]).toEqual(['2026-11-18T12', 60]);
    const oldMeter = { meterId: 'm', version: 1, unit: 'u', rule: 'SUM', status: 'ACTIVE' };
    expect(meterOut(oldMeter as unknown as MeterVersionItem).periodMinutes).toBe(60);
  });

  test('the usage range holds every period of its hours and nothing of the next hour', () => {
    const range = usageSortRange('2026-11-18T12', '2026-11-18T13');
    const inside = ['2026-11-18T12#m#0000', '2026-11-18T12:00#m#0000', '2026-11-18T13:59#m#0003', '2026-11-18T13#m#0000'];
    for (const sk of inside) {
      expect(sk >= range.from && sk <= range.to).toBe(true);
    }
    expect('2026-11-18T14#m#0000' <= range.to).toBe(false);
    expect('2026-11-18T11:59#m#0000' >= range.from).toBe(false);
  });

  test('readUsage queries from the first hour to the end of the last hour, sub-hour keys included', async () => {
    const sent: Array<{ input: Record<string, unknown> }> = [];
    const db = { send: async (command: { input: Record<string, unknown> }) => { sent.push(command); return { Items: [] }; } };
    const deps = { db, config: { tableName: 'T' } } as unknown as AdminDeps;
    await readUsage(deps, { tenantId: 't', applicationId: 'a', from: '2026-11-18T12', to: '2026-11-18T13' });
    const values = sent[0].input.ExpressionAttributeValues as Record<string, string>;
    expect([values[':from'], values[':to']]).toEqual(['2026-11-18T12', '2026-11-18T13~']);
  });

  test('a shorter period sorts between its hour and the next', () => {
    const hour = keys.usage('t', 'a', '2026-11-18T12', 'm', 0).SK;
    const sub = keys.usage('t', 'a', '2026-11-18T12:15', 'm', 0).SK;
    const next = keys.usage('t', 'a', '2026-11-18T13', 'm', 0).SK;
    expect(sub.startsWith('2026-11-18T12')).toBe(true);
    expect([next, sub, hour].sort()).toEqual([hour, sub, next]);
    expect(sub < '2026-11-18T12~').toBe(true);
    expect(sub > '2026-11-18T12').toBe(true);
  });
});
