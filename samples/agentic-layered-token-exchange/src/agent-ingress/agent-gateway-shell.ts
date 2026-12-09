// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { ArnFormat, Names, Stack, StackProps } from 'aws-cdk-lib';
import { CfnRuntime } from 'aws-cdk-lib/aws-bedrockagentcore';
import { DockerImageAsset, Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { IRole, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { AgentGateway } from './agent-gateway';
import { runtimeProps } from './runtime-props';
import { attachRuntimeResourcePolicies, defaultEndpointArn } from './runtime-resource-policy';

/**
 * Placeholder REQUEST interceptor of the shell. It forwards `content-type` and
 * `accept` and nothing else, plus a fixed session id of 33 or more characters
 * and a fixed user id, so a call through the gateway reaches the placeholder
 * Runtime. It checks no token: the shell is for the smoke deploy of U-2
 * sub-step 2 and is never a deployment. The real interceptor (R-14) replaces
 * it in sub-step 3.
 *
 * shortcut: the output shape (`http.transformedGatewayRequest`, its version
 * field) follows spec R-14 and is untested; the smoke deploy checks it.
 */
const PLACEHOLDER_INTERCEPTOR = `
exports.handler = async (event) => {
  const incoming = event.http.gatewayRequest.headers || {};
  const headers = {};
  for (const name of Object.keys(incoming)) {
    const lower = name.toLowerCase();
    if (lower === 'content-type' || lower === 'accept') headers[lower] = incoming[name];
  }
  headers['X-Amzn-Bedrock-AgentCore-Runtime-Session-Id'] = 'shell-placeholder-session-0000000000000000';
  headers['X-Amzn-Bedrock-AgentCore-Runtime-User-Id'] = 'shell-placeholder-user';
  return {
    interceptorOutputVersion: '1.0',
    http: { transformedGatewayRequest: { headers, body: event.http.gatewayRequest.body } },
  };
};
`;

export interface AgentGatewayShellProps extends StackProps {
  /** The sign-in app clients the gateway accepts (`allowedClients`). */
  readonly signInClientIds: readonly string[];
  /** The pool's OpenID discovery URL. */
  readonly discoveryUrl: string;
  /** The one agent's name. @default 'echo' */
  readonly agentName?: string;
  /** The session operator role (spec R-15, statement C). @default undefined */
  readonly sessionOperatorRole?: IRole;
}

/**
 * The shell stack of U-2 sub-step 1: the smallest stack made of the sample's own
 * parts, for the timed smoke deploy of sub-step 2. A gateway role, an agent
 * gateway with its JWT authorizer, a placeholder interceptor, one Runtime with
 * the header-echo placeholder image, the Runtime resource policy and one target.
 * It is not part of the construct `LayeredTokenExchange` and has no app of its
 * own yet.
 */
export class AgentGatewayShellStack extends Stack {
  public readonly gateway: AgentGateway;
  public readonly runtime: CfnRuntime;

  public constructor(scope: Construct, id: string, props: AgentGatewayShellProps) {
    super(scope, id, props);
    const agentName = props.agentName ?? 'echo';

    const interceptor = new LambdaFunction(this, 'Interceptor', {
      runtime: Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: Code.fromInline(PLACEHOLDER_INTERCEPTOR),
    });

    // linux/arm64, COPY-only: it builds on an amd64 host.
    const image = new DockerImageAsset(this, 'PlaceholderImage', {
      directory: path.join(__dirname, 'agent-runtime', 'header-echo'),
      platform: Platform.LINUX_ARM64,
    });

    // The platform's execution permissions for a Runtime: image pull and logs.
    // shortcut: the list is fixed in U-2 sub-step 3 (spec R-8).
    const runtimeRole = new Role(this, 'RuntimeRole', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    });
    image.repository.grantPull(runtimeRole);
    runtimeRole.addToPrincipalPolicy(new PolicyStatement({
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [this.formatArn({ service: 'logs', resource: 'log-group', resourceName: '/aws/bedrock-agentcore/runtimes/*', arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
    }));

    this.runtime = new CfnRuntime(this, 'Runtime', runtimeProps({
      name: Names.uniqueResourceName(this, { maxLength: 48, separator: '_', allowedSpecialCharacters: '_' }),
      containerUri: image.imageUri,
      roleArn: runtimeRole.roleArn,
    }));
    this.runtime.node.addDependency(runtimeRole);

    this.gateway = new AgentGateway(this, 'AgentGateway', {
      name: Names.uniqueResourceName(this, { maxLength: 40, separator: '-', allowedSpecialCharacters: '-' }),
      discoveryUrl: props.discoveryUrl,
      allowedClients: props.signInClientIds,
      interceptor,
      targets: [{ name: agentName, runtimeArn: this.runtime.attrAgentRuntimeArn }],
      sessionOperatorRole: props.sessionOperatorRole,
    });

    const policies = attachRuntimeResourcePolicies(this, 'RuntimePolicy', {
      runtimeArn: this.runtime.attrAgentRuntimeArn,
      endpointArn: defaultEndpointArn(this.runtime.attrAgentRuntimeArn),
      gatewayRoleArn: this.gateway.role.roleArn,
      operatorRoleArn: props.sessionOperatorRole?.roleArn,
    });
    for (const policy of policies) policy.node.addDependency(this.runtime);
  }
}

/** The OpenID discovery URL of a Cognito user pool, for the gateway's JWT authorizer. */
export function cognitoDiscoveryUrl(region: string, userPoolId: string): string {
  return `https://cognito-idp.${region}.amazonaws.com/${userPoolId}/.well-known/openid-configuration`;
}
