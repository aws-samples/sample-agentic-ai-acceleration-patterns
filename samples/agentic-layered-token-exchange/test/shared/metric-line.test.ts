// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { buildMetricLine, METRIC_NAMESPACE, writeAuditLine } from '../../src/shared/audit';

describe('per-tenant metric line (ADR-0007)', () => {
  const exchanged = { hop: 'tool-ingress', decision: 'exchanged', tenant: 'tenant-a', user: 'u1', jti_in: 'j1', jti_out: 'j2' } as const;

  it('counts an exchange for the tenant and the hop', () => {
    const line = buildMetricLine(exchanged)!;
    expect(line).toMatchObject({ tenant: 'tenant-a', hop: 'tool-ingress', Exchanges: 1, Refusals: 0 });
    const metrics = (line._aws as { CloudWatchMetrics: { Namespace: string; Dimensions: string[][] }[] }).CloudWatchMetrics[0];
    expect(metrics.Namespace).toBe(METRIC_NAMESPACE);
    expect(metrics.Dimensions).toEqual([['tenant', 'hop']]);
  });

  it('counts a refusal, and nothing for a cache hit, an allowed call or a line with no tenant', () => {
    expect(buildMetricLine({ ...exchanged, decision: 'refused', reason: 'throttled' })).toMatchObject({ Exchanges: 0, Refusals: 1 });
    expect(buildMetricLine({ ...exchanged, decision: 'cached' })).toBeUndefined();
    expect(buildMetricLine({ ...exchanged, decision: 'allowed' })).toBeUndefined();
    expect(buildMetricLine({ hop: 'agent-ingress', decision: 'refused', reason: 'invalid token' })).toBeUndefined();
  });

  it('holds no user, no token identifier and no other field', () => {
    const line = buildMetricLine(exchanged)!;
    expect(Object.keys(line).sort()).toEqual(['Exchanges', 'Refusals', '_aws', 'hop', 'tenant']);
  });

  it('writes the metric line only when the option is on, after the audit line', () => {
    const off: string[] = [];
    writeAuditLine(exchanged, (t) => off.push(t), false);
    expect(off).toHaveLength(1);
    const on: string[] = [];
    writeAuditLine(exchanged, (t) => on.push(t), true);
    expect(on).toHaveLength(2);
    expect(JSON.parse(on[0]).decision).toBe('exchanged');
    expect(JSON.parse(on[1])._aws).toBeDefined();
    // The metric record has no `decision`, so the metric filters and the Contributor Insights rules never count it.
    expect(JSON.parse(on[1]).decision).toBeUndefined();
  });
});
