// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { STUB_URL, stubAuditLogGroup } from '../stub';

export interface AgentIngressProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
  /** The tool gateway, from `ToolGateway`: the demo agent calls `url` and may invoke `gatewayArn`. */
  readonly toolGateway: { readonly url: string; readonly gatewayArn: string };
}

/**
 * The agent ingress (spec R-7): an API Gateway REST API built from the
 * Smithy-generated OpenAPI document (`src/smithy/agent-ingress`), a Lambda
 * authorizer (uses `src/shared/verify-token.ts`), the ingress Lambda, the
 * stage throttle (`config.ingressThrottle`), and the demo agent Lambdas
 * (spec R-8, `demo-agent.ts` in this folder, created here).
 *
 * STUB (U-1): U-2 replaces the body. The props and the public members are the
 * seam; a change to them goes through the conductor.
 */
export class AgentIngress extends Construct {
  /** Base URL of the stage, with a trailing slash. */
  public readonly url: string;
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, _props: AgentIngressProps) {
    super(scope, id);
    this.url = STUB_URL;
    this.auditLogGroupNames = [stubAuditLogGroup(this).logGroupName];
  }
}
