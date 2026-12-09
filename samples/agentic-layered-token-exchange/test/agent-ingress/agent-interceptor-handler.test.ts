// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { mockClient } from 'aws-sdk-client-mock';
import { handler } from '../../src/agent-ingress/agent-interceptor-handler';

const sm = mockClient(SecretsManagerClient);

const env = {
  ISSUER_URL: 'https://cognito-idp.us-west-2.amazonaws.com/pool',
  TOKEN_ENDPOINT_URL: 'https://example.auth.us-west-2.amazoncognito.com/oauth2/token',
  AUDIENCE: 'tools',
  TENANT_CLAIM: 'tenant_id',
  SIGN_IN_CLIENT_IDS: '["signin1"]',
  INGRESS_SECRET_ARN: 'arn:ingress',
  AGENTS: '[{"name":"analyst","clientId":"c1","secretArn":"arn:analyst","scopes":["tools/reports.read"]}]',
  TOKEN_CACHE: 'true',
  TOKEN_CACHE_CUTOFF_SECONDS: '60',
};

describe('the Lambda entry point', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    sm.reset();
  });

  test('fails when its settings are missing, so the gateway never forwards', async () => {
    delete process.env.ISSUER_URL;
    await expect(handler({})).rejects.toThrow(/ISSUER_URL/);
  });

  test('with settings, an event with no token is refused and no secret is read', async () => {
    Object.assign(process.env, env);
    sm.on(GetSecretValueCommand).resolves({ SecretString: '{"client_id":"a","client_secret":"b"}' });
    const out = await handler({ http: { gatewayRequest: { path: '/analyst/invocations', headers: {}, body: '' } } }, { awsRequestId: 'r1' });
    const response = (out.http as { transformedGatewayResponse: { statusCode: number; body: string } }).transformedGatewayResponse;
    expect(response.statusCode).toBe(403);
    expect(Buffer.from(response.body, 'base64').toString('utf8')).toBe('{"error":"invalid token"}');
    expect(sm.calls()).toHaveLength(0);
  });
});
