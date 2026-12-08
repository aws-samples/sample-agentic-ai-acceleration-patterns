// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { STUB_URL, stubArn, stubAuditLogGroup } from '../stub';

export interface ToolGatewayProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
  /** The tools' HTTP API, from `ToolApi`: the gateway targets are its routes. */
  readonly toolApi: { readonly url: string; readonly executeApiArn: string };
  /** The interceptor, from `ToolInterceptor`. */
  readonly interceptor: { readonly functionArn: string };
}

/**
 * The tool gateway (spec R-9): an AgentCore Gateway with a custom JWT
 * authorizer (issuer, allowed client = the agent-ingress client, allowed
 * audience), the REQUEST interceptor with `passRequestHeaders` on, and one
 * target per tool with the target fallback client as its outbound credential.
 *
 * STUB (U-1): U-3 replaces the body. The props and the public members are the
 * seam; a change to them goes through the conductor.
 */
export class ToolGateway extends Construct {
  /** MCP endpoint the agent calls. */
  public readonly url: string;
  /** ARN of the gateway, for the agent's invoke permission. */
  public readonly gatewayArn: string;
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, _props: ToolGatewayProps) {
    super(scope, id);
    this.url = STUB_URL;
    this.gatewayArn = stubArn(this, 'bedrock-agentcore', 'gateway');
    this.auditLogGroupNames = [stubAuditLogGroup(this).logGroupName];
  }
}
