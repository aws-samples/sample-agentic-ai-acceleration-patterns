// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createSign, generateKeyPairSync, KeyObject } from 'node:crypto';
import { TokenVerifier } from '../../src/shared/verify-token';

/**
 * Test tokens for the tool gateway. Keys are generated here; nothing is a real
 * token. Claims follow spec §6.2.
 */

export const ISSUER = 'https://cognito-idp.eu-central-1.example.com/pool-one';
export const AUDIENCE = 'tools';
export const NOW_MS = 1_800_000_000_000;
export const NOW = NOW_MS / 1000;

export const SIGN_IN_CLIENT = 'signinclient1';
export const AGENT_INGRESS_CLIENT = 'agentingressclient';
export const TOOL_INGRESS_CLIENT = 'toolingressclient';
export const FALLBACK_CLIENT = 'fallbackclient';
export const ANALYST_CLIENT = 'analystclient';
export const READER_CLIENT = 'readerclient';

export const REPORTS_SCOPE = 'tools/reports.read';
export const BILLING_SCOPE = 'tools/billing.read';

export interface TestKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: Record<string, unknown>;
}

export function makeKey(kid: string): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A signed token. `claims` overrides the defaults; a key set to `undefined` removes the claim. */
export function sign(key: TestKey, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const h = b64({ alg: 'RS256', kid: key.kid, ...header });
  const merged: Record<string, unknown> = { iss: ISSUER, token_use: 'access', exp: NOW + 300, ...claims };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const p = b64(merged);
  const signature = createSign('RSA-SHA256').update(`${h}.${p}`).sign(key.privateKey).toString('base64url');
  return `${h}.${p}.${signature}`;
}

export const POOL_KEY = makeKey('pool-key');
export const OTHER_KEY = makeKey('pool-key'); // same kid, another private key: a forged signature

let counter = 0;
const next = () => `${(counter += 1)}`;

/** A user's sign-in token: no `act`, no `aud`. */
export const signInToken = (claims: Record<string, unknown> = {}, key = POOL_KEY) =>
  sign(key, { sub: 'user-a', client_id: SIGN_IN_CLIENT, tenant_id: 'A', scope: `${REPORTS_SCOPE} ${BILLING_SCOPE}`, jti: `jti-signin-${next()}`, ...claims });

/** A hop-1 token (agent gateway): audience, the agent's scopes, `act`, the agent-ingress client. */
export const hop1Token = (claims: Record<string, unknown> = {}, key = POOL_KEY) =>
  sign(key, {
    sub: 'user-a',
    client_id: AGENT_INGRESS_CLIENT,
    tenant_id: 'A',
    aud: AUDIENCE,
    scope: `${REPORTS_SCOPE} ${BILLING_SCOPE}`,
    act: { sub: ANALYST_CLIENT, client_id: ANALYST_CLIENT },
    jti: `jti-hop1-${next()}`,
    ...claims,
  });

/** A hop-2 token (tool gateway): one scope, the tool-ingress client. */
export const hop2Token = (claims: Record<string, unknown> = {}, key = POOL_KEY) =>
  sign(key, {
    sub: 'user-a',
    client_id: TOOL_INGRESS_CLIENT,
    tenant_id: 'A',
    aud: AUDIENCE,
    scope: REPORTS_SCOPE,
    act: { sub: ANALYST_CLIENT, client_id: ANALYST_CLIENT },
    jti: `jti-hop2-${next()}`,
    ...claims,
  });

/** An agent's own token: client credentials, `agent/invoke`, no `aud`, no `act`. */
export const agentToken = (client = ANALYST_CLIENT, claims: Record<string, unknown> = {}, key = POOL_KEY) =>
  sign(key, { sub: client, client_id: client, scope: 'agent/invoke', jti: `jti-agent-${next()}`, ...claims });

/** A verifier on a fixed clock with the pool's key set. */
export function makeVerifier(state: { now: number }, ...keys: TestKey[]): TokenVerifier {
  const keySet = keys.length > 0 ? keys : [POOL_KEY];
  return new TokenVerifier({
    issuer: ISSUER,
    now: () => state.now,
    fetch: (async () => new Response(JSON.stringify({ keys: keySet.map((k) => k.jwk) }), { status: 200 })) as unknown as typeof fetch,
  });
}
