// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { AUDIT_KEYS, AuditLine } from './types';

/**
 * The audit and log helper (spec P-7, §7). One JSON object per hop, written
 * with `process.stdout.write` and not `console.log`: under the Lambda JSON log
 * format `console.log` wraps the string as `{"message": "..."}`, so its fields
 * are not top-level and Logs Insights and Contributor Insights rules cannot
 * key on them.
 *
 * The line holds identifiers only. `buildAuditLine` keeps only the allowed keys
 * and nothing else, truncates every value, and replaces any value that has the
 * shape of a JWT, so a token that reaches a field by mistake is not logged.
 */

/** A JWT: three base64url segments separated by dots. */
const JWT_SHAPE = /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/;

/** Longest value an audit line keeps. A Cognito `sub` is 36 characters. */
export const MAX_VALUE_LENGTH = 256;

/**
 * The CloudWatch namespace of the sample's own metrics. `src/shared` imports
 * nothing from the CDK, so the observability construct imports it from here.
 */
export const METRIC_NAMESPACE = 'LayeredTokenExchange';

/** What replaces a value that looks like a token. */
export const REDACTED = '[redacted]';

/**
 * Returns a copy of `line` that is safe to write: only the audit keys, string
 * values only, no token-shaped value, no value longer than
 * {@link MAX_VALUE_LENGTH}. `hop` and `decision` are kept as given because
 * their type is a closed union.
 */
export function buildAuditLine(line: AuditLine): AuditLine {
  const out: Record<string, string> = {};
  const source = line as unknown as Record<string, unknown>;
  for (const key of AUDIT_KEYS) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') continue;
    out[key] = JWT_SHAPE.test(value) ? REDACTED : value.slice(0, MAX_VALUE_LENGTH);
  }
  return out as unknown as AuditLine;
}

/** Where a line goes. Tests pass their own; the default is stdout. */
export type LineWriter = (text: string) => unknown;

const stdout: LineWriter = (text) => process.stdout.write(text);

/**
 * The CloudWatch Embedded Metric Format record of a line (ADR-0007), or
 * nothing. Only an `exchanged` or `refused` line with a verified tenant counts:
 * a cache hit costs nothing and a refusal before the tenant claim is read has
 * no tenant. The record holds the tenant and the hop and no other identifier.
 * shortcut: exchange latency is not emitted (the call sites time nothing);
 * add it where the exchange is awaited when a deployment needs it.
 */
export function buildMetricLine(line: AuditLine): Record<string, unknown> | undefined {
  if (line.decision !== 'exchanged' && line.decision !== 'refused') return undefined;
  if (typeof line.tenant !== 'string' || line.tenant === '') return undefined;
  return {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{
        Namespace: METRIC_NAMESPACE,
        Dimensions: [['tenant', 'hop']],
        Metrics: [{ Name: 'Exchanges', Unit: 'Count' }, { Name: 'Refusals', Unit: 'Count' }],
      }],
    },
    tenant: line.tenant.slice(0, MAX_VALUE_LENGTH),
    hop: line.hop,
    Exchanges: line.decision === 'exchanged' ? 1 : 0,
    Refusals: line.decision === 'refused' ? 1 : 0,
  };
}

/**
 * Writes one audit line, newline-terminated, and returns what it wrote. With
 * `perTenantMetrics` on (the `PER_TENANT_METRICS` environment variable, set on
 * the two interceptors only) it writes the metric record after it.
 */
export function writeAuditLine(
  line: AuditLine,
  write: LineWriter = stdout,
  perTenantMetrics: boolean = process.env.PER_TENANT_METRICS === 'true',
): AuditLine {
  const safe = buildAuditLine(line);
  write(`${JSON.stringify(safe)}\n`);
  const metric = perTenantMetrics ? buildMetricLine(safe) : undefined;
  if (metric !== undefined) write(`${JSON.stringify(metric)}\n`);
  return safe;
}
