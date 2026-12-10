// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { CfnResource, Stack } from 'aws-cdk-lib';
import { Alarm } from 'aws-cdk-lib/aws-cloudwatch';
import { Construct } from 'constructs';
import { AgentIngress } from './agent-ingress/agent-ingress';
import { ExchangeIdentity } from './identity/exchange-identity';
import { Observability } from './observability/observability';
import { LayeredTokenExchangeProps, resolveConfig } from './props';
import { ToolInterceptor } from './tool-gateway/interceptor';
import { ToolApi } from './tool-gateway/tool-api';
import { ToolGateway } from './tool-gateway/tool-gateway';
import { validateProps } from './validation';

/**
 * The pattern as one construct (spec §3, §6.4): drop it onto a user pool you
 * own and get an agent gateway, a tool gateway and the identity resources that
 * swap the user's token at each boundary.
 *
 * Wiring order, which is also the dependency order:
 * identity, then the tools' API, the tool interceptor and the tool gateway
 * (folder `src/tool-gateway/`), then the agent side (folder
 * `src/agent-ingress/`: agent gateway, agent interceptor, one Runtime per
 * agent), which needs the tool gateway's URL for the demo agent. Each
 * sub-construct receives plain outputs of the earlier ones, never the
 * construct itself.
 */
export class LayeredTokenExchange extends Construct {
  /** Base URL of the agent gateway. */
  public readonly agentGatewayUrl: string;
  /** MCP endpoint of the tool gateway. */
  public readonly toolGatewayUrl: string;
  /** Client id of the agent-ingress exchanging client. */
  public readonly agentIngressClientId: string;
  /** Client id of the tool-ingress exchanging client: the `client_id` of every tool token. */
  public readonly toolIngressClientId: string;
  /** Names of the log groups the components write audit lines to. */
  public readonly auditLogGroupNames: readonly string[];
  /** The alarms of the construct. They have no action: attach one with `alarm.addAlarmAction` (docs/runbook.md). */
  public readonly alarms: readonly Alarm[];

  public constructor(scope: Construct, id: string, props: LayeredTokenExchangeProps) {
    super(scope, id);
    validateProps(props);
    const config = resolveConfig(props);

    const identity = new ExchangeIdentity(this, 'Identity', { userPool: props.userPool, config });

    const toolApi = new ToolApi(this, 'ToolApi', { identity, config });
    const interceptor = new ToolInterceptor(this, 'Interceptor', { identity, config });
    const gateway = new ToolGateway(this, 'ToolGateway', { identity, config, toolApi, interceptor });
    const ingress = new AgentIngress(this, 'AgentIngress', { identity, config, toolGateway: gateway });

    // Audit and operations (U-4): alarms, Contributor Insights, saved queries, opt-in per-tenant metrics.
    const stack = Stack.of(this);
    const clients = [identity.agentIngressClient, identity.toolIngressClient, identity.targetFallbackClient, ...Object.values(identity.agents)];
    const secrets = clients.map((c) => c.secret);
    const observability = new Observability(this, 'Observability', {
      config,
      interceptors: [
        { name: 'agent', function: ingress.interceptorFunction, logGroup: ingress.interceptorLogGroup },
        { name: 'tool', function: interceptor.function, logGroup: interceptor.logGroup },
      ],
      auditLogGroups: [ingress.interceptorLogGroup, interceptor.logGroup],
      gateways: [{ name: 'agent', arn: ingress.gatewayArn, protocol: 'HTTP' }, { name: 'tool', arn: gateway.gatewayArn, protocol: 'MCP' }],
      secretLogicalIds: secrets.map((s) => stack.resolve((s.node.defaultChild as CfnResource).logicalId) as string),
      secretReaderRoleArns: [ingress.interceptorFunction.role!.roleArn, interceptor.function.role!.roleArn],
    });
    this.alarms = observability.alarms;

    this.agentGatewayUrl = ingress.url;
    this.toolGatewayUrl = gateway.url;
    this.agentIngressClientId = identity.agentIngressClient.clientId;
    this.toolIngressClientId = identity.toolIngressClient.clientId;
    this.auditLogGroupNames = [
      ...ingress.auditLogGroupNames,
      ...interceptor.auditLogGroupNames,
      ...gateway.auditLogGroupNames,
      ...toolApi.auditLogGroupNames,
    ];
  }
}
