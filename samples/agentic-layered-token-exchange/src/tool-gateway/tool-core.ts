// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { LineWriter, writeAuditLine } from '../shared/audit';
import { Claims, ToolRefusal } from '../shared/types';

/**
 * The tool-side checks (spec P-6, R-11, §5.3), apart from the Lambda entry
 * point so a unit test can drive them.
 *
 * The HTTP API's JWT authorizer has already checked signature, expiry, issuer
 * and audience. The tool does not rely on that: it reads the token from the
 * `Authorization` header and checks, in this order, `token_use`, `aud`,
 * `client_id`, `act`, the tenant claim and the scope, and refuses with the
 * reason of `TOOL_REFUSALS`. Then a request that names another tenant is refused
 * (`other tenant`).
 * shortcut: the token is decoded, not verified again; the authorizer verifies
 * it, and a Lambda behind this API cannot be reached without it. Upgrade to the
 * shared `TokenVerifier` if the function is ever put behind another door.
 */

export interface ToolConfig {
  /** The tool's name, for the answer and the audit line. */
  readonly tool: string;
  /** The full scope the operation needs, `tools/reports.read`. */
  readonly scope: string;
  readonly audience: string;
  /** The tool-ingress client: the `client_id` of every tool token. */
  readonly expectedClientId: string;
  readonly tenantClaim: string;
  /** Synthetic data, by tenant. */
  readonly data: Readonly<Record<string, unknown>>;
  readonly write?: LineWriter;
}

/** The part of an API Gateway HTTP API (payload 2.0) event the tool reads. */
export interface ToolEvent {
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
  readonly queryStringParameters?: Readonly<Record<string, string | undefined>> | null;
  readonly requestContext?: { readonly requestId?: string };
}

export interface ToolResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export type ToolHandler = (event: ToolEvent) => Promise<ToolResponse>;

type TenantRead = { readonly tenant: string } | { readonly refusal: 'tenant claim missing' | 'tenant claim ambiguous' };

export function createToolHandler(config: ToolConfig): ToolHandler {
  return async (event) => {
    const requestId = event.requestContext?.requestId;
    const claims = readClaims(event.headers);
    const refused = (reason: ToolRefusal, tenant?: string): ToolResponse => {
      writeAuditLine({
        hop: 'tool',
        decision: 'refused',
        reason,
        user: str(claims?.sub),
        tenant,
        agent: claims?.act?.client_id,
        scope: config.scope,
        jti_in: str(claims?.jti),
        requestId,
      }, config.write);
      return respond(403, { error: reason });
    };

    if (claims === undefined || claims.token_use !== 'access') return refused('not an access token');
    if (!audienceIs(claims.aud, config.audience)) return refused('wrong audience');
    if (claims.client_id !== config.expectedClientId) return refused('wrong client');
    const actor = claims.act?.client_id;
    if (typeof actor !== 'string' || actor === '') return refused('no actor');
    const read = tenantOf(claims[config.tenantClaim]);
    if ('refusal' in read) return refused(read.refusal);
    const tenant = read.tenant;
    if (!hasExactlyScope(claims.scope, config.scope)) return refused('wrong scope', tenant);

    // The tenant the caller asks about must be the tenant of the token.
    let asked: string | undefined;
    try {
      asked = requestedTenant(event);
    } catch {
      return respond(400, { error: 'bad request' });
    }
    if (asked !== undefined && asked !== tenant) return refused('other tenant', tenant);

    const record = Object.prototype.hasOwnProperty.call(config.data, tenant) ? config.data[tenant] : undefined;
    if (record === undefined) return respond(404, { error: 'no data' });
    writeAuditLine({
      hop: 'tool',
      decision: 'allowed',
      user: str(claims.sub),
      tenant,
      agent: actor,
      scope: config.scope,
      jti_in: str(claims.jti),
      requestId,
    }, config.write);
    return respond(200, { tool: config.tool, tenant, data: record });
  };
}

/** The claims of the bearer token, or nothing when there is no readable one. */
function readClaims(headers: ToolEvent['headers']): Claims | undefined {
  const names = Object.keys(headers ?? {}).filter((k) => k.toLowerCase() === 'authorization');
  if (names.length !== 1) return undefined;
  const match = /^bearer +(\S+)$/i.exec((headers?.[names[0]] ?? '').trim());
  const part = match?.[1].split('.');
  if (part?.length !== 3) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(part[1], 'base64url').toString('utf8'));
    return typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Claims) : undefined;
  } catch {
    return undefined;
  }
}

function audienceIs(aud: unknown, audience: string): boolean {
  if (typeof aud === 'string') return aud === audience;
  return Array.isArray(aud) && aud.length === 1 && aud[0] === audience;
}

/** One tenant exactly: one non-empty string, or a list of one. */
function tenantOf(value: unknown): TenantRead {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
    return { refusal: 'tenant claim missing' };
  }
  const one = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return typeof one === 'string' && one !== '' ? { tenant: one } : { refusal: 'tenant claim ambiguous' };
}

/** The scope claim is exactly the one scope: not a list that contains it. */
function hasExactlyScope(claim: unknown, scope: string): boolean {
  if (typeof claim !== 'string') return false;
  const held = claim.split(' ').filter((s) => s !== '');
  return held.length === 1 && held[0] === scope && claim.trim() === scope;
}

/** The `tenant` argument of the call, from the JSON body or the query string. Two different values are a bad request. */
function requestedTenant(event: ToolEvent): string | undefined {
  const values: string[] = [];
  const query = event.queryStringParameters?.tenant;
  if (typeof query === 'string') values.push(query);
  if (typeof event.body === 'string' && event.body !== '') {
    const text = event.isBase64Encoded === true ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('body');
    const tenant = (parsed as Record<string, unknown>).tenant;
    if (tenant !== undefined) {
      if (typeof tenant !== 'string') throw new Error('tenant');
      values.push(tenant);
    }
  }
  if (values.some((v) => v !== values[0])) throw new Error('two tenants');
  return values[0];
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function respond(statusCode: number, body: unknown): ToolResponse {
  return { statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

/** Synthetic data of the demo tools, for tenants `A` and `B` (spec §4). */
export const DEMO_TOOL_DATA: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  reports_read: {
    A: { reportId: 'rpt-a-001', title: 'Usage summary for tenant A', rows: 12 },
    B: { reportId: 'rpt-b-001', title: 'Usage summary for tenant B', rows: 7 },
  },
  billing_read: {
    A: { invoiceId: 'inv-a-001', amount: '120.00', currency: 'EUR' },
    B: { invoiceId: 'inv-b-001', amount: '45.50', currency: 'EUR' },
  },
};
