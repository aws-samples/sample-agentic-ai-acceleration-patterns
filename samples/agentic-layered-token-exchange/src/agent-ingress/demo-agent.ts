// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { ArnFormat, Names, Stack } from 'aws-cdk-lib';
import { CfnRuntime } from 'aws-cdk-lib/aws-bedrockagentcore';
import { DockerImageAsset, Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { runtimeProps } from './runtime-props';
import { RuntimeLogCleanup } from '../observability/runtime-log-cleanup';
import { ResolvedConfig } from '../props';
import { acknowledgeRuntimeRoleFindings } from '../shared/nag';
import { toolNaming } from '../tool-gateway/tool-naming';

export interface DemoAgentsProps {
  readonly config: ResolvedConfig;
  /** The tool gateway's MCP endpoint, passed to each agent as an environment value. */
  readonly toolGatewayUrl: string;
}

/**
 * One demo agent per declared agent (spec R-8): an AgentCore Runtime built from
 * `agent-runtime/demo-agent` (linux/arm64, no model call), configured by the
 * shared props helper, with a role that holds the platform's own execution
 * permissions and nothing else. No Cognito, Secrets Manager or data permission:
 * the agent receives its tokens in headers and holds no client secret.
 */
export class DemoAgents extends Construct {
  /** Each agent's Runtime, by agent name. */
  public readonly runtimes: Readonly<Record<string, CfnRuntime>>;

  public constructor(scope: Construct, id: string, props: DemoAgentsProps) {
    super(scope, id);
    const stack = Stack.of(this);

    // linux/arm64, COPY-only: it builds on an amd64 host. One image for every agent.
    const image = new DockerImageAsset(this, 'Image', {
      directory: path.join(__dirname, 'agent-runtime', 'demo-agent'),
      platform: Platform.LINUX_ARM64,
    });

    const cleanup = new RuntimeLogCleanup(this, 'LogCleanup');
    const runtimes: Record<string, CfnRuntime> = {};
    for (const agent of props.config.agents) {
      const holder = new Construct(this, `Agent-${agent.name}`);

      // The platform's execution permissions for a Runtime, as the sub-step 2
      // smoke deployed them: image pull and logs. Nothing else.
      const role = new Role(holder, 'Role', {
        assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
          conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
        }),
      });
      image.repository.grantPull(role);
      const runtimeLogGroups = stack.formatArn({ service: 'logs', resource: 'log-group', resourceName: '/aws/bedrock-agentcore/runtimes/*', arnFormat: ArnFormat.COLON_RESOURCE_NAME });
      role.addToPrincipalPolicy(new PolicyStatement({
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [runtimeLogGroups],
      }));
      acknowledgeRuntimeRoleFindings(role, runtimeLogGroups);

      const runtimeName = Names.uniqueResourceName(holder, { maxLength: 48, separator: '_', allowedSpecialCharacters: '_' });
      const runtime = new CfnRuntime(holder, 'Runtime', runtimeProps({
        name: runtimeName,
        containerUri: image.imageUri,
        roleArn: role.roleArn,
        description: `Demo agent ${agent.name}`,
        environment: {
          TOOL_GATEWAY_URL: props.toolGatewayUrl,
          TOOLS: stack.toJsonString(agent.tools),
          TOOL_NAMES: stack.toJsonString(Object.fromEntries(agent.tools.map((name) => [name, toolNaming(name).listedNames.at(-1)]))),
        },
      }));
      runtime.node.addDependency(role);
      // The platform creates the Runtime's log group outside the stack; remove it on delete (adr/0020).
      cleanup.protect(runtimeName, runtime);
      runtimes[agent.name] = runtime;
    }
    this.runtimes = runtimes;
  }
}
