// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { AgentSetting, createInterceptor, InterceptorEvent, InterceptorOutput } from './agent-interceptor-core';
import { writeAuditLine } from '../shared/audit';
import { ExchangeClient } from '../shared/exchange-client';
import { ClientSecretDocument } from '../shared/types';
import { TokenVerifier } from '../shared/verify-token';

/**
 * Lambda entry point of the agent interceptor (spec R-14). Settings come from
 * environment variables that hold no secret: ids, ARNs, URLs and numbers. The
 * client secrets are read from Secrets Manager by ARN, once per execution
 * environment, and kept in memory only.
 */

interface Settings {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly audience: string;
  readonly tenantClaim: string;
  readonly signInClientIds: string[];
  readonly ingressSecretArn: string;
  readonly agents: AgentSetting[];
  readonly tokenCache: boolean;
  readonly cutoffSeconds: number;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`environment variable ${name} is not set`);
  return value;
}

function readSettings(): Settings {
  return {
    issuer: required('ISSUER_URL'),
    tokenEndpoint: required('TOKEN_ENDPOINT_URL'),
    audience: required('AUDIENCE'),
    tenantClaim: required('TENANT_CLAIM'),
    signInClientIds: JSON.parse(required('SIGN_IN_CLIENT_IDS')) as string[],
    ingressSecretArn: required('INGRESS_SECRET_ARN'),
    agents: JSON.parse(required('AGENTS')) as AgentSetting[],
    tokenCache: required('TOKEN_CACHE') === 'true',
    cutoffSeconds: Number(required('TOKEN_CACHE_CUTOFF_SECONDS')),
  };
}

let intercept: ReturnType<typeof createInterceptor> | undefined;

function build(): ReturnType<typeof createInterceptor> {
  const settings = readSettings();
  const secretsClient = new SecretsManagerClient({});
  const credentials = new Map<string, Promise<{ clientId: string; clientSecret: string }>>();
  const secrets = (arn: string) => {
    let pending = credentials.get(arn);
    if (pending === undefined) {
      pending = secretsClient.send(new GetSecretValueCommand({ SecretId: arn })).then((out) => {
        const doc = JSON.parse(out.SecretString ?? '{}') as Partial<ClientSecretDocument>;
        if (typeof doc.client_id !== 'string' || typeof doc.client_secret !== 'string') throw new Error('secret has no client credentials');
        return { clientId: doc.client_id, clientSecret: doc.client_secret };
      });
      // A failed read is not kept: the next call tries again.
      pending.catch(() => credentials.delete(arn));
      credentials.set(arn, pending);
    }
    return pending;
  };
  return createInterceptor({
    config: settings,
    verifier: new TokenVerifier({ issuer: settings.issuer }),
    exchange: new ExchangeClient({ tokenEndpoint: settings.tokenEndpoint }),
    secrets,
    now: Date.now,
    audit: (line) => {
      writeAuditLine(line);
    },
  });
}

export async function handler(event: InterceptorEvent, context?: { awsRequestId?: string }): Promise<InterceptorOutput> {
  intercept ??= build();
  return intercept(event, context?.awsRequestId);
}
