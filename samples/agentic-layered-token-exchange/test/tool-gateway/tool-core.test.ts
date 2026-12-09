// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import {
  agentToken, ANALYST_CLIENT, AGENT_INGRESS_CLIENT, AUDIENCE, BILLING_SCOPE, FALLBACK_CLIENT, hop1Token, hop2Token,
  REPORTS_SCOPE, signInToken, TOOL_INGRESS_CLIENT,
} from './tokens';
import { TOOL_REFUSALS } from '../../src/shared/types';
import { createToolHandler, DEMO_TOOL_DATA, ToolEvent } from '../../src/tool-gateway/tool-core';

function setup(tool: 'reports_read' | 'billing_read' = 'reports_read', scope = REPORTS_SCOPE) {
  const lines: string[] = [];
  const handler = createToolHandler({
    tool, scope, audience: AUDIENCE, expectedClientId: TOOL_INGRESS_CLIENT, tenantClaim: 'tenant_id', data: DEMO_TOOL_DATA[tool], write: (t) => lines.push(t),
  });
  return { handler, lines };
}

const event = (token: string | undefined, extra: Partial<ToolEvent> = {}): ToolEvent => ({
  headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  requestContext: { requestId: 'req-1' },
  ...extra,
});

const reasonOf = (response: { statusCode: number; body: string }) => (JSON.parse(response.body) as { error: string }).error;

describe('a valid hop-2 token', () => {
  test.each([
    ['A', 'rpt-a-001'],
    ['B', 'rpt-b-001'],
  ])('tenant %s reads its own report', async (tenant, id) => {
    const { handler, lines } = setup();
    const response = await handler(event(hop2Token({ tenant_id: tenant })));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ tool: 'reports_read', tenant, data: expect.objectContaining({ reportId: id }) });
    expect(lines.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({
      hop: 'tool', decision: 'allowed', user: 'user-a', tenant, agent: ANALYST_CLIENT, scope: REPORTS_SCOPE, jti_in: expect.stringMatching(/^jti-hop2-/), requestId: 'req-1',
    })]);
  });

  test('the billing tool answers with billing data for the tenant', async () => {
    const { handler } = setup('billing_read', BILLING_SCOPE);
    const response = await handler(event(hop2Token({ scope: BILLING_SCOPE, tenant_id: 'B' })));
    expect(JSON.parse(response.body).data).toEqual(expect.objectContaining({ invoiceId: 'inv-b-001' }));
  });

  test('the tenant may be named in the body, the query or both, as long as it is the token\'s', async () => {
    const { handler } = setup();
    const token = hop2Token();
    expect((await handler(event(token, { body: JSON.stringify({ tenant: 'A' }) }))).statusCode).toBe(200);
    expect((await handler(event(token, { queryStringParameters: { tenant: 'A' } }))).statusCode).toBe(200);
    expect((await handler(event(token, { queryStringParameters: { tenant: 'A' }, body: JSON.stringify({ tenant: 'A' }) }))).statusCode).toBe(200);
    expect((await handler(event(token, { body: Buffer.from(JSON.stringify({ tenant: 'A' })).toString('base64'), isBase64Encoded: true }))).statusCode).toBe(200);
    expect((await handler(event(token, { body: '' }))).statusCode).toBe(200);
  });

  test('a claim list of exactly one tenant is one tenant', async () => {
    const { handler } = setup();
    expect((await handler(event(hop2Token({ tenant_id: ['A'] })))).statusCode).toBe(200);
  });

  test('a list of one audience is accepted', async () => {
    const { handler } = setup();
    expect((await handler(event(hop2Token({ aud: ['tools'] })))).statusCode).toBe(200);
  });

  test('a tenant that has no data is 404, not an error of the checks', async () => {
    const { handler } = setup();
    expect((await handler(event(hop2Token({ tenant_id: 'C' })))).statusCode).toBe(404);
    expect((await handler(event(hop2Token({ tenant_id: 'constructor' })))).statusCode).toBe(404);
    expect((await handler(event(hop2Token({ tenant_id: '__proto__' })))).statusCode).toBe(404);
  });
});

describe('every refusal reason, in the order the tool checks them', () => {
  const seen = new Set<string>();
  afterAll(() => expect([...seen].sort()).toEqual([...TOOL_REFUSALS].sort()));

  async function refused(expected: string, token: string | undefined, extra: Partial<ToolEvent> = {}, setupArgs: Parameters<typeof setup> = []) {
    const { handler, lines } = setup(...setupArgs);
    const response = await handler(event(token, extra));
    expect(response.statusCode).toBe(403);
    expect(reasonOf(response)).toBe(expected);
    seen.add(expected);
    const audit = lines.map((l) => JSON.parse(l) as Record<string, string>);
    expect(audit).toEqual([expect.objectContaining({ hop: 'tool', decision: 'refused', reason: expected, requestId: 'req-1' })]);
    expect(lines.join('') + response.body).not.toMatch(/eyJ/);
    return audit[0];
  }

  describe('not an access token', () => {
    test.each([
      ['no Authorization header', undefined],
      ['a token that is not a JWT', 'abc'],
      ['a token with a payload that is not JSON', `a.${Buffer.from('nope').toString('base64url')}.c`],
      ['a payload that is a list', `a.${Buffer.from('[1]').toString('base64url')}.c`],
      ['an id token', hop2Token({ token_use: 'id' })],
      ['a token with no token_use', hop2Token({ token_use: undefined })],
    ])('%s', async (_label, token) => {
      await refused('not an access token', token);
    });

    test('Authorization that is not a bearer, or given twice', async () => {
      const { handler } = setup();
      const token = hop2Token();
      expect(reasonOf(await handler({ headers: { authorization: `Basic ${token}` } }))).toBe('not an access token');
      expect(reasonOf(await handler({ headers: { Authorization: `Bearer ${token}`, authorization: `Bearer ${token}` } }))).toBe('not an access token');
      expect(reasonOf(await handler({ headers: undefined }))).toBe('not an access token');
    });
  });

  describe('wrong audience', () => {
    test.each([
      ['a token with no audience', hop2Token({ aud: undefined })],
      ['another audience', hop2Token({ aud: 'billing' })],
      ['two audiences', hop2Token({ aud: ['tools', 'billing'] })],
      ['a sign-in token', signInToken()],
      ['an agent token', agentToken()],
      ['the target fallback client\'s token (the gateway\'s own credential)', agentToken(FALLBACK_CLIENT)],
    ])('%s', async (_label, token) => {
      await refused('wrong audience', token);
    });
  });

  describe('wrong client', () => {
    test.each([
      ['a hop-1 token sent straight to a tool', hop1Token()],
      ['a token of the agent-ingress client with one scope', hop1Token({ scope: REPORTS_SCOPE })],
      ['a token of another client', hop2Token({ client_id: 'someotherclient' })],
      ['a token with no client', hop2Token({ client_id: undefined })],
      ['a hop-2 token of the right shape from a sign-in client', hop2Token({ client_id: 'signinclient1' })],
    ])('%s', async (_label, token) => {
      await refused('wrong client', token);
    });

    test('the audit line of a hop-1 token names its user, tenant and agent', async () => {
      const line = await refused('wrong client', hop1Token());
      expect(line).toMatchObject({ user: 'user-a', agent: ANALYST_CLIENT, scope: REPORTS_SCOPE });
      expect(line.jti_in).toMatch(/^jti-hop1-/);
      expect(AGENT_INGRESS_CLIENT).not.toBe(TOOL_INGRESS_CLIENT);
    });
  });

  describe('no actor', () => {
    test.each([
      ['no act', hop2Token({ act: undefined })],
      ['an act with no client_id', hop2Token({ act: { sub: ANALYST_CLIENT } })],
      ['an act with an empty client_id', hop2Token({ act: { client_id: '' } })],
      ['an act with a client_id that is not a string', hop2Token({ act: { client_id: 5 } })],
      ['an act that is a string', hop2Token({ act: ANALYST_CLIENT })],
    ])('%s', async (_label, token) => {
      await refused('no actor', token);
    });
  });

  describe('tenant claim', () => {
    test.each([
      ['absent', undefined],
      ['an empty string', ''],
      ['null', null],
      ['an empty list', []],
    ])('missing: %s', async (_label, value) => {
      await refused('tenant claim missing', hop2Token({ tenant_id: value }));
    });

    test.each([
      ['two tenants in a list', ['A', 'B']],
      ['a number', 7],
      ['an object', { id: 'A' }],
      ['a list of one empty string', ['']],
      ['a list of one object', [{ id: 'A' }]],
    ])('ambiguous: %s', async (_label, value) => {
      await refused('tenant claim ambiguous', hop2Token({ tenant_id: value }));
    });

    test('the claim is read by the configured name, not by tenant_id', async () => {
      const lines: string[] = [];
      const handler = createToolHandler({
        tool: 'reports_read', scope: REPORTS_SCOPE, audience: AUDIENCE, expectedClientId: TOOL_INGRESS_CLIENT, tenantClaim: 'org', data: DEMO_TOOL_DATA.reports_read, write: (t) => lines.push(t),
      });
      expect(reasonOf(await handler(event(hop2Token())))).toBe('tenant claim missing');
      expect((await handler(event(hop2Token({ org: 'B' })))).statusCode).toBe(200);
    });
  });

  describe('wrong scope: exactly the one scope the operation needs', () => {
    test.each([
      ['another tool\'s scope', BILLING_SCOPE],
      ['both tools\' scopes (the hop-1 shape)', `${REPORTS_SCOPE} ${BILLING_SCOPE}`],
      ['the right scope and the agent scope', `${REPORTS_SCOPE} agent/invoke`],
      ['no scope', ''],
      ['a scope that only starts like it', `${REPORTS_SCOPE}.admin`],
      ['the right scope with a different case', 'tools/Reports.read'],
      ['the right scope twice', `${REPORTS_SCOPE} ${REPORTS_SCOPE}`],
      ['a scope list that is a JSON array', [REPORTS_SCOPE]],
      ['no scope claim', undefined],
    ])('%s', async (_label, scope) => {
      await refused('wrong scope', hop2Token({ scope }));
    });
  });

  describe('other tenant', () => {
    test.each([
      ['in the body', { body: JSON.stringify({ tenant: 'B' }) }],
      ['in the query string', { queryStringParameters: { tenant: 'B' } }],
      ['in a base64 body', { body: Buffer.from(JSON.stringify({ tenant: 'B' })).toString('base64'), isBase64Encoded: true }],
      ['an empty tenant', { body: JSON.stringify({ tenant: '' }) }],
      ['a different case', { body: JSON.stringify({ tenant: 'a' }) }],
    ])('a request for another tenant %s', async (_label, extra) => {
      const line = await refused('other tenant', hop2Token({ tenant_id: 'A' }), extra);
      expect(line.tenant).toBe('A');
    });
  });

  test('a token with several faults is refused for the first check, in the order of the list', async () => {
    // A hop-1 token has the wrong client, two scopes; with an id token_use it is not an access token first.
    await refused('not an access token', hop1Token({ token_use: 'id' }));
    await refused('wrong audience', hop1Token({ aud: undefined }));
    await refused('wrong client', hop1Token({ act: undefined }));
    await refused('no actor', hop2Token({ act: undefined, tenant_id: undefined, scope: 'x' }));
    await refused('tenant claim missing', hop2Token({ tenant_id: undefined, scope: 'x' }));
    await refused('wrong scope', hop2Token({ scope: 'x' }), { body: JSON.stringify({ tenant: 'B' }) });
  });
});

describe('bad requests', () => {
  test.each([
    ['a body that is not JSON', { body: '{not json' }],
    ['a body that is a list', { body: '[]' }],
    ['a body that is a string', { body: '"A"' }],
    ['a tenant that is not a string', { body: JSON.stringify({ tenant: 7 }) }],
    ['two different tenants in the query string and the body', { queryStringParameters: { tenant: 'A' }, body: JSON.stringify({ tenant: 'B' }) }],
  ])('%s is 400 after the token checks', async (_label, extra) => {
    const { handler } = setup();
    const response = await handler(event(hop2Token(), extra));
    expect(response.statusCode).toBe(400);
    expect(reasonOf(response)).toBe('bad request');
  });

  test('a bad request does not skip the token checks', async () => {
    const { handler } = setup();
    expect(reasonOf(await handler(event(hop1Token(), { body: '{not json' })))).toBe('wrong client');
  });
});
