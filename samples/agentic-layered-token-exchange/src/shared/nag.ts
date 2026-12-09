// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { CfnResource, Stack, Validations } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';

/**
 * Acknowledges a GRANULAR cdk-nag finding (`RuleId[FindingId]`) on a construct.
 *
 * `Validations.of(scope).acknowledge()` rejects any ID containing more than
 * one `::`, but cdk-nag's granular finding IDs legitimately contain several
 * (`Resource::`, `<AWS::Partition>`, `iam::aws`). cdk-nag reads acknowledgments
 * from the documented `Validations.ACKNOWLEDGED_RULES_METADATA_KEY` construct
 * metadata and compares raw keys, so recording the metadata directly is the
 * supported escape hatch. Non-granular rule IDs should use
 * `Validations.of(scope).acknowledge()` as normal.
 */
export function acknowledgeGranularFinding(scope: IConstruct, id: string, reason: string): void {
  scope.node.addMetadata(Validations.ACKNOWLEDGED_RULES_METADATA_KEY, { [id]: reason });
}

/**
 * Renders a CDK token string the way cdk-nag renders IAM policy resources in
 * granular finding IDs (`AwsSolutions-IAM5[Resource::...]`): the value is
 * resolved to its CloudFormation form and intrinsics are flattened to
 * `<Name>` placeholders (mirroring cdk-nag's internal flattenCfnReference,
 * which is not exported).
 *
 * Building acknowledgment IDs from the SAME token that produced the policy
 * resource keeps them exact-match correct in any account, Region, or
 * partition - hardcoding the rendered string would pin the synth Region.
 */
export function nagFindingResource(scope: IConstruct, value: string): string {
  return flatten(Stack.of(scope).resolve(value));
}

function flatten(node: unknown): string {
  if (node === undefined) {
    return '';
  }
  if (typeof node === 'string') {
    // Fn::Sub template syntax -> angle brackets, as cdk-nag does
    return node.replace(/\$\{/g, '<').replace(/\}/g, '>');
  }
  const obj = node as Record<string, unknown>;
  if (obj['Fn::Join'] !== undefined) {
    const [delimiter, items] = obj['Fn::Join'] as [string, unknown[]];
    return items.map(flatten).join(delimiter);
  }
  if (obj['Fn::Sub'] !== undefined) {
    return flatten(obj['Fn::Sub']);
  }
  if (obj['Fn::GetAtt'] !== undefined) {
    const [resource, attribute] = obj['Fn::GetAtt'] as [unknown, unknown];
    return `<${flatten(resource)}.${flatten(attribute)}>`;
  }
  if (obj['Fn::ImportValue'] !== undefined) {
    return flatten(obj['Fn::ImportValue']);
  }
  if (obj.Ref !== undefined) {
    return `<${flatten(obj.Ref)}>`;
  }
  return JSON.stringify(node);
}

/** A cfn_nag rule suppression (`W`/`F` rule id + documented reason). */
export interface CfnNagSuppression {
  readonly id: string;
  readonly reason: string;
}

/** A checkov skip (`CKV_*` rule id + documented reason). */
export interface CheckovSkip {
  readonly id: string;
  readonly comment: string;
}

/**
 * Records cfn_nag and/or checkov suppressions as CloudFormation resource
 * Metadata (`cfn_nag.rules_to_suppress` / `checkov.skip`) — the native
 * per-resource suppression mechanism each scanner reads when it runs
 * against the synthesized templates (e.g. the committed integ snapshot).
 *
 * This is the template-scanner counterpart of the cdk-nag acknowledgments
 * above: cdk-nag governs findings at synth time, while these annotations
 * travel WITH the templates so external scans of the generated artifacts
 * see the same documented decisions.
 *
 * Accepts either a `CfnResource` directly or any construct whose
 * `defaultChild` is one. Repeated calls merge.
 */
export function suppressTemplateScanners(
  scope: IConstruct,
  suppressions: { cfnNag?: CfnNagSuppression[]; checkov?: CheckovSkip[] },
): void {
  const resource = CfnResource.isCfnResource(scope)
    ? scope
    : (scope.node.defaultChild as CfnResource | undefined);
  if (resource === undefined || !CfnResource.isCfnResource(resource)) {
    throw new Error(`suppressTemplateScanners: ${scope.node.path} has no CfnResource default child`);
  }
  if (suppressions.cfnNag !== undefined && suppressions.cfnNag.length > 0) {
    const existing = (resource.getMetadata('cfn_nag') as { rules_to_suppress?: CfnNagSuppression[] } | undefined)
      ?.rules_to_suppress ?? [];
    resource.addMetadata('cfn_nag', {
      rules_to_suppress: [...existing, ...suppressions.cfnNag],
    });
  }
  if (suppressions.checkov !== undefined && suppressions.checkov.length > 0) {
    const existing = (resource.getMetadata('checkov') as { skip?: CheckovSkip[] } | undefined)?.skip ?? [];
    resource.addMetadata('checkov', {
      skip: [...existing, ...suppressions.checkov],
    });
  }
}

/**
 * Acknowledges `AwsSolutions-IAM4` for the AWSLambdaBasicExecutionRole managed
 * policy that `NodejsFunction` and `lambda.Function` attach to their role.
 *
 * `scope` is the function (or any construct above its role). The reason says
 * what the policy still allows, and cites the threat that bounds it.
 */
export function acknowledgeLambdaBasicExecutionRole(scope: IConstruct): void {
  acknowledgeGranularFinding(
    scope,
    'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
    'AWSLambdaBasicExecutionRole allows logs:CreateLogGroup, logs:CreateLogStream and logs:PutLogEvents on every log group in the account, so this function could write into another function\'s group. The function writes only to the log group the stack owns for it, and its lines carry identifiers only, never a token (threat-model T-14, T-22). Accepted: a scoped replacement adds a policy per function for no change in what the function does.',
  );
}

/**
 * Acknowledges `AwsSolutions-IAM4` for the placeholder function of the U-1
 * app (`src/main.ts`), which has no log group of its own, so the shared
 * reason of {@link acknowledgeLambdaBasicExecutionRole} would be false for it.
 */
export function acknowledgePlaceholderFunctionRole(scope: IConstruct): void {
  acknowledgeGranularFinding(
    scope,
    'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
    'AWSLambdaBasicExecutionRole allows logs:CreateLogGroup, logs:CreateLogStream and logs:PutLogEvents on every log group in the account. This placeholder owns no log group (Lambda would create one with no retention on the first call, outside the stack), but its handler returns an empty object, writes no line and receives no token, and the stack is only synthesised, never deployed (threat-model T-14, T-22). Accepted until U-5 replaces this file.',
  );
}

/**
 * Acknowledges the IAM5 findings on a Runtime execution role: the Runtime log
 * group wildcard and the ECR token action (`ecr:GetAuthorizationToken`, which
 * the ECR API accepts only on `*`).
 */
export function acknowledgeRuntimeRoleFindings(role: IConstruct, runtimeLogGroupsArn: string): void {
  acknowledgeGranularFinding(
    role,
    `AwsSolutions-IAM5[Resource::${nagFindingResource(role, runtimeLogGroupsArn)}]`,
    'The Runtime id does not exist before its role (the Runtime needs the role ARN), so the log grant cannot name the Runtime\'s own group. This still allows any Runtime role of this account to create and write any AgentCore Runtime log group, so one agent can write lines into another agent\'s group. Accepted: the roles carry no other data permission, the lines an agent writes hold no token it was not given (threat-model T-1, T-14), and the audit lines come from the interceptors\' own groups, not from a Runtime group (threat-model T-13).',
  );
  acknowledgeGranularFinding(
    role,
    'AwsSolutions-IAM5[Resource::*]',
    'ecr:GetAuthorizationToken takes no resource ARN, so it can only be granted on \'*\'. It returns a registry login for the account; the same policy grants image pull on the one repository only, so the login reaches that repository and nothing else (threat-model T-1). Changing which image the Runtime runs is a control-plane permission, not this grant (threat-model T-34).',
  );
}
