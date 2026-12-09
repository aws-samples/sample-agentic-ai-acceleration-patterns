// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { ExchangeClient, TokenEndpointError } from '../../src/shared/exchange-client';

const ENDPOINT = 'https://example-prefix.auth.eu-central-1.example.com/oauth2/token';
const client = { clientId: 'clientid1', clientSecret: 'secretvalue1' };

function make(response: () => Response | Promise<Response>) {
  const fetchDouble = jest.fn(async (_url: string, _init: RequestInit) => response());
  return { fetchDouble, api: new ExchangeClient({ tokenEndpoint: ENDPOINT, fetch: fetchDouble as unknown as typeof fetch }) };
}

const ok = (body: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ access_token: 'issued-token-value', expires_in: 300, token_type: 'Bearer', ...body }), { status: 200 });

const sentBody = (f: jest.Mock) => new URLSearchParams(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body));
const sentHeaders = (f: jest.Mock) => (f.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;

async function failure(promise: Promise<unknown>): Promise<TokenEndpointError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(TokenEndpointError);
    return e as TokenEndpointError;
  }
  throw new Error('expected a failure');
}

describe('exchange', () => {
  const request = { client, subjectToken: 'subject-token', actorToken: 'actor-token', audience: 'tools', scopes: ['tools/reports.read'] };

  test('posts an RFC 8693 delegation exchange with Basic auth', async () => {
    const { api, fetchDouble } = make(() => ok({ scope: 'tools/reports.read' }));
    const issued = await api.exchange(request);
    expect(issued).toEqual({ accessToken: 'issued-token-value', expiresIn: 300, scope: 'tools/reports.read' });

    expect((fetchDouble.mock.calls[0] as unknown as [string])[0]).toBe(ENDPOINT);
    const headers = sentHeaders(fetchDouble);
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('clientid1:secretvalue1').toString('base64')}`);
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');

    const body = sentBody(fetchDouble);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'subject-token',
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      actor_token: 'actor-token',
      actor_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      audience: 'tools',
      scope: 'tools/reports.read',
    });
  });

  test('the client secret is in the header only, never the body', async () => {
    const { api, fetchDouble } = make(() => ok());
    await api.exchange(request);
    const raw = String((fetchDouble.mock.calls[0] as unknown as [string, RequestInit])[1].body);
    expect(raw).not.toContain('secretvalue1');
    expect(raw).not.toContain('client_secret');
  });

  test('joins several scopes with a space', async () => {
    const { api, fetchDouble } = make(() => ok());
    await api.exchange({ ...request, scopes: ['tools/a.read', 'tools/b.read'] });
    expect(sentBody(fetchDouble).get('scope')).toBe('tools/a.read tools/b.read');
  });

  test('refuses to send an exchange with no scope', async () => {
    const { api, fetchDouble } = make(() => ok());
    await expect(api.exchange({ ...request, scopes: [] })).rejects.toThrow(TypeError);
    expect(fetchDouble).not.toHaveBeenCalled();
  });
});

describe('client credentials', () => {
  test('posts the grant with the scope and Basic auth', async () => {
    const { api, fetchDouble } = make(() => ok());
    const issued = await api.clientCredentials({ client, scope: 'agent/invoke' });
    expect(issued.accessToken).toBe('issued-token-value');
    expect(Object.fromEntries(sentBody(fetchDouble))).toEqual({ grant_type: 'client_credentials', scope: 'agent/invoke' });
    expect(sentHeaders(fetchDouble).Authorization).toMatch(/^Basic /);
  });
});

describe('failure mapping', () => {
  const call = (api: ExchangeClient) => api.clientCredentials({ client, scope: 'agent/invoke' });

  test('HTTP 429 is throttled', async () => {
    const { api } = make(() => new Response('{}', { status: 429 }));
    expect(await failure(call(api))).toMatchObject({ kind: 'throttled', status: 429 });
  });

  test.each(['too_many_requests', 'TooManyRequestsException', 'slow_down'])('OAuth error %s is throttled', async (code) => {
    const { api } = make(() => new Response(JSON.stringify({ error: code }), { status: 400 }));
    expect((await failure(call(api))).kind).toBe('throttled');
  });

  test.each(['invalid_scope', 'invalid_grant', 'invalid_client', 'invalid_request'])('OAuth error %s is refused', async (code) => {
    const { api } = make(() => new Response(JSON.stringify({ error: code, error_description: 'Requested scopes are not permitted' }), { status: 400 }));
    const e = await failure(call(api));
    expect(e).toMatchObject({ kind: 'refused', status: 400, oauthError: code, description: 'Requested scopes are not permitted' });
  });

  test('401 and 403 are refused', async () => {
    for (const status of [401, 403]) {
      const { api } = make(() => new Response('{}', { status }));
      expect((await failure(call(api))).kind).toBe('refused');
    }
  });

  test('5xx is upstream', async () => {
    const { api } = make(() => new Response('oops', { status: 503 }));
    expect((await failure(call(api))).kind).toBe('upstream');
  });

  test('a network error is upstream with status 0', async () => {
    const { api } = make(() => Promise.reject(new Error('connect failed')));
    expect(await failure(call(api))).toMatchObject({ kind: 'upstream', status: 0 });
  });

  test('a 200 without a token is upstream', async () => {
    const { api } = make(() => new Response(JSON.stringify({ token_type: 'Bearer' }), { status: 200 }));
    expect((await failure(call(api))).kind).toBe('upstream');
  });

  test('a 200 with a token and no expires_in is upstream', async () => {
    const { api } = make(() => new Response(JSON.stringify({ access_token: 'issued-token-value', token_type: 'Bearer' }), { status: 200 }));
    expect((await failure(call(api))).kind).toBe('upstream');
  });

  test('an OAuth error code longer than 64 characters is truncated', async () => {
    const { api } = make(() => new Response(JSON.stringify({ error: 'x'.repeat(100) }), { status: 400 }));
    expect((await failure(call(api))).oauthError).toBe('x'.repeat(64));
  });

  test('a 200 that is not JSON is upstream', async () => {
    const { api } = make(() => new Response('<html>', { status: 200 }));
    expect((await failure(call(api))).kind).toBe('upstream');
  });

  test('an error carries neither a token nor the secret', async () => {
    const { api } = make(() => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
    const e = await failure(api.exchange({ client, subjectToken: 'subject-token-xyz', actorToken: 'actor-token-xyz', audience: 'tools', scopes: ['tools/a.read'] }));
    const text = `${e.message} ${JSON.stringify(e)} ${e.stack}`;
    for (const secret of ['subject-token-xyz', 'actor-token-xyz', 'secretvalue1']) expect(text).not.toContain(secret);
  });
});
