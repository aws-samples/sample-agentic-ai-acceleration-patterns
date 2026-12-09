// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createToolInterceptor, ToolInterceptor, ToolInterceptorEvent, ToolInterceptorResult } from './interceptor-core';
import { ClientCredentials, ExchangeClient } from '../shared/exchange-client';
import { ClientSecretDocument } from '../shared/types';
import { TokenVerifier } from '../shared/verify-token';

/**
 * Lambda entry point of the tool interceptor (spec R-10). It reads its settings
 * from the environment the `ToolInterceptor` construct writes, and the
 * tool-ingress client's secret from Secrets Manager once per execution
 * environment: a rotated secret is picked up when the environment restarts.
 * The cache lives in module memory, so it is per execution environment.
 */

interface Settings {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly audience: string;
  readonly secretArn: string;
  readonly agentIngressClientId: string;
  readonly agentClientIds: readonly string[];
  readonly toolScopes: Readonly<Record<string, string>>;
  readonly tenantClaim: string;
  readonly cacheEnabled: boolean;
  readonly cacheCutoffSeconds: number;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`missing environment value ${name}`);
  return value;
}

function readSettings(): Settings {
  return {
    issuer: required('ISSUER_URL'),
    tokenEndpoint: required('TOKEN_ENDPOINT_URL'),
    audience: required('AUDIENCE'),
    secretArn: required('TOOL_INGRESS_SECRET_ARN'),
    agentIngressClientId: required('AGENT_INGRESS_CLIENT_ID'),
    agentClientIds: JSON.parse(required('AGENT_CLIENT_IDS')) as string[],
    toolScopes: JSON.parse(required('TOOL_SCOPES')) as Record<string, string>,
    tenantClaim: required('TENANT_CLAIM'),
    cacheEnabled: required('TOKEN_CACHE') === 'true',
    cacheCutoffSeconds: Number(required('TOKEN_CACHE_CUTOFF_SECONDS')),
  };
}

let interceptor: ToolInterceptor | undefined;

function build(): ToolInterceptor {
  const settings = readSettings();
  const secrets = new SecretsManagerClient({});
  let credentials: Promise<ClientCredentials> | undefined;
  const readCredentials = (): Promise<ClientCredentials> => {
    credentials ??= secrets.send(new GetSecretValueCommand({ SecretId: settings.secretArn })).then((out) => {
      const document = JSON.parse(out.SecretString ?? '') as ClientSecretDocument;
      return { clientId: document.client_id, clientSecret: document.client_secret };
    }).catch((e: unknown) => {
      credentials = undefined; // a failed read is not kept
      throw e;
    });
    return credentials;
  };
  return createToolInterceptor({
    config: settings,
    verifier: new TokenVerifier({ issuer: settings.issuer }),
    exchange: new ExchangeClient({ tokenEndpoint: settings.tokenEndpoint }),
    credentials: readCredentials,
  });
}

export async function handler(event: ToolInterceptorEvent, context?: { awsRequestId?: string }): Promise<ToolInterceptorResult> {
  interceptor ??= build();
  return interceptor.handle(event, context?.awsRequestId);
}
