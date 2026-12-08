// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { stubArn, stubAuditLogGroup } from '../stub';

export interface ToolInterceptorProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
}

/**
 * The tool-ingress interceptor (spec R-10): a Lambda that the gateway runs on
 * every request. It verifies the agent token, maps the tool to its scope,
 * matches the agent, exchanges hop 1 for one scope and strips
 * `x-agent-token`. It reads the tool-ingress secret
 * (`identity.toolIngressClient.secret`) and the agent clients' ids.
 *
 * STUB (U-1): U-3 replaces the body. The props and the public members are the
 * seam; a change to them goes through the conductor.
 */
export class ToolInterceptor extends Construct {
  /** ARN of the interceptor function, for the gateway's interceptor configuration and its invoke permission. */
  public readonly functionArn: string;
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, _props: ToolInterceptorProps) {
    super(scope, id);
    this.functionArn = stubArn(this, 'lambda', 'interceptor');
    this.auditLogGroupNames = [stubAuditLogGroup(this).logGroupName];
  }
}
