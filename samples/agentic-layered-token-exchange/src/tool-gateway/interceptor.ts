// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { IFunction } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { entryPoint, LAMBDA_DEFAULTS } from './demo-tool-function';
import { toolNaming } from './tool-naming';
import { acknowledgeLambdaBasicExecutionRole, acknowledgeNodeRuntime } from '../shared/nag';

export interface ToolInterceptorProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
}

/**
 * The tool-ingress interceptor (spec R-10): a Lambda that the tool gateway runs
 * on every request. It verifies the hop-1 token and the agent token, maps the
 * tool to its scope, matches the agent, exchanges hop 1 for one scope and
 * strips `x-agent-token`. Its code is `interceptor-core.ts`; this construct
 * wires the settings, the secret read and the audit log group.
 *
 * It holds `secretsmanager:GetSecretValue` on the tool-ingress secret and on
 * nothing else. Who may invoke it is the gateway's business
 * (`ToolGateway` adds the resource permission, in one function).
 */
export class ToolInterceptor extends Construct {
  /** ARN of the interceptor function, for the gateway's interceptor configuration and its invoke permission. */
  public readonly functionArn: string;
  /** The function, for the alarms and the secret-read rule. */
  public readonly function: IFunction;
  public readonly logGroup: LogGroup;
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, props: ToolInterceptorProps) {
    super(scope, id);
    const { identity, config } = props;

    // Every name the gateway may list for a tool, to the tool's full scope.
    const toolScopes: Record<string, string> = {};
    for (const tool of config.tools) {
      for (const listed of toolNaming(tool.name).listedNames) toolScopes[listed] = identity.toolScopes[tool.name];
    }

    const logGroup = new LogGroup(this, 'AuditLogs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    const fn = new NodejsFunction(this, 'Function', {
      ...LAMBDA_DEFAULTS,
      entry: entryPoint('interceptor.handler'),
      memorySize: 256,
      // The token endpoint call times out at 5 seconds, the secret read is one call.
      timeout: Duration.seconds(15),
      logGroup,
      environment: {
        ISSUER_URL: identity.issuerUrl,
        TOKEN_ENDPOINT_URL: identity.tokenEndpointUrl,
        AUDIENCE: identity.audience,
        TOOL_INGRESS_SECRET_ARN: identity.toolIngressClient.secret.secretArn,
        AGENT_INGRESS_CLIENT_ID: identity.agentIngressClient.clientId,
        AGENT_CLIENT_IDS: Stack.of(this).toJsonString(Object.values(identity.agents).map((a) => a.clientId)),
        TOOL_SCOPES: Stack.of(this).toJsonString(toolScopes),
        TENANT_CLAIM: identity.tenantClaim,
        TOKEN_CACHE: String(config.tokenCache),
        TOKEN_CACHE_CUTOFF_SECONDS: String(config.tokenCacheCutoffSeconds),
        // Set only when on, so the environment of a deployment that does not use it does not change.
        ...(config.perTenantMetrics ? { PER_TENANT_METRICS: 'true' } : {}),
      },
    });
    identity.toolIngressClient.secret.grantRead(fn);
    acknowledgeLambdaBasicExecutionRole(fn);
    acknowledgeNodeRuntime(fn);

    this.functionArn = fn.functionArn;
    this.function = fn;
    this.logGroup = logGroup;
    this.auditLogGroupNames = [logGroup.logGroupName];
  }
}
