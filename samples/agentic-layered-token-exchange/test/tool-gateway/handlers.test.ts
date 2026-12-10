// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import {
  agentToken, ANALYST_CLIENT, AGENT_INGRESS_CLIENT, AUDIENCE, hop1Token, hop2Token, ISSUER, NOW_MS, POOL_KEY, REPORTS_SCOPE, sign,
  TOOL_INGRESS_CLIENT,
} from './tokens';

// The handler keeps its interceptor in module memory, so each test loads a fresh copy of it. The SDK
// client is loaded in the same isolated registry, so the mock is made there too.
// Typed loosely: two copies of the Smithy types sit in node_modules, which the handler's generics cannot reconcile.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let secrets: any;
let GetSecretValueCommand: typeof import('@aws-sdk/client-secrets-manager').GetSecretValueCommand;
const ENV = {
  ISSUER_URL: ISSUER,
  TOKEN_ENDPOINT_URL: 'https://login.example.com/oauth2/token',
  AUDIENCE,
  TOOL_INGRESS_SECRET_ARN: 'arn:aws:secretsmanager:eu-central-1:111111111111:secret:tool-ingress-abc',
  AGENT_INGRESS_CLIENT_ID: AGENT_INGRESS_CLIENT,
  AGENT_CLIENT_IDS: JSON.stringify([ANALYST_CLIENT]),
  TOOL_SCOPES: JSON.stringify({ reports_read: REPORTS_SCOPE }),
  TENANT_CLAIM: 'tenant_id',
  TOKEN_CACHE: 'true',
  TOKEN_CACHE_CUTOFF_SECONDS: '60',
};

const callEvent = (hop1: string, agent: string) => ({
  mcp: {
    gatewayRequest: {
      headers: { 'Authorization': `Bearer ${hop1}`, 'x-agent-token': agent },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'reports_read' } },
    },
  },
});

function load() {
  let loaded: typeof import('../../src/tool-gateway/interceptor.handler') | undefined;
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const sdk = require('@aws-sdk/client-secrets-manager') as typeof import('@aws-sdk/client-secrets-manager');
    const { mockClient } = require('aws-sdk-client-mock') as typeof import('aws-sdk-client-mock');
    secrets = mockClient(sdk.SecretsManagerClient as never);
    GetSecretValueCommand = sdk.GetSecretValueCommand;
    loaded = require('../../src/tool-gateway/interceptor.handler');
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  secrets.on(GetSecretValueCommand).resolves({ SecretString: JSON.stringify({ client_id: TOOL_INGRESS_CLIENT, client_secret: 'secret-value' }) });
  return loaded!;
}

describe('the interceptor Lambda entry point', () => {
  let fetchSpy: jest.SpyInstance;
  let tokenRequests: number;

  beforeEach(() => {
    Object.assign(process.env, ENV);
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    tokenRequests = 0;
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((async (url: string) => {
      if (String(url).endsWith('/.well-known/jwks.json')) return new Response(JSON.stringify({ keys: [POOL_KEY.jwk] }), { status: 200 });
      tokenRequests += 1;
      return new Response(JSON.stringify({ access_token: sign(POOL_KEY, { jti: `j2-${tokenRequests}` }), expires_in: 300 }), { status: 200 });
    }) as never);
  });

  afterEach(() => {
    for (const name of Object.keys(ENV)) delete process.env[name];
    jest.restoreAllMocks();
  });

  test('tools/list passes unchanged and reads no secret', async () => {
    const { handler } = load();
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const result = await handler({ mcp: { gatewayRequest: { headers: {}, body } } });
    expect(result.mcp.transformedGatewayRequest).toEqual({ body });
    expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(0);
  });

  test('a tools/call exchanges with the secret, which is read once for the execution environment', async () => {
    const { handler } = load();
    const first = await handler(callEvent(hop1Token({ exp: NOW_MS / 1000 + 3600 }), agentToken()), { awsRequestId: 'r1' });
    const second = await handler(callEvent(hop1Token({ exp: NOW_MS / 1000 + 3600 }), agentToken()), { awsRequestId: 'r2' });
    expect(first.mcp.transformedGatewayRequest?.headers?.Authorization).toMatch(/^Bearer /);
    expect(second.mcp.transformedGatewayRequest?.headers?.Authorization).toMatch(/^Bearer /);
    expect(tokenRequests).toBe(2);
    expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(1);
    expect(secrets.commandCalls(GetSecretValueCommand)[0].args[0].input).toEqual({ SecretId: ENV.TOOL_INGRESS_SECRET_ARN });
  });

  test('a failed secret read is refused as internal error and tried again on the next call', async () => {
    const { handler } = load();
    secrets.reset();
    secrets.on(GetSecretValueCommand).rejectsOnce(new Error('throttled')).resolves({ SecretString: JSON.stringify({ client_id: TOOL_INGRESS_CLIENT, client_secret: 's' }) });
    const event = callEvent(hop1Token(), agentToken());
    const first = await handler(event);
    expect((first.mcp.transformedGatewayResponse?.body as { error: { message: string } }).error.message).toBe('internal error');
    const second = await handler(callEvent(hop1Token(), agentToken()));
    expect(second.mcp.transformedGatewayRequest).toBeDefined();
    expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(2);
  });

  test('a hop-2 token presented as the inbound token is refused, with the real verifier and keys', async () => {
    const { handler } = load();
    const result = await handler(callEvent(hop2Token(), agentToken()));
    expect((result.mcp.transformedGatewayResponse?.body as { error: { message: string } }).error.message).toBe('invalid token');
    expect(tokenRequests).toBe(0);
  });

  test('a missing setting fails the invocation instead of running unconfigured', async () => {
    delete process.env.TOOL_SCOPES;
    const { handler } = load();
    await expect(handler(callEvent(hop1Token(), agentToken()))).rejects.toThrow(/missing environment value TOOL_SCOPES/);
  });

  test('nothing is written to the log with a token in it', async () => {
    const write = process.stdout.write as unknown as jest.Mock;
    const { handler } = load();
    const hop1 = hop1Token();
    const agent = agentToken();
    await handler(callEvent(hop1, agent));
    const text = write.mock.calls.map((c) => String(c[0])).join('');
    expect(text).toContain('"decision":"exchanged"');
    expect(text).not.toContain(hop1);
    expect(text).not.toContain(agent);
    expect(text).not.toContain('secret-value');
    expect(fetchSpy).toHaveBeenCalled();
  });
});

describe('the tool Lambda entry point', () => {
  const TOOL_ENV = {
    TOOL_NAME: 'reports_read', TOOL_SCOPE: REPORTS_SCOPE, TOOL_AUDIENCE: AUDIENCE, TOOL_EXPECTED_CLIENT_ID: TOOL_INGRESS_CLIENT, TOOL_TENANT_CLAIM: 'tenant_id',
  };
  const load2 = () => {
    let loaded: typeof import('../../src/tool-gateway/tool.handler') | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loaded = require('../../src/tool-gateway/tool.handler');
    });
    return loaded!;
  };

  beforeEach(() => {
    Object.assign(process.env, TOOL_ENV);
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    for (const name of Object.keys(TOOL_ENV)) delete process.env[name];
    jest.restoreAllMocks();
  });

  test('answers a hop-2 token with the tenant\'s data from the environment settings', async () => {
    const { handler } = load2();
    const response = await handler({ headers: { authorization: `Bearer ${hop2Token()}` } });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).data.reportId).toBe('rpt-a-001');
  });

  test('refuses a hop-1 token', async () => {
    const { handler } = load2();
    const response = await handler({ headers: { authorization: `Bearer ${hop1Token()}` } });
    expect(response.statusCode).toBe(403);
  });

  test('a function with a missing setting fails every call', async () => {
    delete process.env.TOOL_EXPECTED_CLIENT_ID;
    const { handler } = load2();
    await expect(handler({ headers: { authorization: `Bearer ${hop2Token()}` } })).rejects.toThrow(/missing environment value TOOL_EXPECTED_CLIENT_ID/);
  });

  test('a tool name with no data set answers nothing', async () => {
    process.env.TOOL_NAME = 'other_tool';
    const { handler } = load2();
    expect((await handler({ headers: { authorization: `Bearer ${hop2Token()}` } })).statusCode).toBe(404);
  });
});
