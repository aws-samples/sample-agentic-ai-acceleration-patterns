// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Architecture, IFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { AgentSetting } from './agent-interceptor-core';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { acknowledgeLambdaBasicExecutionRole, acknowledgeNodeRuntime } from '../shared/nag';

export interface AgentInterceptorProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
}

/**
 * The agent interceptor (spec R-14): the Lambda that is the REQUEST interceptor
 * of the agent gateway. It reads the agent-ingress secret and every agent's
 * secret, and nothing else. It holds no other permission than the platform's
 * own logging.
 *
 * The environment holds ids, ARNs, URLs and numbers only; a client secret never
 * appears in the template, the environment or a log.
 */
export class AgentInterceptor extends Construct {
  public readonly function: IFunction;
  public readonly logGroup: LogGroup;

  public constructor(scope: Construct, id: string, props: AgentInterceptorProps) {
    super(scope, id);
    const { identity, config } = props;

    this.logGroup = new LogGroup(this, 'Logs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });

    const agents: AgentSetting[] = config.agents.map((declared) => {
      const agent = identity.agents[declared.name];
      return { name: declared.name, clientId: agent.clientId, secretArn: agent.secret.secretArn, scopes: agent.scopes };
    });

    const fn = new NodejsFunction(this, 'Function', {
      entry: path.join(__dirname, 'agent-interceptor-handler.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: 256,
      // The gateway's own limit on an interceptor is not read here; 15 seconds
      // covers two token-endpoint calls with their 5 second timeouts.
      timeout: Duration.seconds(15),
      logGroup: this.logGroup,
      environment: {
        ISSUER_URL: identity.issuerUrl,
        TOKEN_ENDPOINT_URL: identity.tokenEndpointUrl,
        AUDIENCE: identity.audience,
        TENANT_CLAIM: identity.tenantClaim,
        SIGN_IN_CLIENT_IDS: Stack.of(this).toJsonString(config.signInClientIds),
        INGRESS_SECRET_ARN: identity.agentIngressClient.secret.secretArn,
        AGENTS: Stack.of(this).toJsonString(agents),
        TOKEN_CACHE: String(config.tokenCache),
        TOKEN_CACHE_CUTOFF_SECONDS: String(config.tokenCacheCutoffSeconds),
        // Set only when on, so the environment of a deployment that does not use it does not change.
        ...(config.perTenantMetrics ? { PER_TENANT_METRICS: 'true' } : {}),
      },
      bundling: { minify: true, sourceMap: false, target: 'node24' },
    });
    identity.agentIngressClient.secret.grantRead(fn);
    acknowledgeLambdaBasicExecutionRole(fn);
    acknowledgeNodeRuntime(fn);
    for (const declared of config.agents) identity.agents[declared.name].secret.grantRead(fn);
    this.function = fn;
  }
}
