// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import {
  agentToken, ANALYST_CLIENT, AGENT_INGRESS_CLIENT, AUDIENCE, BILLING_SCOPE, FALLBACK_CLIENT, hop1Token, hop2Token, ISSUER,
  makeVerifier, NOW, NOW_MS, OTHER_KEY, POOL_KEY, READER_CLIENT, REPORTS_SCOPE, sign, signInToken, TOOL_INGRESS_CLIENT,
} from './tokens';
import { ExchangeClient, TokenEndpointError } from '../../src/shared/exchange-client';
import { GATEWAY_REFUSALS, REFUSAL_CODE } from '../../src/shared/types';
import { TokenVerificationError, TokenVerifier } from '../../src/shared/verify-token';
import {
  createToolInterceptor, MAX_CACHE_ENTRIES, ToolInterceptorConfig, ToolInterceptorEvent, ToolInterceptorResult,
} from '../../src/tool-gateway/interceptor-core';

const SECRET = 'tool-ingress-secret-value';
const CONFIG: ToolInterceptorConfig = {
  audience: AUDIENCE,
  agentIngressClientId: AGENT_INGRESS_CLIENT,
  agentClientIds: [ANALYST_CLIENT, READER_CLIENT],
  toolScopes: {
    'reports_read': REPORTS_SCOPE,
    'reports-read___reports_read': REPORTS_SCOPE,
    'billing_read': BILLING_SCOPE,
    'billing-read___billing_read': BILLING_SCOPE,
  },
  tenantClaim: 'tenant_id',
  cacheEnabled: true,
  cacheCutoffSeconds: 60,
};

type ExchangeCall = Parameters<ExchangeClient['exchange']>[0];

function setup(overrides: Partial<ToolInterceptorConfig> = {}, hooks: { verifier?: TokenVerifier } = {}) {
  const state = { now: NOW_MS, issued: 0, expiresIn: 300, failWith: undefined as unknown, secretReads: 0 };
  const lines: string[] = [];
  const calls: ExchangeCall[] = [];
  const exchange = {
    exchange: jest.fn(async (request: ExchangeCall) => {
      calls.push(request);
      if (state.failWith !== undefined) throw state.failWith;
      state.issued += 1;
      const jti = `jti-hop2-issued-${state.issued}`;
      const accessToken = sign(POOL_KEY, { client_id: TOOL_INGRESS_CLIENT, jti, scope: request.scopes.join(' ') });
      return { accessToken, expiresIn: state.expiresIn };
    }),
  };
  const interceptor = createToolInterceptor({
    config: { ...CONFIG, ...overrides },
    verifier: hooks.verifier ?? makeVerifier(state),
    exchange,
    credentials: async () => {
      state.secretReads += 1;
      return { clientId: TOOL_INGRESS_CLIENT, clientSecret: SECRET };
    },
    now: () => state.now,
    write: (text) => lines.push(text),
  });
  return { state, lines, calls, exchange, interceptor };
}

interface CallOptions {
  readonly hop1?: string;
  readonly agent?: string;
  readonly name?: unknown;
  readonly id?: unknown;
  readonly headers?: Record<string, string>;
}

/** A `tools/call` event as the gateway sends it. */
function callEvent(options: CallOptions = {}): ToolInterceptorEvent {
  const headers: Record<string, string> = options.headers ?? {
    'Authorization': `Bearer ${options.hop1 ?? hop1Token()}`,
    'x-agent-token': options.agent ?? agentToken(),
    'Content-Type': 'application/json',
  };
  return {
    interceptorInputVersion: '1.0',
    mcp: {
      gatewayRequest: {
        path: '/mcp',
        httpMethod: 'POST',
        headers,
        body: { jsonrpc: '2.0', id: options.id ?? 7, method: 'tools/call', params: { name: options.name ?? 'reports_read', arguments: {} } },
      },
    },
  };
}

const refusalOf = (result: ToolInterceptorResult) => {
  const response = result.mcp.transformedGatewayResponse;
  expect(response).toBeDefined();
  const body = response?.body as { jsonrpc: string; id: unknown; error: { code: number; message: string } };
  expect(body.jsonrpc).toBe('2.0');
  expect(body.error.code).toBe(REFUSAL_CODE);
  expect(result.mcp.transformedGatewayRequest).toBeUndefined();
  return body.error.message;
};

const auditOf = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, string>);

describe('methods other than tools/call', () => {
  test.each(['initialize', 'tools/list', 'ping', 'notifications/initialized', 'resources/list'])('%s passes unchanged, with no token and no exchange', async (method) => {
    const { interceptor, exchange, lines } = setup();
    const body = { jsonrpc: '2.0', id: 1, method, params: { cursor: 'x' } };
    const result = await interceptor.handle({ mcp: { gatewayRequest: { headers: {}, body } } });
    expect(result).toEqual({ interceptorOutputVersion: '1.0', mcp: { transformedGatewayRequest: { body } } });
    expect(exchange.exchange).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  test.each([
    ['a batch that could hide a tools/call', [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'reports_read' } }]],
    ['a body with no method', { jsonrpc: '2.0', id: 1 }],
    ['a method that is not a string', { jsonrpc: '2.0', id: 1, method: ['tools/call'] }],
    ['a body that is a string', 'tools/call'],
    ['no body', undefined],
  ])('%s is refused with internal error', async (_label, body) => {
    const { interceptor, exchange } = setup();
    const result = await interceptor.handle({ mcp: { gatewayRequest: { headers: callEvent().mcp?.gatewayRequest?.headers, body } } });
    expect(refusalOf(result)).toBe('internal error');
    expect(exchange.exchange).not.toHaveBeenCalled();
  });

  test('an event with no mcp part is refused', async () => {
    const { interceptor } = setup();
    expect(refusalOf(await interceptor.handle({}))).toBe('internal error');
    expect(refusalOf(await interceptor.handle(undefined as unknown as ToolInterceptorEvent))).toBe('internal error');
  });

  test('a method that only looks like tools/call is passed on as another method, not exchanged', async () => {
    const { interceptor, exchange } = setup();
    const body = { jsonrpc: '2.0', id: 1, method: 'Tools/Call', params: { name: 'reports_read' } };
    const result = await interceptor.handle({ mcp: { gatewayRequest: { headers: {}, body } } });
    // Only the exact method `tools/call` reaches a target; the gateway answers any other method itself.
    expect(result.mcp.transformedGatewayRequest?.headers).toBeUndefined();
    expect(exchange.exchange).not.toHaveBeenCalled();
  });
});

describe('a valid tools/call', () => {
  test('exchanges once, for the one scope of the tool, with the agent as actor', async () => {
    const { interceptor, calls, lines, state } = setup();
    const hop1 = hop1Token();
    const agent = agentToken();
    const result = await interceptor.handle(callEvent({ hop1, agent }), 'req-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      client: { clientId: TOOL_INGRESS_CLIENT, clientSecret: SECRET },
      subjectToken: hop1,
      actorToken: agent,
      audience: AUDIENCE,
      scopes: [REPORTS_SCOPE],
    });
    expect(state.secretReads).toBe(1);
    const out = result.mcp.transformedGatewayRequest;
    expect(out?.headers).toEqual({ Authorization: expect.stringMatching(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/) });
    expect(out?.body).toEqual({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'reports_read', arguments: {} } });
    expect(Object.keys(out?.headers ?? {}).map((h) => h.toLowerCase())).not.toContain('x-agent-token');
    expect(result.mcp.transformedGatewayResponse).toBeUndefined();
    expect(JSON.stringify(out?.headers)).not.toContain(hop1);
    expect(JSON.stringify(out?.headers)).not.toContain(agent);
    expect(auditOf(lines)).toEqual([expect.objectContaining({
      hop: 'tool-ingress',
      decision: 'exchanged',
      user: 'user-a',
      tenant: 'A',
      agent: ANALYST_CLIENT,
      scope: REPORTS_SCOPE,
      jti_in: expect.stringMatching(/^jti-hop1-/),
      jti_out: 'jti-hop2-issued-1',
      requestId: 'req-1',
    })]);
  });

  test.each([
    ['reports_read', REPORTS_SCOPE], ['billing_read', BILLING_SCOPE],
    ['reports-read___reports_read', REPORTS_SCOPE], ['billing-read___billing_read', BILLING_SCOPE],
  ])('the tool %s maps to its own scope only', async (name, scope) => {
    const { interceptor, calls } = setup();
    await interceptor.handle(callEvent({ name }));
    expect(calls[0].scopes).toEqual([scope]);
  });

  test('header names are matched without regard to case and the scheme may be lower case', async () => {
    const { interceptor, exchange } = setup();
    const result = await interceptor.handle(callEvent({ headers: { 'authorization': `bearer ${hop1Token()}`, 'X-AGENT-TOKEN': agentToken() } }));
    expect(result.mcp.transformedGatewayRequest).toBeDefined();
    expect(exchange.exchange).toHaveBeenCalledTimes(1);
  });

  test.each([[1], ['abc'], [null], [undefined], [{}]])('the request id %p is echoed only when it is a string or a number', async (id) => {
    const { interceptor } = setup();
    const event = callEvent({ hop1: 'bad' });
    const body = event.mcp?.gatewayRequest?.body as Record<string, unknown>;
    const result = await interceptor.handle({ mcp: { gatewayRequest: { ...event.mcp?.gatewayRequest, body: { ...body, id } } } });
    const response = result.mcp.transformedGatewayResponse?.body as { id: unknown };
    expect(response.id).toBe(typeof id === 'string' || typeof id === 'number' ? id : null);
  });
});

describe('every refusal reason', () => {
  const reasons = new Set<string>();
  afterAll(() => {
    // The table of spec §5.2 is covered in full.
    expect([...reasons].sort()).toEqual([...GATEWAY_REFUSALS].sort());
  });

  async function refused(
    expected: string, event: ToolInterceptorEvent, hooks: Parameters<typeof setup>[1] = {}, overrides: Partial<ToolInterceptorConfig> = {},
  ) {
    const ctx = setup(overrides, hooks);
    const result = await ctx.interceptor.handle(event);
    const reason = refusalOf(result);
    expect(reason).toBe(expected);
    reasons.add(reason);
    expect(ctx.exchange.exchange).not.toHaveBeenCalled();
    const lines = auditOf(ctx.lines);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ hop: 'tool-ingress', decision: 'refused', reason: expected });
    // No token and no secret in the refusal or the line.
    const text = JSON.stringify(result) + ctx.lines.join('');
    expect(text).not.toMatch(/eyJ/);
    expect(text).not.toContain(SECRET);
    return { ...ctx, result, line: lines[0] };
  }

  describe('missing token', () => {
    test.each([
      ['no Authorization', { 'x-agent-token': agentToken() }],
      ['no x-agent-token', { Authorization: `Bearer ${hop1Token()}` }],
      ['neither', {}],
      ['Authorization that is not a bearer', { 'Authorization': `Basic ${hop1Token()}`, 'x-agent-token': agentToken() }],
      ['an empty bearer', { 'Authorization': 'Bearer ', 'x-agent-token': agentToken() }],
      ['a bearer with two parts', { 'Authorization': `Bearer ${hop1Token()} extra`, 'x-agent-token': agentToken() }],
      ['an empty x-agent-token', { 'Authorization': `Bearer ${hop1Token()}`, 'x-agent-token': '   ' }],
    ])('%s', async (_label, headers) => {
      await refused('missing token', callEvent({ headers }));
    });

    test('no headers at all (passRequestHeaders off)', async () => {
      const event = callEvent();
      const request = event.mcp?.gatewayRequest;
      await refused('missing token', { mcp: { gatewayRequest: { path: request?.path, httpMethod: request?.httpMethod, body: request?.body } } });
    });
  });

  describe('invalid token (the hop-1 token)', () => {
    test('a forged signature', async () => {
      await refused('invalid token', callEvent({ hop1: hop1Token({}, OTHER_KEY) }));
    });

    test('an expired token', async () => {
      await refused('invalid token', callEvent({ hop1: hop1Token({ exp: NOW - 120 }) }));
    });

    test.each([
      ['not a token', 'not-a-token'],
      ['an unsigned token', `${Buffer.from('{"alg":"none","kid":"pool-key"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: ISSUER, token_use: 'access', exp: NOW + 300 })).toString('base64url')}.`],
      ['another issuer', hop1Token({ iss: 'https://cognito-idp.eu-central-1.example.com/other-pool' })],
      ['an id token', hop1Token({ token_use: 'id' })],
    ])('%s', async (_label, hop1) => {
      await refused('invalid token', callEvent({ hop1 }));
    });

    test.each([
      ['a sign-in token (no act, no aud, the sign-in client)', () => signInToken()],
      ['a hop-2 token (the tool-ingress client)', () => hop2Token()],
      ['an agent token (no act, no aud, an agent client)', () => agentToken()],
      ['the fallback client\'s token', () => agentToken(FALLBACK_CLIENT)],
      ['a hop-1 token of the wrong client', () => hop1Token({ client_id: 'someotherclient' })],
      ['a hop-1 token with no client', () => hop1Token({ client_id: undefined })],
      ['a hop-1 token with no audience', () => hop1Token({ aud: undefined })],
      ['a hop-1 token for another audience', () => hop1Token({ aud: 'billing' })],
      ['a hop-1 token for two audiences', () => hop1Token({ aud: ['tools', 'billing'] })],
      ['a hop-1 token with no act', () => hop1Token({ act: undefined })],
      ['a hop-1 token whose act has no client_id', () => hop1Token({ act: { sub: ANALYST_CLIENT } })],
      ['a hop-1 token whose act client_id is empty', () => hop1Token({ act: { client_id: '' } })],
      ['a hop-1 token whose act client_id is not a string', () => hop1Token({ act: { client_id: 7 } })],
      ['a hop-1 token with no jti', () => hop1Token({ jti: undefined })],
    ])('%s is refused even though its signature is good', async (_label, make) => {
      const { calls } = await refused('invalid token', callEvent({ hop1: make() }));
      expect(calls).toHaveLength(0);
    });

    test('a list of one audience is accepted (the claim is a string in Cognito, a list elsewhere)', async () => {
      const ctx = setup();
      const result = await ctx.interceptor.handle(callEvent({ hop1: hop1Token({ aud: ['tools'] }) }));
      expect(result.mcp.transformedGatewayRequest).toBeDefined();
    });

    test('Authorization given under two keys that differ only in case', async () => {
      await refused('invalid token', callEvent({ headers: { 'Authorization': `Bearer ${hop1Token()}`, 'authorization': `Bearer ${hop1Token()}`, 'x-agent-token': agentToken() } }));
    });

    test('the key fetch fails: the token is refused as an internal error, not accepted without a signature check', async () => {
      const state = { now: NOW_MS };
      const down = new TokenVerifier({ issuer: ISSUER, now: () => state.now, fetch: (async () => { throw new Error('down'); }) as unknown as typeof fetch });
      await refused('internal error', callEvent(), { verifier: down });
    });

    test('the key fetch fails on the agent token: an internal error too', async () => {
      const state = { now: NOW_MS };
      const real = makeVerifier(state);
      const hop1 = hop1Token();
      const verifier = {
        verify: async (token: string) => {
          if (token === hop1) return real.verify(token);
          throw new TokenVerificationError('jwks unavailable');
        },
      };
      await refused('internal error', callEvent({ hop1 }), { verifier: verifier as unknown as TokenVerifier });
    });

    test('the audit line of a refused hop-1 token carries no claim from it', async () => {
      const { line } = await refused('invalid token', callEvent({ hop1: hop1Token({ sub: 'attacker' }, OTHER_KEY) }));
      expect(line.user).toBeUndefined();
      expect(line.jti_in).toBeUndefined();
    });
  });

  describe('invalid agent token', () => {
    test('a forged signature', async () => {
      await refused('invalid agent token', callEvent({ agent: agentToken(ANALYST_CLIENT, {}, OTHER_KEY) }));
    });

    test('an expired token', async () => {
      await refused('invalid agent token', callEvent({ agent: agentToken(ANALYST_CLIENT, { exp: NOW - 120 }) }));
    });

    test.each([
      ['not a token', 'garbage'],
      ['an id token', agentToken(ANALYST_CLIENT, { token_use: 'id' })],
      ['another issuer', agentToken(ANALYST_CLIENT, { iss: 'https://cognito-idp.eu-central-1.example.com/other-pool' })],
    ])('%s', async (_label, agent) => {
      await refused('invalid agent token', callEvent({ agent }));
    });

    test.each([
      ['the fallback client\'s token', () => agentToken(FALLBACK_CLIENT)],
      ['a sign-in token', () => signInToken()],
      ['a hop-1 token', () => hop1Token()],
      ['a hop-2 token', () => hop2Token()],
      ['an agent token of an undeclared client', () => agentToken('rogueagent')],
      ['a token with no client', () => agentToken(ANALYST_CLIENT, { client_id: undefined })],
      ['an agent token that carries act', () => agentToken(ANALYST_CLIENT, { act: { client_id: ANALYST_CLIENT } })],
      ['an agent token that carries aud', () => agentToken(ANALYST_CLIENT, { aud: AUDIENCE })],
    ])('%s, validly signed, in x-agent-token', async (_label, make) => {
      const { calls } = await refused('invalid agent token', callEvent({ agent: make() }));
      expect(calls).toHaveLength(0);
    });

    test('the audit line names the verified user, tenant and the agent the hop-1 token claims', async () => {
      const { line } = await refused('invalid agent token', callEvent({ agent: agentToken('rogueagent') }));
      expect(line).toMatchObject({ user: 'user-a', tenant: 'A', agent: ANALYST_CLIENT, jti_in: expect.stringMatching(/^jti-hop1-/) });
    });

    test('the audit line reads the tenant from the configured claim', async () => {
      const { line } = await refused('invalid agent token', callEvent({ hop1: hop1Token({ custom_tenant: 'Z' }), agent: agentToken('rogueagent') }), {}, { tenantClaim: 'custom_tenant' });
      expect(line).toMatchObject({ tenant: 'Z' });
    });

    test('a tenant claim that is a list of one is read; a longer list is not', async () => {
      const one = await refused('invalid agent token', callEvent({ hop1: hop1Token({ tenant_id: ['A'] }), agent: agentToken('rogueagent') }));
      expect(one.line).toMatchObject({ tenant: 'A' });
      const two = await refused('invalid agent token', callEvent({ hop1: hop1Token({ tenant_id: ['A', 'B'] }), agent: agentToken('rogueagent') }));
      expect(two.line.tenant).toBeUndefined();
    });

    test('x-agent-token given under two keys that differ only in case', async () => {
      await refused('invalid agent token', callEvent({ headers: { 'Authorization': `Bearer ${hop1Token()}`, 'x-agent-token': agentToken(), 'X-Agent-Token': agentToken() } }));
    });

    test('the hop-1 token sent in both headers', async () => {
      const token = hop1Token();
      await refused('invalid agent token', callEvent({ hop1: token, agent: token }));
    });

    test('the two tokens swapped: the agent token in Authorization is refused first', async () => {
      await refused('invalid token', callEvent({ hop1: agentToken(), agent: hop1Token() }));
    });
  });

  describe('agent mismatch', () => {
    test('a valid token of another declared agent', async () => {
      const { line } = await refused('agent mismatch', callEvent({ hop1: hop1Token(), agent: agentToken(READER_CLIENT) }));
      expect(line).toMatchObject({ agent: ANALYST_CLIENT, user: 'user-a' });
    });

    test('the same agent, issued to the other: the reader\'s hop-1 token with the analyst\'s token', async () => {
      await refused('agent mismatch', callEvent({ hop1: hop1Token({ act: { client_id: READER_CLIENT } }), agent: agentToken(ANALYST_CLIENT) }));
    });
  });

  describe('unknown tool', () => {
    test.each([
      ['a name that is not in the map', 'admin_read'],
      ['a name that differs in case', 'Reports_Read'],
      ['a name with a trailing space', 'reports_read '],
      ['a name with another target prefix', 'billing-read___reports_read'],
      ['an inherited property name', 'constructor'],
      ['__proto__', '__proto__'],
      ['an empty name', ''],
      ['a name that is not a string', 7],
      ['a name that is a list', ['reports_read']],
    ])('%s', async (_label, name) => {
      await refused('unknown tool', callEvent({ name }));
    });

    test('no params', async () => {
      const event = callEvent();
      const request = event.mcp?.gatewayRequest;
      await refused('unknown tool', { mcp: { gatewayRequest: { ...request, body: { jsonrpc: '2.0', id: 1, method: 'tools/call' } } } });
    });

    test('params that are a string', async () => {
      const event = callEvent();
      const request = event.mcp?.gatewayRequest;
      await refused('unknown tool', { mcp: { gatewayRequest: { ...request, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: 'reports_read' } } } });
    });

    test('the tokens are checked first: an unknown tool with a forged agent token is an invalid agent token', async () => {
      await refused('invalid agent token', callEvent({ name: 'admin_read', agent: agentToken(ANALYST_CLIENT, {}, OTHER_KEY) }));
    });
  });

  describe('failures of the exchange', () => {
    test('exchange refused', async () => {
      const ctx = setup();
      ctx.state.failWith = new TokenEndpointError('refused', 400, 'invalid_grant', 'Requested scopes are not permitted for this subject token');
      const result = await ctx.interceptor.handle(callEvent());
      expect(refusalOf(result)).toBe('exchange refused');
      reasons.add('exchange refused');
      expect(auditOf(ctx.lines)).toEqual([expect.objectContaining({ decision: 'refused', reason: 'exchange refused', agent: ANALYST_CLIENT, scope: REPORTS_SCOPE })]);
      expect(JSON.stringify(result)).not.toContain('Requested scopes');
    });

    test('throttled, and not retried inside the interceptor', async () => {
      const ctx = setup();
      ctx.state.failWith = new TokenEndpointError('throttled', 429, 'too_many_requests');
      expect(refusalOf(await ctx.interceptor.handle(callEvent()))).toBe('throttled');
      reasons.add('throttled');
      expect(ctx.exchange.exchange).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['an upstream failure', new TokenEndpointError('upstream', 503)],
      ['an error that is not from the token endpoint', new Error('boom')],
    ])('%s is internal error', async (_label, failure) => {
      const ctx = setup();
      ctx.state.failWith = failure;
      expect(refusalOf(await ctx.interceptor.handle(callEvent()))).toBe('internal error');
      reasons.add('internal error');
    });

    test('the secret cannot be read: internal error and nothing exchanged', async () => {
      const state = { now: NOW_MS };
      const exchange = { exchange: jest.fn() };
      const lines: string[] = [];
      const interceptor = createToolInterceptor({
        config: CONFIG, verifier: makeVerifier(state), exchange, credentials: async () => { throw new Error('AccessDenied'); }, now: () => state.now, write: (t) => lines.push(t),
      });
      expect(refusalOf(await interceptor.handle(callEvent()))).toBe('internal error');
      expect(exchange.exchange).not.toHaveBeenCalled();
      expect(lines.join('')).not.toContain('AccessDenied');
    });

    test('a verifier that fails for a reason other than a bad token is internal error', async () => {
      const verifier = { verify: async () => { throw new Error('out of memory'); } } as unknown as TokenVerifier;
      await refused('internal error', callEvent(), { verifier });
    });

    test('a refused exchange is not cached', async () => {
      const ctx = setup();
      const event = callEvent();
      ctx.state.failWith = new TokenEndpointError('refused', 400, 'invalid_grant');
      await ctx.interceptor.handle(event);
      expect(ctx.interceptor.cacheSize()).toBe(0);
      ctx.state.failWith = undefined;
      const retry = await ctx.interceptor.handle(event);
      expect(retry.mcp.transformedGatewayRequest).toBeDefined();
      expect(ctx.exchange.exchange).toHaveBeenCalledTimes(2);
    });

    test('a throttled exchange is not cached', async () => {
      const ctx = setup();
      const event = callEvent();
      ctx.state.failWith = new TokenEndpointError('throttled', 429);
      await ctx.interceptor.handle(event);
      expect(ctx.interceptor.cacheSize()).toBe(0);
    });
  });
});

describe('the cache', () => {
  test('a miss exchanges, a hit does not, and the hit is audited as cached with the same jti', async () => {
    const { interceptor, exchange, lines } = setup();
    const event = callEvent();
    const first = await interceptor.handle(event);
    const second = await interceptor.handle(event);
    expect(exchange.exchange).toHaveBeenCalledTimes(1);
    expect(second.mcp.transformedGatewayRequest?.headers).toEqual(first.mcp.transformedGatewayRequest?.headers);
    const audits = auditOf(lines);
    expect(audits.map((a) => a.decision)).toEqual(['exchanged', 'cached']);
    expect(audits[1].jti_out).toBe(audits[0].jti_out);
    expect(audits[1].jti_in).toBe(audits[0].jti_in);
    expect(interceptor.cacheSize()).toBe(1);
  });

  test('another scope is another entry', async () => {
    const { interceptor, exchange } = setup();
    const hop1 = hop1Token();
    const agent = agentToken();
    await interceptor.handle(callEvent({ hop1, agent, name: 'reports_read' }));
    await interceptor.handle(callEvent({ hop1, agent, name: 'billing_read' }));
    await interceptor.handle(callEvent({ hop1, agent, name: 'reports_read' }));
    expect(exchange.exchange).toHaveBeenCalledTimes(2);
    expect(interceptor.cacheSize()).toBe(2);
  });

  test('the listed name and the declared name of one tool share an entry', async () => {
    const { interceptor, exchange } = setup();
    const hop1 = hop1Token();
    const agent = agentToken();
    await interceptor.handle(callEvent({ hop1, agent, name: 'reports_read' }));
    await interceptor.handle(callEvent({ hop1, agent, name: 'reports-read___reports_read' }));
    expect(exchange.exchange).toHaveBeenCalledTimes(1);
  });

  test('another hop-1 token (a new jti) is a miss: a new agent call', async () => {
    const { interceptor, exchange } = setup();
    await interceptor.handle(callEvent());
    await interceptor.handle(callEvent());
    expect(exchange.exchange).toHaveBeenCalledTimes(2);
  });

  test('the entry is dropped the cutoff before its expiry and the next call exchanges again', async () => {
    const { interceptor, exchange, state } = setup();
    const event = callEvent({ hop1: hop1Token({ exp: NOW + 3600 }) });
    await interceptor.handle(event);
    state.now = NOW_MS + (300 - 61) * 1000; // issued token lives 300 s; 61 s before its expiry
    await interceptor.handle(event);
    expect(exchange.exchange).toHaveBeenCalledTimes(1);
    state.now = NOW_MS + (300 - 60) * 1000; // exactly at the cutoff
    await interceptor.handle(event);
    expect(exchange.exchange).toHaveBeenCalledTimes(2);
    expect(interceptor.cacheSize()).toBe(1);
  });

  test('a larger cutoff drops an entry earlier (the prop that lets a test see an eviction)', async () => {
    const { interceptor, exchange, state } = setup({ cacheCutoffSeconds: 250 });
    const event = callEvent({ hop1: hop1Token({ exp: NOW + 3600 }) });
    await interceptor.handle(event);
    state.now = NOW_MS + 51 * 1000;
    await interceptor.handle(event);
    expect(exchange.exchange).toHaveBeenCalledTimes(2);
  });

  test('an entry never outlives the hop-1 token it came from', async () => {
    const { interceptor, exchange, state } = setup();
    state.expiresIn = 3600;
    const event = callEvent({ hop1: hop1Token({ exp: NOW + 200 }), agent: agentToken(ANALYST_CLIENT, { exp: NOW + 3600 }) });
    await interceptor.handle(event);
    state.now = NOW_MS + 139 * 1000; // 61 s before the hop-1 token's expiry
    await interceptor.handle(event);
    expect(exchange.exchange).toHaveBeenCalledTimes(1);
    state.now = NOW_MS + 140 * 1000;
    await interceptor.handle(event);
    expect(exchange.exchange).toHaveBeenCalledTimes(2);
  });

  test('the cache is bounded: the oldest entry is evicted first', async () => {
    const { interceptor, exchange, state } = setup();
    state.expiresIn = 3600;
    const agent = agentToken(ANALYST_CLIENT, { exp: NOW + 7200 });
    const events = Array.from({ length: MAX_CACHE_ENTRIES + 1 }, () => callEvent({ hop1: hop1Token({ exp: NOW + 7200 }), agent }));
    for (const event of events) await interceptor.handle(event);
    expect(interceptor.cacheSize()).toBe(MAX_CACHE_ENTRIES);
    expect(exchange.exchange).toHaveBeenCalledTimes(MAX_CACHE_ENTRIES + 1);
    await interceptor.handle(events[1]); // the second oldest is still there
    expect(exchange.exchange).toHaveBeenCalledTimes(MAX_CACHE_ENTRIES + 1);
    await interceptor.handle(events[0]); // the oldest was evicted
    expect(exchange.exchange).toHaveBeenCalledTimes(MAX_CACHE_ENTRIES + 2);
  });

  test('expired entries go before live ones are evicted', async () => {
    const { interceptor, state } = setup();
    state.expiresIn = 100;
    const agent = agentToken(ANALYST_CLIENT, { exp: NOW + 7200 });
    for (let i = 0; i < 10; i += 1) await interceptor.handle(callEvent({ hop1: hop1Token({ exp: NOW + 7200 }), agent }));
    expect(interceptor.cacheSize()).toBe(10);
    state.now = NOW_MS + 200 * 1000;
    await interceptor.handle(callEvent({ hop1: hop1Token({ exp: NOW + 7200 }), agent: agentToken(ANALYST_CLIENT, { exp: NOW + 7200 }) }));
    expect(interceptor.cacheSize()).toBe(1);
  });

  test('with the cache off every call exchanges', async () => {
    const { interceptor, exchange } = setup({ cacheEnabled: false });
    const event = callEvent();
    await interceptor.handle(event);
    await interceptor.handle(event);
    expect(exchange.exchange).toHaveBeenCalledTimes(2);
    expect(interceptor.cacheSize()).toBe(0);
  });
});

describe('a warm cache never skips a check', () => {
  /** Warms the cache with a legitimate call and returns what a second, attacking call needs. */
  async function warm() {
    const ctx = setup();
    const hop1 = hop1Token({ exp: NOW + 3600 });
    const agent = agentToken(ANALYST_CLIENT, { exp: NOW + 3600 });
    const first = await ctx.interceptor.handle(callEvent({ hop1, agent }));
    expect(first.mcp.transformedGatewayRequest).toBeDefined();
    expect(ctx.interceptor.cacheSize()).toBe(1);
    ctx.lines.length = 0;
    return { ...ctx, hop1, agent, issuedHeaders: first.mcp.transformedGatewayRequest?.headers };
  }

  function expectNothingIssued(result: ToolInterceptorResult, issued: Record<string, string> | undefined, exchange: { exchange: jest.Mock }) {
    expect(issued?.Authorization).toMatch(/^Bearer /);
    expect(result.mcp.transformedGatewayRequest).toBeUndefined();
    // The cached token is not in the answer, in any form.
    expect(JSON.stringify(result)).not.toContain((issued?.Authorization ?? '').slice('Bearer '.length));
    expect(exchange.exchange).toHaveBeenCalledTimes(1); // only the warming call
  }

  test('a forged agent token with the right client id', async () => {
    const { interceptor, hop1, exchange, issuedHeaders, lines } = await warm();
    const forged = agentToken(ANALYST_CLIENT, { exp: NOW + 3600 }, OTHER_KEY);
    const result = await interceptor.handle(callEvent({ hop1, agent: forged }));
    expect(refusalOf(result)).toBe('invalid agent token');
    expectNothingIssued(result, issuedHeaders, exchange);
    expect(auditOf(lines)).toEqual([expect.objectContaining({ decision: 'refused', reason: 'invalid agent token' })]);
  });

  test('an expired agent token', async () => {
    const { interceptor, hop1, exchange, state, issuedHeaders } = await warm();
    // The cached token is still live (it was issued for 300 s from NOW, and the cutoff is 60 s), the agent token is not.
    state.now = NOW_MS + 1 * 1000;
    const stale = agentToken(ANALYST_CLIENT, { exp: NOW - 100 });
    const result = await interceptor.handle(callEvent({ hop1, agent: stale }));
    expect(refusalOf(result)).toBe('invalid agent token');
    expectNothingIssued(result, issuedHeaders, exchange);
  });

  test('the agent token of the original call, after it has expired, while the cached token is still live', async () => {
    const ctx = setup();
    ctx.state.expiresIn = 3600;
    const hop1 = hop1Token({ exp: NOW + 3600 });
    const agent = agentToken(ANALYST_CLIENT, { exp: NOW + 300 });
    await ctx.interceptor.handle(callEvent({ hop1, agent }));
    ctx.state.now = NOW_MS + 306 * 1000; // past exp plus the verifier's 5 s skew
    ctx.lines.length = 0;
    const result = await ctx.interceptor.handle(callEvent({ hop1, agent }));
    expect(refusalOf(result)).toBe('invalid agent token');
    expect(ctx.exchange.exchange).toHaveBeenCalledTimes(1);
  });

  test('a valid token of another agent', async () => {
    const { interceptor, hop1, exchange, issuedHeaders } = await warm();
    const result = await interceptor.handle(callEvent({ hop1, agent: agentToken(READER_CLIENT, { exp: NOW + 3600 }) }));
    expect(refusalOf(result)).toBe('agent mismatch');
    expectNothingIssued(result, issuedHeaders, exchange);
  });

  test.each([
    ['the fallback client', () => agentToken(FALLBACK_CLIENT, { exp: NOW + 3600 })],
    ['a sign-in token', () => signInToken({ exp: NOW + 3600 })],
    ['the cached hop-1 token itself', undefined],
  ])('a valid token of an undeclared client (%s)', async (_label, make) => {
    const { interceptor, hop1, exchange, issuedHeaders } = await warm();
    const result = await interceptor.handle(callEvent({ hop1, agent: make === undefined ? hop1 : make() }));
    expect(refusalOf(result)).toBe('invalid agent token');
    expectNothingIssued(result, issuedHeaders, exchange);
  });

  test('a forged hop-1 token that copies the jti of the cached one', async () => {
    const { interceptor, agent, exchange, issuedHeaders, hop1 } = await warm();
    const claims = JSON.parse(Buffer.from(hop1.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    const forged = hop1Token({ jti: claims.jti, sub: 'attacker', exp: NOW + 3600 }, OTHER_KEY);
    const result = await interceptor.handle(callEvent({ hop1: forged, agent }));
    expect(refusalOf(result)).toBe('invalid token');
    expectNothingIssued(result, issuedHeaders, exchange);
  });

  test('an expired hop-1 token whose cache entry is still live', async () => {
    const ctx = setup();
    ctx.state.expiresIn = 3600;
    const hop1 = hop1Token({ exp: NOW + 200 });
    const agent = agentToken(ANALYST_CLIENT, { exp: NOW + 3600 });
    await ctx.interceptor.handle(callEvent({ hop1, agent }));
    ctx.state.now = NOW_MS + 300 * 1000;
    const result = await ctx.interceptor.handle(callEvent({ hop1, agent }));
    expect(refusalOf(result)).toBe('invalid token');
    expect(ctx.exchange.exchange).toHaveBeenCalledTimes(1);
  });

  test('a tool that is not in the map', async () => {
    const { interceptor, hop1, agent, exchange, issuedHeaders } = await warm();
    const result = await interceptor.handle(callEvent({ hop1, agent, name: 'admin_read' }));
    expect(refusalOf(result)).toBe('unknown tool');
    expectNothingIssued(result, issuedHeaders, exchange);
  });

  test('the legitimate repeat still hits the cache', async () => {
    const { interceptor, hop1, agent, exchange, issuedHeaders } = await warm();
    const result = await interceptor.handle(callEvent({ hop1, agent }));
    expect(result.mcp.transformedGatewayRequest?.headers).toEqual(issuedHeaders);
    expect(exchange.exchange).toHaveBeenCalledTimes(1);
  });
});

describe('with the real exchange client', () => {
  test('the request to the token endpoint carries the two tokens, one scope and the tool-ingress client only', async () => {
    const state = { now: NOW_MS };
    const lines: string[] = [];
    const requests: { url: string; headers: Record<string, string>; body: URLSearchParams }[] = [];
    const fetchDouble = jest.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
      requests.push({ url, headers: init.headers, body: new URLSearchParams(init.body) });
      return new Response(JSON.stringify({ access_token: sign(POOL_KEY, { jti: 'j2' }), expires_in: 300, token_type: 'Bearer' }), { status: 200 });
    });
    const interceptor = createToolInterceptor({
      config: CONFIG,
      verifier: makeVerifier(state),
      exchange: new ExchangeClient({ tokenEndpoint: 'https://login.example.com/oauth2/token', fetch: fetchDouble as unknown as typeof fetch }),
      credentials: async () => ({ clientId: TOOL_INGRESS_CLIENT, clientSecret: SECRET }),
      now: () => state.now,
      write: (t) => lines.push(t),
    });
    const hop1 = hop1Token();
    const agent = agentToken();
    await interceptor.handle(callEvent({ hop1, agent, name: 'billing_read' }));
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://login.example.com/oauth2/token');
    expect(requests[0].headers.Authorization).toBe(`Basic ${Buffer.from(`${TOOL_INGRESS_CLIENT}:${SECRET}`).toString('base64')}`);
    expect(requests[0].body.get('subject_token')).toBe(hop1);
    expect(requests[0].body.get('actor_token')).toBe(agent);
    expect(requests[0].body.get('audience')).toBe(AUDIENCE);
    expect(requests[0].body.get('scope')).toBe(BILLING_SCOPE);
    const all = lines.join('');
    expect(all).not.toContain(hop1);
    expect(all).not.toContain(agent);
    expect(all).not.toContain(SECRET);
    expect(all).not.toMatch(/eyJ/);
  });

  test.each([
    [429, {}, 'throttled'],
    [400, { error: 'invalid_grant' }, 'exchange refused'],
    [500, {}, 'internal error'],
  ])('a %i answer from Cognito is %s', async (status, body, reason) => {
    const state = { now: NOW_MS };
    const interceptor = createToolInterceptor({
      config: CONFIG,
      verifier: makeVerifier(state),
      exchange: new ExchangeClient({ tokenEndpoint: 'https://login.example.com/oauth2/token', fetch: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch }),
      credentials: async () => ({ clientId: TOOL_INGRESS_CLIENT, clientSecret: SECRET }),
      now: () => state.now,
      write: () => undefined,
    });
    expect(refusalOf(await interceptor.handle(callEvent()))).toBe(reason);
  });
});

describe('no token in any line', () => {
  test('across a mixed run of calls, only identifiers are written', async () => {
    const { interceptor, lines } = setup();
    const tokens: string[] = [];
    const call = (opts: CallOptions) => {
      const hop1 = opts.hop1 ?? hop1Token();
      const agent = opts.agent ?? agentToken();
      tokens.push(hop1, agent);
      return interceptor.handle(callEvent({ ...opts, hop1, agent }));
    };
    await call({});
    await call({});
    await call({ agent: agentToken(READER_CLIENT) });
    await call({ hop1: hop1Token({}, OTHER_KEY) });
    await call({ name: 'nope' });
    const text = lines.join('');
    for (const token of tokens) expect(text).not.toContain(token);
    expect(text).not.toMatch(/eyJ/);
    for (const line of auditOf(lines)) expect(Object.keys(line).every((k) => ['hop', 'decision', 'reason', 'user', 'tenant', 'agent', 'scope', 'jti_in', 'jti_out', 'requestId'].includes(k))).toBe(true);
  });
});
