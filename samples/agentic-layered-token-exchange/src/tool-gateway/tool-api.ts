// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { RemovalPolicy } from 'aws-cdk-lib';
import { CfnStage, HttpApi, HttpMethod } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { toolNaming } from './tool-naming';
import { LogDrain } from '../shared/log-drain';

export interface ToolApiProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
}

/**
 * The tools' door (spec R-11): an API Gateway HTTP API with a JWT authorizer
 * (issuer, audience), one `POST /<operation>` route per tool to the tool's
 * `target` function, and the tool-side checks of P-6 in the target code
 * (`tool-core.ts`).
 *
 * Every route has the authorizer, and the API has no other route. When a
 * target is a `lambda.Function` (the demo tools are), this construct writes the
 * settings the checks need onto it: the tool's name and full scope, the
 * audience, the tenant claim and the tool-ingress client id. A target that is
 * an imported function cannot be changed from here and must carry its own.
 *
 * The API writes one access log line per request (no header, no token) to its
 * own log group. The group has retention and outlives the stage on delete: a
 * log drain sits between the two.
 */
export class ToolApi extends Construct {
  /** Base URL of the HTTP API, with a trailing slash. */
  public readonly url: string;
  /** ARN pattern of the API's routes, for the gateway role. */
  public readonly executeApiArn: string;
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, props: ToolApiProps) {
    super(scope, id);
    const { identity, config } = props;

    const api = new HttpApi(this, 'Api', { description: 'Tools of the agentic layered token exchange sample' });
    const authorizer = new HttpJwtAuthorizer('Jwt', identity.issuerUrl, { jwtAudience: [identity.audience] });

    for (const tool of config.tools) {
      const { operation } = toolNaming(tool.name);
      if (tool.target instanceof LambdaFunction) {
        tool.target.addEnvironment('TOOL_NAME', tool.name);
        tool.target.addEnvironment('TOOL_SCOPE', identity.toolScopes[tool.name]);
        tool.target.addEnvironment('TOOL_AUDIENCE', identity.audience);
        tool.target.addEnvironment('TOOL_TENANT_CLAIM', identity.tenantClaim);
        tool.target.addEnvironment('TOOL_EXPECTED_CLIENT_ID', identity.toolIngressClient.clientId);
      }
      api.addRoutes({
        path: `/${operation}`,
        methods: [HttpMethod.POST],
        integration: new HttpLambdaIntegration(`Tool-${tool.name}`, tool.target),
        authorizer,
      });
    }

    const logGroup = new LogGroup(this, 'AuditLogs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    const stage = api.defaultStage?.node.defaultChild as CfnStage;
    // The stage writes access logs a few seconds late. On delete the order is
    // writer (stage), drain (waits), log group, so a late line cannot recreate
    // the group with no retention (tenant-identity ADR-0024).
    const drain = new LogDrain(this, 'LogDrain');
    drain.protect(logGroup);
    drain.writer(stage);
    stage.accessLogSettings = {
      destinationArn: logGroup.logGroupArn,
      // Identifiers only: the authorizer's claims are not logged.
      format: JSON.stringify({ requestId: '$context.requestId', routeKey: '$context.routeKey', status: '$context.status', authorizerError: '$context.authorizer.error', responseLatency: '$context.responseLatency' }),
    };

    this.url = `${api.apiEndpoint}/`;
    this.executeApiArn = api.arnForExecuteApi('*', '/*');
    this.auditLogGroupNames = [logGroup.logGroupName];
  }
}
