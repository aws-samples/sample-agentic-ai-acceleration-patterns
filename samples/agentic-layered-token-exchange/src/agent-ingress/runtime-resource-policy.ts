// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Stack } from 'aws-cdk-lib';
import { CfnResourcePolicy } from 'aws-cdk-lib/aws-bedrockagentcore';
import { Construct } from 'constructs';

/**
 * The Runtime resource policy of spec R-15: who may invoke a Runtime and its
 * endpoint. Three statements:
 *
 * - A, Allow: the gateway role, the two invoke actions only.
 * - B, Deny with `NotAction`: every principal except the gateway role (and the
 *   session operator role when one is set) is denied every `bedrock-agentcore`
 *   action that is not on the control-plane list. No `NotPrincipal`. So every
 *   data-plane action is denied, including ones the platform adds later, and a
 *   deploy and a teardown stay possible because the control plane stays
 *   governed by identity policies.
 * - C, Deny, only when a session operator role is set: that role is denied
 *   every action except `StopRuntimeSession` and the control-plane list, so it
 *   can stop a session and cannot invoke the Runtime.
 *
 * The policy closes the data plane only. A principal whose identity policy lets
 * it write or delete the resource policy, or update the Runtime or its
 * endpoint, can reopen the path (threat T-34, accepted).
 */

const PREFIX = 'bedrock-agentcore';

/** The two actions the gateway role holds on a Runtime (statement A, and the gateway role's identity policy). */
export const GATEWAY_INVOKE_ACTIONS: readonly string[] = [
  `${PREFIX}:InvokeAgentRuntime`,
  `${PREFIX}:InvokeAgentRuntimeForUser`,
];

/**
 * The eight data-plane actions that statement B must deny (spec R-15). B denies
 * them by not listing them in its `NotAction`; the unit tests assert that none
 * of them is on {@link CONTROL_PLANE_ACTIONS}.
 */
export const DATA_PLANE_ACTIONS: readonly string[] = [
  ...GATEWAY_INVOKE_ACTIONS,
  `${PREFIX}:InvokeAgentRuntimeCommand`,
  `${PREFIX}:InvokeAgentRuntimeWithWebSocketStream`,
  `${PREFIX}:InvokeAgentRuntimeCommandShell`,
  `${PREFIX}:StopRuntimeSession`,
  `${PREFIX}:GetAgentCard`,
  `${PREFIX}:GetRuntimeProtectedResourceMetadata`,
];

/** The action the session operator role keeps (statement C). */
export const STOP_SESSION_ACTION = `${PREFIX}:StopRuntimeSession`;

/**
 * PLACEHOLDER. The control-plane actions that B and C leave to identity
 * policies. Inclusion rule (spec R-15): read, list, update and delete of the
 * Runtime and of its endpoint, and read, write and delete of the resource
 * policy, and nothing else; no action that a deploy, an update or a teardown
 * needs is left off.
 *
 * These names are written from the shape of the service's API names and have
 * not been checked. U-2 sub-step 2 reads the exact names from the Service
 * Authorization Reference, records them with the date, and replaces this
 * list. Until then a deploy under statement B may be refused an action that
 * is not on it.
 */
export const CONTROL_PLANE_ACTIONS: readonly string[] = [
  `${PREFIX}:GetAgentRuntime`,
  `${PREFIX}:ListAgentRuntimes`,
  `${PREFIX}:ListAgentRuntimeVersions`,
  `${PREFIX}:UpdateAgentRuntime`,
  `${PREFIX}:DeleteAgentRuntime`,
  `${PREFIX}:GetAgentRuntimeEndpoint`,
  `${PREFIX}:ListAgentRuntimeEndpoints`,
  `${PREFIX}:UpdateAgentRuntimeEndpoint`,
  `${PREFIX}:DeleteAgentRuntimeEndpoint`,
  `${PREFIX}:GetResourcePolicy`,
  `${PREFIX}:PutResourcePolicy`,
  `${PREFIX}:DeleteResourcePolicy`,
  // Candidates beyond the inclusion rule above, which has no create and no
  // tagging action although a deploy may need them on these resources
  // (a design question for sub-step 2, which settles it by the smoke deploy).
  `${PREFIX}:CreateAgentRuntimeEndpoint`,
  `${PREFIX}:TagResource`,
  `${PREFIX}:UntagResource`,
  `${PREFIX}:ListTagsForResource`,
];

/** What the builder needs to name. The ARNs may be CDK tokens. */
export interface RuntimeResourcePolicyInput {
  /** The Runtime's ARN. */
  readonly runtimeArn: string;
  /** The Runtime endpoint's ARN. */
  readonly endpointArn: string;
  /** The gateway role's ARN: the one principal that may invoke. */
  readonly gatewayRoleArn: string;
  /** The session operator role's ARN. When set, B exempts it and C is written. */
  readonly operatorRoleArn?: string;
}

/** One statement of the policy document. */
export interface PolicyStatementJson {
  readonly Sid: string;
  readonly Effect: 'Allow' | 'Deny';
  readonly Principal: '*' | { readonly AWS: string };
  readonly Action?: readonly string[];
  readonly NotAction?: readonly string[];
  readonly Resource: readonly string[];
  readonly Condition?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
}

/** The policy document. */
export interface RuntimeResourcePolicyJson {
  readonly Version: '2012-10-17';
  readonly Statement: readonly PolicyStatementJson[];
}

/** The ARN of a Runtime's `DEFAULT` endpoint, the one the agent gateway calls. */
export function defaultEndpointArn(runtimeArn: string): string {
  // The endpoint ARN form is untested until the U-2 sub-step 2 smoke deploy.
  return `${runtimeArn}/runtime-endpoint/DEFAULT`;
}

/** Builds the statements A, B and, only when `operatorRoleArn` is set, C (spec R-15). */
export function buildRuntimeResourcePolicy(input: RuntimeResourcePolicyInput): RuntimeResourcePolicyJson {
  const resources = [input.runtimeArn, input.endpointArn];
  const allowed = input.operatorRoleArn === undefined
    ? [input.gatewayRoleArn]
    : [input.gatewayRoleArn, input.operatorRoleArn];

  const statements: PolicyStatementJson[] = [
    {
      Sid: 'AllowGatewayInvoke',
      Effect: 'Allow',
      Principal: { AWS: input.gatewayRoleArn },
      Action: GATEWAY_INVOKE_ACTIONS,
      Resource: resources,
    },
    {
      Sid: 'DenyDataPlaneExceptGateway',
      Effect: 'Deny',
      Principal: '*',
      NotAction: CONTROL_PLANE_ACTIONS,
      Resource: resources,
      Condition: { StringNotEquals: { 'aws:PrincipalArn': allowed } },
    },
  ];

  if (input.operatorRoleArn !== undefined) {
    statements.push({
      Sid: 'DenyInvokeForOperator',
      Effect: 'Deny',
      Principal: '*',
      NotAction: [STOP_SESSION_ACTION, ...CONTROL_PLANE_ACTIONS],
      Resource: resources,
      Condition: { StringEquals: { 'aws:PrincipalArn': [input.operatorRoleArn] } },
    });
  }

  return { Version: '2012-10-17', Statement: statements };
}

/**
 * Attaches the policy to the Runtime and to its endpoint (spec R-15: "per
 * Runtime and per Runtime endpoint"). Returns the two resources, Runtime first.
 *
 * shortcut: whether the service accepts a resource policy on the endpoint ARN
 * as built by {@link defaultEndpointArn} is untested until the U-2 sub-step 2
 * smoke deploy.
 */
export function attachRuntimeResourcePolicies(
  scope: Construct,
  id: string,
  input: RuntimeResourcePolicyInput,
): CfnResourcePolicy[] {
  const policy = Stack.of(scope).toJsonString(buildRuntimeResourcePolicy(input));
  return [
    new CfnResourcePolicy(scope, `${id}Runtime`, { resourceArn: input.runtimeArn, policy }),
    new CfnResourcePolicy(scope, `${id}Endpoint`, { resourceArn: input.endpointArn, policy }),
  ];
}
