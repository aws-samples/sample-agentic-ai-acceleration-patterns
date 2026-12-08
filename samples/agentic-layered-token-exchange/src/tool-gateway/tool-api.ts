// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { STUB_URL, stubArn, stubAuditLogGroup } from '../stub';

export interface ToolApiProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
}

/**
 * The tools' door (spec R-11): an API Gateway HTTP API with a JWT authorizer
 * (issuer, audience), one route per tool to the tool's `target` function, and
 * the tool-side checks of P-6 in the target code.
 *
 * STUB (U-1): U-3 replaces the body. The props and the public members are the
 * seam; a change to them goes through the conductor.
 */
export class ToolApi extends Construct {
  /** Base URL of the HTTP API, with a trailing slash. */
  public readonly url: string;
  /** ARN pattern of the API's routes, for the gateway role. */
  public readonly executeApiArn: string;
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, _props: ToolApiProps) {
    super(scope, id);
    this.url = STUB_URL;
    this.executeApiArn = stubArn(this, 'execute-api', 'tool-api');
    this.auditLogGroupNames = [stubAuditLogGroup(this).logGroupName];
  }
}
