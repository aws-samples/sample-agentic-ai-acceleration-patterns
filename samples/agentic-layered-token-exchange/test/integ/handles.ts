// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * What the driver hands to the run: the `Handles` output of each integ stack
 * (test/integ.layered.ts) and the producer's facts, merged into one file by
 * `scripts/integ.sh`. No account id, no secret and no token is in it.
 */

export interface AgentHandle {
  readonly clientId: string;
  readonly secretArn: string;
  readonly scopes: readonly string[];
  readonly runtimeArn: string;
}

export interface Handles {
  readonly runId: string;
  readonly producer: { readonly apiUrl: string; readonly userPoolId: string; readonly signInClientId: string };
  readonly roles: { readonly testRoleArn: string; readonly secondRoleArn: string; readonly operatorRoleArn: string };
  readonly demo: {
    readonly userPoolId: string;
    readonly signInClientId: string;
    readonly agentGatewayUrl: string;
    readonly toolGatewayUrl: string;
    readonly toolApiUrl: string;
    readonly loginDomainHost: string;
    readonly audience: string;
    readonly toolScopes: Readonly<Record<string, string>>;
    readonly agentIngressClientId: string;
    readonly toolIngressClientId: string;
    readonly agentIngressSecretArn: string;
    readonly toolIngressSecretArn: string;
    readonly fallbackClientId: string;
    readonly fallbackSecretArn: string;
    readonly agents: Readonly<Record<string, AgentHandle>>;
    readonly auditLogGroupNames: readonly string[];
  };
  readonly testOnly: { readonly toolGatewayUrl: string; readonly interceptorFunction: string; readonly canaryLogGroup: string };
  readonly throwing: { readonly gatewayUrl: string; readonly runtimeArn: string };
  readonly sleeping: { readonly gatewayUrl: string; readonly runtimeArn: string };
  readonly runtime: { readonly runtimeArn: string };
  /** CloudFormation stack names the run deployed, by role. */
  readonly stacks: Readonly<Record<string, string>>;
}

/** The log group the platform writes a Runtime's own log to. */
export function runtimeLogGroup(runtimeArn: string): string {
  const id = runtimeArn.slice(runtimeArn.lastIndexOf('/') + 1);
  return `/aws/bedrock-agentcore/runtimes/${id}-DEFAULT`;
}

/** The gateway id of a gateway URL: its first host label. */
export function gatewayId(url: string): string {
  return new URL(url).hostname.split('.')[0];
}
