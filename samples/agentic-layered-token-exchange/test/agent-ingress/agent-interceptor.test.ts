// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createSign, generateKeyPairSync } from 'node:crypto';
import { createInterceptor, InterceptorConfig, InterceptorDeps, InterceptorEvent, REFUSAL_STATUS } from '../../src/agent-ingress/agent-interceptor-core';
import { TokenEndpointError } from '../../src/shared/exchange-client';
import { deriveSessionId, deriveUserId } from '../../src/shared/session';
import {
  AGENT_TOKEN_HEADER, AuditLine, Claims, INGRESS_REFUSALS, SESSION_ID_HEADER, USER_ID_HEADER, USER_TOKEN_HEADER,
} from '../../src/shared/types';
import { TokenVerificationError, TokenVerifier } from '../../src/shared/verify-token';

const HOP1 = 'eyJhbGciOiJSUzI1NiJ9.eyJqdGkiOiJqMSJ9.c2ln';
const AGENT_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJqdGkiOiJhMSJ9.c2ln';
const USER_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJqdGkiOiJ1MSJ9.c2ln';

const config: InterceptorConfig = {
  audience: 'tools',
  tenantClaim: 'tenant_id',
  signInClientIds: ['signin1'],
  ingressSecretArn: 'arn:ingress',
  agents: [
    { name: 'analyst', clientId: 'agentclient1', secretArn: 'arn:analyst', scopes: ['tools/reports.read', 'tools/billing.read'] },
    { name: 'reader', clientId: 'agentclient2', secretArn: 'arn:reader', scopes: ['tools/reports.read'] },
  ],
  tokenCache: true,
  cutoffSeconds: 60,
};

const goodClaims: Claims = { sub: 'user-1', token_use: 'access', client_id: 'signin1', tenant_id: 'tenant-a', jti: 'j0' };

function event(over: { path?: string; headers?: Record<string, string | string[]>; body?: string } = {}): InterceptorEvent {
  return {
    http: {
      gatewayRequest: {
        path: over.path ?? '/analyst/invocations',
        httpMethod: 'POST',
        headers: over.headers ?? { 'authorization': `Bearer ${USER_TOKEN}`, 'content-type': 'application/json' },
        body: over.body ?? 'e30=',
      },
    },
  };
}

function setup(claims: Claims | Error = goodClaims, over: Partial<InterceptorDeps> = {}, cfg: InterceptorConfig = config) {
  let clock = 1_000_000;
  const audit: AuditLine[] = [];
  const exchange = jest.fn(async () => ({ accessToken: HOP1, expiresIn: 300 }));
  const clientCredentials = jest.fn(async () => ({ accessToken: AGENT_TOKEN, expiresIn: 300 }));
  const verify = jest.fn(async () => {
    if (claims instanceof Error) throw claims;
    return claims;
  });
  const secrets = jest.fn(async (arn: string) => ({ clientId: `id-of-${arn}`, clientSecret: `secret-of-${arn}` }));
  const intercept = createInterceptor({
    config: cfg,
    verifier: { verify },
    exchange: { exchange, clientCredentials },
    secrets,
    now: () => clock,
    audit: (l) => audit.push(l),
    ...over,
  });
  return { intercept, audit, exchange, clientCredentials, verify, secrets, advance: (ms: number) => { clock += ms; } };
}

function forwarded(out: Awaited<ReturnType<ReturnType<typeof setup>['intercept']>>) {
  if (!('transformedGatewayRequest' in out.http)) throw new Error(`refused: ${JSON.stringify(out)}`);
  return out.http.transformedGatewayRequest;
}

function refused(out: Awaited<ReturnType<ReturnType<typeof setup>['intercept']>>) {
  if (!('transformedGatewayResponse' in out.http)) throw new Error('forwarded');
  const r = out.http.transformedGatewayResponse;
  const text = Buffer.from(r.body, 'base64').toString('utf8');
  return { status: r.statusCode, reason: (JSON.parse(text) as { error: string }).error, raw: `${JSON.stringify(out)} ${text}` };
}

describe('the forwarded request', () => {
  test('carries the two tokens, the derived session id and user id, the body, and no path (the gateway keeps the matched one)', async () => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event()));
    expect(Object.keys(out).sort()).toEqual(['body', 'headers']);
    expect(out.body).toBe('e30=');
    expect(out.headers[USER_TOKEN_HEADER]).toBe(HOP1);
    expect(out.headers[AGENT_TOKEN_HEADER]).toBe(AGENT_TOKEN);
    expect(out.headers[SESSION_ID_HEADER]).toBe(deriveSessionId('tenant-a', 'user-1', 'agentclient1', 'default'));
    expect(out.headers[USER_ID_HEADER]).toBe(deriveUserId('tenant-a', 'user-1'));
  });

  test('exchanges with the ingress client, the user token as subject, the agent token as actor, the agent scopes', async () => {
    const { intercept, exchange, clientCredentials } = setup();
    await intercept(event());
    expect(clientCredentials).toHaveBeenCalledWith({ client: { clientId: 'id-of-arn:analyst', clientSecret: 'secret-of-arn:analyst' }, scope: 'agent/invoke' });
    expect(exchange).toHaveBeenCalledWith({
      client: { clientId: 'id-of-arn:ingress', clientSecret: 'secret-of-arn:ingress' },
      subjectToken: USER_TOKEN,
      actorToken: AGENT_TOKEN,
      audience: 'tools',
      scopes: ['tools/reports.read', 'tools/billing.read'],
    });
  });

  test('the agent, its client and its scopes come from the matched name, for each declared agent', async () => {
    const { intercept, exchange } = setup();
    const out = forwarded(await intercept(event({ path: '/reader/invocations' })));
    expect(out.headers[SESSION_ID_HEADER]).toBe(deriveSessionId('tenant-a', 'user-1', 'agentclient2', 'default'));
    expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['tools/reports.read'] }));
  });

  test('holds only content-type, accept and the four headers it sets', async () => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event({
      headers: {
        'Authorization': `Bearer ${USER_TOKEN}`,
        'Content-Type': 'application/json',
        'accept': 'text/event-stream',
        'WorkloadAccessToken': 'x',
        'Baggage': 'b=1',
        'X-Amz-Security-Token': 'x',
        'x-amz-date': 'x',
        'X-Conversation-Id': 'c1',
        'X-Forwarded-For': '1.2.3.4',
        'content-length': '99999',
        'Cookie': 'a=b',
      },
    })));
    expect(Object.keys(out.headers).sort()).toEqual([
      'accept', 'content-type', AGENT_TOKEN_HEADER, SESSION_ID_HEADER, USER_ID_HEADER, USER_TOKEN_HEADER,
    ].sort());
    expect(JSON.stringify(out)).not.toContain('Bearer');
    expect(out.headers['content-type']).toBe('application/json');
  });

  test('a content-type under two keys that differ only in case is not forwarded', async () => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event({
      headers: { 'authorization': `Bearer ${USER_TOKEN}`, 'Content-Type': 'a/b', 'content-type': 'c/d', 'accept': 'x/y' },
    })));
    expect(out.headers['content-type']).toBeUndefined();
    expect(out.headers.Accept).toBeUndefined();
    expect(out.headers.accept).toBe('x/y');
  });
});

describe('a client value under a header the interceptor sets is overwritten', () => {
  const names = [USER_TOKEN_HEADER, AGENT_TOKEN_HEADER, SESSION_ID_HEADER, USER_ID_HEADER];
  const expected = (name: string) => ({
    [USER_TOKEN_HEADER]: HOP1,
    [AGENT_TOKEN_HEADER]: AGENT_TOKEN,
    [SESSION_ID_HEADER]: deriveSessionId('tenant-a', 'user-1', 'agentclient1', 'default'),
    [USER_ID_HEADER]: deriveUserId('tenant-a', 'user-1'),
  } as Record<string, string>)[name];

  test.each(names.flatMap((n) => [
    [n, n], [n, n.toLowerCase()], [n, n.toUpperCase()],
  ]))('%s sent as %s', async (name, sent) => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event({ headers: { authorization: `Bearer ${USER_TOKEN}`, [sent]: 'forged-value' } })));
    expect(out.headers[name]).toBe(expected(name));
    expect(Object.values(out.headers)).not.toContain('forged-value');
    expect(Object.keys(out.headers).filter((k) => k.toLowerCase() === name.toLowerCase())).toEqual([name]);
  });

  test.each(names)('%s sent under two keys that differ in case', async (name) => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event({
      headers: { authorization: `Bearer ${USER_TOKEN}`, [name]: 'forged-1', [name.toLowerCase()]: 'forged-2', [name.toUpperCase()]: ['forged-3', 'forged-4'] },
    })));
    expect(out.headers[name]).toBe(expected(name));
    expect(Object.values(out.headers).join(' ')).not.toContain('forged');
    expect(Object.keys(out.headers).filter((k) => k.toLowerCase() === name.toLowerCase())).toEqual([name]);
  });

  test('all four are set on every forwarded call, with a fixed-length user id', async () => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event()));
    for (const name of names) expect(out.headers[name]).toBeTruthy();
    expect(out.headers[USER_ID_HEADER]).toMatch(/^[0-9a-f]{64}$/);
    expect(out.headers[SESSION_ID_HEADER]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the session id and the user id', () => {
  test('follow the verified tenant, user, agent and conversation id', async () => {
    const { intercept } = setup();
    const a = forwarded(await intercept(event({ headers: { 'authorization': `Bearer ${USER_TOKEN}`, 'X-Conversation-Id': 'chat_1' } })));
    const b = forwarded(await intercept(event({ path: '/reader/invocations', headers: { 'authorization': `Bearer ${USER_TOKEN}`, 'X-Conversation-Id': 'chat_1' } })));
    expect(a.headers[SESSION_ID_HEADER]).toBe(deriveSessionId('tenant-a', 'user-1', 'agentclient1', 'chat_1'));
    expect(b.headers[SESSION_ID_HEADER]).not.toBe(a.headers[SESSION_ID_HEADER]);
    expect(b.headers[USER_ID_HEADER]).toBe(a.headers[USER_ID_HEADER]);
  });

  test('values that contain the field separator and digits do not collide', async () => {
    const one = setup({ ...goodClaims, tenant_id: 'a:1', sub: 'b' });
    const two = setup({ ...goodClaims, tenant_id: 'a', sub: '1:b' });
    const x = forwarded(await one.intercept(event()));
    const y = forwarded(await two.intercept(event()));
    expect(x.headers[SESSION_ID_HEADER]).not.toBe(y.headers[SESSION_ID_HEADER]);
    expect(x.headers[USER_ID_HEADER]).not.toBe(y.headers[USER_ID_HEADER]);
    expect(x.headers[USER_ID_HEADER]).toBe(deriveUserId('a:1', 'b'));
  });
});

describe('conversation id', () => {
  const ok = ['a', 'A_b-9', 'x'.repeat(64)];
  const bad: [string, string | string[]][] = [
    ['65 characters', 'x'.repeat(65)], ['a space', 'a b'], ['a slash', 'a/b'], ['empty', ''], ['repeated', ['a', 'b']], ['a dot', 'a.b'],
  ];

  test.each(ok)('accepts %s', async (id) => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event({ headers: { 'authorization': `Bearer ${USER_TOKEN}`, 'x-conversation-id': id } })));
    expect(out.headers[SESSION_ID_HEADER]).toBe(deriveSessionId('tenant-a', 'user-1', 'agentclient1', id));
  });

  test.each(bad)('refuses %s with 400 before any exchange', async (_label, value) => {
    const { intercept, exchange, clientCredentials } = setup();
    const r = refused(await intercept(event({ headers: { 'authorization': `Bearer ${USER_TOKEN}`, 'X-Conversation-Id': value } })));
    expect(r).toMatchObject({ status: 400, reason: 'invalid conversation id' });
    expect(exchange).not.toHaveBeenCalled();
    expect(clientCredentials).not.toHaveBeenCalled();
  });

  test('the header sent under two keys is repeated and refused', async () => {
    const { intercept } = setup();
    const r = refused(await intercept(event({ headers: { 'authorization': `Bearer ${USER_TOKEN}`, 'X-Conversation-Id': 'a', 'x-conversation-id': 'a' } })));
    expect(r.reason).toBe('invalid conversation id');
  });

  test('absent means default', async () => {
    const { intercept } = setup();
    const out = forwarded(await intercept(event()));
    expect(out.headers[SESSION_ID_HEADER]).toBe(deriveSessionId('tenant-a', 'user-1', 'agentclient1', 'default'));
  });
});

describe('refusals, each with its status and no call upstream', () => {
  async function expectRefusal(claims: Claims | Error, ev: InterceptorEvent, reason: string) {
    const s = setup(claims);
    const r = refused(await s.intercept(ev, 'req-1'));
    expect(r.reason).toBe(reason);
    expect(r.status).toBe(REFUSAL_STATUS[reason as keyof typeof REFUSAL_STATUS]);
    expect(s.exchange).not.toHaveBeenCalled();
    expect(s.clientCredentials).not.toHaveBeenCalled();
    expect(s.audit).toHaveLength(1);
    expect(s.audit[0]).toMatchObject({ hop: 'agent-ingress', decision: 'refused', reason, requestId: 'req-1' });
    expect(r.raw).not.toContain(USER_TOKEN);
    expect(JSON.stringify(s.audit)).not.toContain(USER_TOKEN);
    return s;
  }

  test('an exchanged token (act, or aud) is already exchanged', async () => {
    await expectRefusal({ ...goodClaims, act: { sub: 'a', client_id: 'agentclient1' } }, event(), 'already exchanged');
    await expectRefusal({ ...goodClaims, aud: 'tools' }, event(), 'already exchanged');
    await expectRefusal({ ...goodClaims, client_id: 'ingress-client', act: { sub: 'a' }, aud: 'tools' }, event(), 'already exchanged');
  });

  test('a client outside signInClientIds, an id token, or no sub is an invalid token', async () => {
    await expectRefusal({ ...goodClaims, client_id: 'other' }, event(), 'invalid token');
    await expectRefusal({ ...goodClaims, client_id: undefined }, event(), 'invalid token');
    await expectRefusal({ ...goodClaims, token_use: 'id' }, event(), 'invalid token');
    await expectRefusal({ ...goodClaims, sub: undefined }, event(), 'invalid token');
  });

  test.each([
    'malformed', 'algorithm', 'unknown kid', 'signature', 'issuer', 'token use', 'expired', 'not yet valid',
  ] as const)('a token the verifier refuses (%s) is an invalid token', async (why) => {
    await expectRefusal(new TokenVerificationError(why), event(), 'invalid token');
  });

  test('a key set that cannot be fetched is an upstream failure, not an invalid token', async () => {
    await expectRefusal(new TokenVerificationError('jwks unavailable'), event(), 'upstream failure');
  });

  test('a verifier that fails for another reason fails closed', async () => {
    await expectRefusal(new Error('boom'), event(), 'upstream failure');
  });

  test.each([
    ['no authorization header', { 'content-type': 'x' }],
    ['a Basic header', { authorization: 'Basic abc' }],
    ['two authorization headers', { authorization: `Bearer ${USER_TOKEN}`, Authorization: `Bearer ${USER_TOKEN}` }],
    ['a bearer with a space in it', { authorization: 'Bearer a b' }],
  ])('%s is an invalid token', async (_l, headers) => {
    const s = await expectRefusal(goodClaims, event({ headers }), 'invalid token');
    expect(s.verify).not.toHaveBeenCalled();
  });

  test.each([
    ['case', '/Analyst/invocations'],
    ['a trailing slash', '/analyst/invocations/'],
    ['dot dot', '/analyst/../analyst/invocations'],
    ['percent encoding', '/analyst/%69nvocations'],
    ['an encoded slash', '/analyst%2Finvocations'],
    ['a double slash', '//analyst/invocations'],
    ['a double slash inside', '/analyst//invocations'],
    ['an extra segment', '/analyst/invocations/extra'],
    ['a prefix segment', '/x/analyst/invocations'],
    ['a query string', '/analyst/invocations?x=1'],
    ['a fragment', '/analyst/invocations#x'],
    ['a backslash', '/analyst\\invocations'],
    ['another endpoint', '/analyst/ping'],
    ['an undeclared name', '/other/invocations'],
    ['a prototype name', '/constructor/invocations'],
    ['a prototype name 2', '/__proto__/invocations'],
    ['no name', '//invocations'],
    ['the root', '/'],
    ['a name with a space', '/analyst /invocations'],
    ['a newline', '/analyst/invocations\n'],
  ])('the path with %s is agent not declared', async (_l, path) => {
    await expectRefusal(goodClaims, event({ path }), 'agent not declared');
  });

  test('no path is agent not declared', async () => {
    const ev = event();
    await expectRefusal(goodClaims, { http: { gatewayRequest: { ...ev.http!.gatewayRequest!, path: undefined } } }, 'agent not declared');
  });

  test('a tenant claim that is missing, empty or of the wrong type is tenant claim missing', async () => {
    await expectRefusal({ ...goodClaims, tenant_id: undefined }, event(), 'tenant claim missing');
    await expectRefusal({ ...goodClaims, tenant_id: '' }, event(), 'tenant claim missing');
    await expectRefusal({ ...goodClaims, tenant_id: [] }, event(), 'tenant claim missing');
    await expectRefusal({ ...goodClaims, tenant_id: 7 }, event(), 'tenant claim missing');
  });

  test('a tenant claim with more than one value is tenant claim ambiguous', async () => {
    await expectRefusal({ ...goodClaims, tenant_id: ['a', 'b'] }, event(), 'tenant claim ambiguous');
  });

  test('a tenant claim that is a list of one value is that value', async () => {
    const { intercept } = setup({ ...goodClaims, tenant_id: ['tenant-a'] });
    expect(forwarded(await intercept(event())).headers[USER_ID_HEADER]).toBe(deriveUserId('tenant-a', 'user-1'));
  });

  test('a custom tenant claim name is read', async () => {
    const { intercept } = setup({ ...goodClaims, tenant_id: undefined, org: 'o1' }, {}, { ...config, tenantClaim: 'org' });
    expect(forwarded(await intercept(event())).headers[USER_ID_HEADER]).toBe(deriveUserId('o1', 'user-1'));
  });

  test('an event without a request fails closed', async () => {
    const s = setup();
    expect(refused(await s.intercept({} as InterceptorEvent)).reason).toBe('upstream failure');
  });
});

describe('the token endpoint and the secrets', () => {
  test.each([
    ['throttled', 429, 'throttled'],
    ['refused', 403, 'exchange refused'],
    ['upstream', 502, 'upstream failure'],
  ] as const)('an exchange that ends %s answers %i %s', async (kind, status, reason) => {
    const s = setup();
    s.exchange.mockRejectedValue(new TokenEndpointError(kind, 400));
    expect(refused(await s.intercept(event()))).toMatchObject({ status, reason });
    expect(s.audit[0]).toMatchObject({ decision: 'refused', reason, user: 'user-1', tenant: 'tenant-a' });
  });

  test('an agent token request that is throttled answers 429; any other failure is an upstream failure', async () => {
    const s = setup();
    s.clientCredentials.mockRejectedValueOnce(new TokenEndpointError('throttled', 429));
    expect(refused(await s.intercept(event())).reason).toBe('throttled');
    s.clientCredentials.mockRejectedValueOnce(new TokenEndpointError('refused', 400));
    expect(refused(await s.intercept(event())).reason).toBe('upstream failure');
    s.clientCredentials.mockRejectedValueOnce(new Error('network'));
    expect(refused(await s.intercept(event())).reason).toBe('upstream failure');
    expect(s.exchange).not.toHaveBeenCalled();
  });

  test('a secret that cannot be read is an upstream failure, for the agent and for the ingress client', async () => {
    const a = setup(goodClaims, { secrets: async () => { throw new Error('denied'); } });
    expect(refused(await a.intercept(event())).reason).toBe('upstream failure');
    const b = setup(goodClaims, { secrets: async (arn: string) => { if (arn === 'arn:ingress') throw new Error('denied'); return { clientId: 'i', clientSecret: 's' }; } });
    expect(refused(await b.intercept(event())).reason).toBe('upstream failure');
  });

  test('the reasons table has a status for every reason', () => {
    expect(Object.keys(REFUSAL_STATUS).sort()).toEqual([...INGRESS_REFUSALS].sort());
  });
});

describe('the agent token cache', () => {
  test('a cached token with at least the cutoff left is handed on without a request', async () => {
    const s = setup();
    await s.intercept(event());
    s.advance(239_000); // 61 s left of 300
    forwarded(await s.intercept(event()));
    expect(s.clientCredentials).toHaveBeenCalledTimes(1);
    expect(s.exchange).toHaveBeenCalledTimes(2);
  });

  test('a token with less than the cutoff left is replaced by a fresh one', async () => {
    const s = setup();
    await s.intercept(event());
    s.advance(241_000); // 59 s left
    s.clientCredentials.mockResolvedValueOnce({ accessToken: 'fresh.agent.token1', expiresIn: 300 });
    const out = forwarded(await s.intercept(event()));
    expect(s.clientCredentials).toHaveBeenCalledTimes(2);
    expect(out.headers[AGENT_TOKEN_HEADER]).toBe('fresh.agent.token1');
  });

  test('each agent has its own cache', async () => {
    const s = setup();
    await s.intercept(event());
    await s.intercept(event({ path: '/reader/invocations' }));
    expect(s.clientCredentials).toHaveBeenCalledTimes(2);
  });

  test('with the cache off every call asks for a token', async () => {
    const s = setup(goodClaims, {}, { ...config, tokenCache: false });
    await s.intercept(event());
    await s.intercept(event());
    expect(s.clientCredentials).toHaveBeenCalledTimes(2);
  });
});

describe('the audit line', () => {
  test('holds identifiers only: the exchange is logged with both jti, the session and the scopes, and no token', async () => {
    const hop1 = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ jti: 'j1' })).toString('base64url')}.c2ln`;
    const s = setup();
    s.exchange.mockResolvedValue({ accessToken: hop1, expiresIn: 300 });
    await s.intercept(event(), 'req-9');
    expect(s.audit).toEqual([{
      hop: 'agent-ingress',
      decision: 'exchanged',
      user: 'user-1',
      tenant: 'tenant-a',
      agent: 'agentclient1',
      scope: 'tools/reports.read tools/billing.read',
      session: deriveSessionId('tenant-a', 'user-1', 'agentclient1', 'default'),
      jti_in: 'j0',
      jti_out: 'j1',
      requestId: 'req-9',
    }]);
    const text = JSON.stringify(s.audit);
    for (const token of [USER_TOKEN, hop1, AGENT_TOKEN]) expect(text).not.toContain(token);
  });

  test('a token whose payload is not JSON still gives a line, without jti_out', async () => {
    const s = setup();
    s.exchange.mockResolvedValue({ accessToken: 'not-a-jwt', expiresIn: 300 });
    await s.intercept(event());
    expect(s.audit[0].jti_out).toBeUndefined();
  });

  test('no console output at all', async () => {
    const spies = [jest.spyOn(console, 'log'), jest.spyOn(console, 'error'), jest.spyOn(process.stdout, 'write')];
    try {
      const s = setup();
      await s.intercept(event());
      s.exchange.mockRejectedValue(new Error(`leak ${USER_TOKEN}`));
      await s.intercept(event());
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});

describe('with the real verifier', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://cognito-idp.us-west-2.amazonaws.com/pool';
  const nowSeconds = 1_700_000_000;
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' };

  function mint(claims: Record<string, unknown>, key = privateKey): string {
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const head = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc(claims)}`;
    const sig = createSign('RSA-SHA256').update(head).sign(key).toString('base64url');
    return `${head}.${sig}`;
  }

  function real() {
    const verifier = new TokenVerifier({
      issuer,
      now: () => nowSeconds * 1000,
      fetch: (async () => new Response(JSON.stringify({ keys: [jwk] }))) as typeof fetch,
    });
    return setup(goodClaims, { verifier });
  }

  const claims = { ...goodClaims, iss: issuer, exp: nowSeconds + 300 };

  test('a valid token is forwarded', async () => {
    const s = real();
    const token = mint(claims);
    forwarded(await s.intercept(event({ headers: { authorization: `Bearer ${token}` } })));
    expect(s.exchange).toHaveBeenCalledWith(expect.objectContaining({ subjectToken: token }));
  });

  test('an expired token, a forged signature and a wrong issuer are refused before any exchange', async () => {
    const s = real();
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    for (const token of [
      mint({ ...claims, exp: nowSeconds - 100 }),
      mint(claims, other),
      mint({ ...claims, iss: 'https://evil.example/pool' }),
    ]) {
      expect(refused(await s.intercept(event({ headers: { authorization: `Bearer ${token}` } }))).reason).toBe('invalid token');
    }
    expect(s.exchange).not.toHaveBeenCalled();
  });
});
