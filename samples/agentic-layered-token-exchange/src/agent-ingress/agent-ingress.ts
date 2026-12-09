// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { STUB_URL, stubArn, stubAuditLogGroup } from '../stub';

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
 * `agent-runtime/`), each a Runtime behind the gateway.
 *
 * STUB (U-1): U-2 replaces the body. The props and the public members are the
 * seam; a change to them goes through the conductor.
 */
export class AgentIngress extends Construct {
  /** Base URL of the agent gateway, with a trailing slash. */
  public readonly url: string;
  public readonly auditLogGroupNames: readonly string[];
  /** ARN of each agent's Runtime, by agent name. */
  public readonly runtimeArns: Readonly<Record<string, string>>;

  public constructor(scope: Construct, id: string, props: AgentIngressProps) {
    super(scope, id);
    this.url = STUB_URL;
    this.auditLogGroupNames = [stubAuditLogGroup(this).logGroupName];
    this.runtimeArns = Object.fromEntries(props.config.agents.map((a) => [a.name, stubArn(this, 'bedrock-agentcore', `runtime-${a.name}`)]));
  }
}
