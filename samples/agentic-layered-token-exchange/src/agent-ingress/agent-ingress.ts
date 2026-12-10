// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Names } from 'aws-cdk-lib';
import { IFunction } from 'aws-cdk-lib/aws-lambda';
import { LogGroup } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { AgentGateway } from './agent-gateway';
import { AgentInterceptor } from './agent-interceptor';
import { DemoAgents } from './demo-agent';
import { attachRuntimeResourcePolicies, defaultEndpointArn } from './runtime-resource-policy';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';

export interface AgentIngressProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
  /** The tool gateway, from `ToolGateway`: the demo agent calls `url` and may invoke `gatewayArn`. */
  readonly toolGateway: { readonly url: string; readonly gatewayArn: string };
}

/**
 * The agent side (spec R-7, R-8, R-14): an agent gateway (`agent-gateway.ts`),
 * the agent interceptor that is its request interceptor (`agent-interceptor.ts`,
 * uses `src/shared/verify-token.ts` and `src/shared/session.ts`), and one demo
 * agent per declared agent (`demo-agent.ts`, container source in
 * `agent-runtime/`), each a Runtime behind the gateway, with the resource
 * policy of R-15 on the Runtime and on its endpoint.
 */
export class AgentIngress extends Construct {
  /** Base URL of the agent gateway. */
  public readonly url: string;
  public readonly auditLogGroupNames: readonly string[];
  /** ARN of each agent's Runtime, by agent name. */
  public readonly runtimeArns: Readonly<Record<string, string>>;
  public readonly gatewayArn: string;
  /** The agent interceptor and its audit log group, for the alarms. */
  public readonly interceptorFunction: IFunction;
  public readonly interceptorLogGroup: LogGroup;

  public constructor(scope: Construct, id: string, props: AgentIngressProps) {
    super(scope, id);
    const { identity, config } = props;

    const interceptor = new AgentInterceptor(this, 'Interceptor', { identity, config });
    const agents = new DemoAgents(this, 'Agents', { config, toolGatewayUrl: props.toolGateway.url });
    const runtimeArns = Object.fromEntries(config.agents.map((a) => [a.name, agents.runtimes[a.name].attrAgentRuntimeArn]));

    const gateway = new AgentGateway(this, 'Gateway', {
      name: Names.uniqueResourceName(this, { maxLength: 40, separator: '-', allowedSpecialCharacters: '-' }),
      discoveryUrl: `${identity.issuerUrl}/.well-known/openid-configuration`,
      allowedClients: config.signInClientIds,
      interceptor: interceptor.function,
      targets: config.agents.map((a) => ({ name: a.name, runtimeArn: runtimeArns[a.name] })),
      sessionOperatorRole: config.sessionOperatorRole,
    });

    // One policy pair per Runtime. A policy waits for its Runtime to exist.
    for (const agent of config.agents) {
      const policies = attachRuntimeResourcePolicies(this, `Policy-${agent.name}-`, {
        runtimeArn: runtimeArns[agent.name],
        endpointArn: defaultEndpointArn(runtimeArns[agent.name]),
        gatewayRoleArn: gateway.role.roleArn,
        operatorRoleArn: config.sessionOperatorRole?.roleArn,
      });
      for (const policy of policies) policy.node.addDependency(agents.runtimes[agent.name]);
    }

    this.url = gateway.url;
    this.auditLogGroupNames = [interceptor.logGroup.logGroupName];
    this.runtimeArns = runtimeArns;
    this.gatewayArn = gateway.gatewayArn;
    this.interceptorFunction = interceptor.function;
    this.interceptorLogGroup = interceptor.logGroup;
  }
}
