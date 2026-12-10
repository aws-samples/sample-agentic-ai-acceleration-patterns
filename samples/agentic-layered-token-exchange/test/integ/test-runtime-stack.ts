// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { ArnFormat, CfnOutput, Names, Stack, StackProps } from 'aws-cdk-lib';
import { CfnRuntime } from 'aws-cdk-lib/aws-bedrockagentcore';
import { DockerImageAsset, Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { runtimeProps } from '../../src/agent-ingress/runtime-props';
import { attachRuntimeResourcePolicies, defaultEndpointArn } from '../../src/agent-ingress/runtime-resource-policy';

export interface TestRuntimeStackProps extends StackProps {
  /** The one role the resource policy lets invoke the Runtime (the test role of step 22). */
  readonly allowedRoleArn: string;
}

/**
 * The test-only Runtime of integration step 22: the header-echo image, built
 * from the same Runtime props helper as the sample's own Runtimes (platform
 * version V2, the same request header allowlist, IAM inbound auth), with a
 * resource policy written here that allows the test role. It is no target of
 * any gateway and is not in the construct's `agents` list. Only the integration
 * app creates it.
 */
export class TestRuntimeStack extends Stack {
  public readonly runtime: CfnRuntime;

  public constructor(scope: Construct, id: string, props: TestRuntimeStackProps) {
    super(scope, id, props);
    const image = new DockerImageAsset(this, 'Image', {
      directory: path.join(__dirname, '..', '..', 'src', 'agent-ingress', 'agent-runtime', 'header-echo'),
      platform: Platform.LINUX_ARM64,
    });
    const role = new Role(this, 'RuntimeRole', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    });
    image.repository.grantPull(role);
    role.addToPrincipalPolicy(new PolicyStatement({
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [this.formatArn({ service: 'logs', resource: 'log-group', resourceName: '/aws/bedrock-agentcore/runtimes/*', arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
    }));
    this.runtime = new CfnRuntime(this, 'Runtime', runtimeProps({
      name: Names.uniqueResourceName(this, { maxLength: 48, separator: '_', allowedSpecialCharacters: '_' }),
      containerUri: image.imageUri,
      roleArn: role.roleArn,
      description: 'Integration test only: not a target of any gateway',
    }));
    this.runtime.node.addDependency(role);
    const policies = attachRuntimeResourcePolicies(this, 'Policy', {
      runtimeArn: this.runtime.attrAgentRuntimeArn,
      endpointArn: defaultEndpointArn(this.runtime.attrAgentRuntimeArn),
      gatewayRoleArn: props.allowedRoleArn,
    });
    for (const policy of policies) policy.node.addDependency(this.runtime);
    new CfnOutput(this, 'RuntimeArn', { value: this.runtime.attrAgentRuntimeArn });
  }
}
