// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Stack } from 'aws-cdk-lib';
import { CfnGateway, CfnGatewayTarget } from 'aws-cdk-lib/aws-bedrockagentcore';
import { IRole, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { IFunction } from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { acknowledgeGranularFinding, nagFindingResource } from '../shared/nag';
import { PropsValidationError } from '../validation';
import { GATEWAY_INVOKE_ACTIONS } from './runtime-resource-policy';

/** One agent behind the gateway: a target named for the agent, pointing at its Runtime. */
export interface AgentGatewayTarget {
  /** The agent's name: the target name and the first path segment of a call. */
  readonly name: string;
  /** The Runtime's ARN. It may be a CDK token. */
  readonly runtimeArn: string;
}

export interface AgentGatewayProps {
  /**
   * The gateway's name. It is lower-cased here: the service lower-cases the
   * gateway id in its ARN, and the gateway role's `aws:SourceArn` trust
   * condition compares case-sensitively, so a mixed-case name would leave the
   * gateway unable to assume its own role. Letters, digits and single hyphens,
   * at most 48 characters.
   */
  readonly name: string;
  /** The pool's OpenID discovery URL, for the gateway's JWT authorizer. */
  readonly discoveryUrl: string;
  /** The app clients whose tokens the authorizer accepts (`signInClientIds`). */
  readonly allowedClients: readonly string[];
  /** The REQUEST interceptor. An input, so a test-only gateway can reuse this code with another one. */
  readonly interceptor: IFunction;
  /** One target per agent. An input, so a test-only gateway can point at test-only Runtimes. */
  readonly targets: readonly AgentGatewayTarget[];
  /**
   * The gateway role. Default: created here, trusted by the AgentCore service
   * principal for this account and for gateways whose ARN starts with this
   * gateway's name.
   */
  readonly role?: IRole;
  /** The session operator role (spec R-15, statement C). Refused when it is the gateway role. */
  readonly sessionOperatorRole?: IRole;
}

/** A gateway id is the name, a hyphen and 10 characters; the name has at most 48. */
const GATEWAY_NAME = /^[0-9a-z]+(-[0-9a-z]+)*$/;
const MAX_NAME_LENGTH = 48;

/**
 * The agent gateway (spec R-7): an AgentCore Gateway created with no protocol
 * type, a JWT authorizer on the pool with `allowedClients` set to the sign-in
 * clients, one REQUEST interceptor with `passRequestHeaders` on, and one
 * Runtime target per agent with the gateway role as its outbound credential
 * (SigV4, `GATEWAY_IAM_ROLE`) and no `metadataConfiguration`.
 *
 * Every CloudFormation property used here exists on the L1 classes of the
 * pinned CDK version, so no property override is needed.
 */
export class AgentGateway extends Construct {
  /** The gateway role: the one principal the Runtime resource policy lets invoke. */
  public readonly role: IRole;
  public readonly gateway: CfnGateway;
  public readonly targets: readonly CfnGatewayTarget[];
  /** The gateway's endpoint URL. A CDK token. */
  public readonly url: string;
  /** The gateway's ARN. A CDK token. */
  public readonly gatewayArn: string;

  public constructor(scope: Construct, id: string, props: AgentGatewayProps) {
    super(scope, id);
    const stack = Stack.of(this);

    const name = props.name.toLowerCase();
    if (!GATEWAY_NAME.test(name) || name.length > MAX_NAME_LENGTH) {
      throw new Error(`AgentGateway name '${props.name}': letters, digits and single hyphens, at most ${MAX_NAME_LENGTH} characters`);
    }

    // Open-questions Q-11 (a): the role must exist before the gateway, and the
    // gateway's ARN is not known until it does. The trust names the account and
    // a fixed gateway-name pattern, in one template; the U-2 sub-step 2 smoke
    // showed the gateway assumes the role (open-questions Q-11). An exact-ARN
    // second pass is not built.
    this.role = props.role ?? new Role(this, 'Role', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
          ArnLike: {
            'aws:SourceArn': stack.formatArn({ service: 'bedrock-agentcore', resource: 'gateway', resourceName: `${name}-*` }),
          },
        },
      }),
    });

    // The check is made here, where the gateway role exists (spec §3.3). A
    // statement C that names the gateway role would deny it its own invoke actions.
    if (props.sessionOperatorRole !== undefined && sameRole(stack, props.sessionOperatorRole, this.role)) {
      throw new PropsValidationError('sessionOperatorRole', 'is the gateway role: statement C would deny the gateway its own invoke actions');
    }

    // The gateway role invokes each Runtime and its endpoint (the two actions,
    // R-15), and the interceptor.
    for (const target of props.targets) {
      this.role.addToPrincipalPolicy(new PolicyStatement({
        actions: [...GATEWAY_INVOKE_ACTIONS],
        resources: [target.runtimeArn, `${target.runtimeArn}/*`],
      }));
      acknowledgeGranularFinding(
        this.role,
        `AwsSolutions-IAM5[Resource::${nagFindingResource(this, `${target.runtimeArn}/*`)}]`,
        'The /* names the Runtime\'s endpoints (the invoke actions are authorised on the endpoint ARN, which has the form <runtime ARN>/runtime-endpoint/<name>). This still allows the gateway role to invoke every endpoint of that one declared Runtime and no other Runtime; the Runtime\'s resource policy admits only this role (threat-model T-23, T-24).',
      );
    }
    this.role.addToPrincipalPolicy(new PolicyStatement({
      actions: ['lambda:InvokeFunction'],
      resources: [props.interceptor.functionArn],
    }));
    this.gateway = new CfnGateway(this, 'Gateway', {
      name,
      roleArn: this.role.roleArn,
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: {
          discoveryUrl: props.discoveryUrl,
          allowedClients: [...props.allowedClients],
        },
      },
      interceptorConfigurations: [{
        interceptionPoints: ['REQUEST'],
        interceptor: { lambda: { arn: props.interceptor.functionArn } },
        inputConfiguration: { passRequestHeaders: true },
      }],
      // No protocolType: the gateway is not an MCP gateway (spec R-7).
    });
    this.gateway.node.addDependency(this.role);

    // Q-11 (b): the interceptor's resource permission names the AgentCore
    // service principal with the gateway as source (first form tried). It is
    // created after the gateway and nothing in the gateway depends on it, so
    // the template has no cycle. The gateway depends on the function through
    // its ARN only: a dependency on the whole function construct would include
    // this permission.
    // shortcut: the fallback form is the gateway role as principal (one line:
    // `principal: this.role`, no `sourceArn`), taken only if a smoke shows the
    // service-principal form is refused.
    props.interceptor.addPermission('AgentGatewayInvoke', {
      principal: new ServicePrincipal('bedrock-agentcore.amazonaws.com'),
      action: 'lambda:InvokeFunction',
      sourceArn: this.gateway.attrGatewayArn,
      sourceAccount: stack.account,
    });

    this.targets = props.targets.map((target) => {
      const resource = new CfnGatewayTarget(this, `Target-${target.name}`, {
        gatewayIdentifier: this.gateway.attrGatewayIdentifier,
        name: target.name,
        targetConfiguration: { http: { agentcoreRuntime: { arn: target.runtimeArn, qualifier: 'DEFAULT' } } },
        credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
        // No metadataConfiguration: a header list there would replace the
        // session id with the gateway's own (spec §3.3).
      });
      resource.node.addDependency(this.role);
      return resource;
    });

    this.url = this.gateway.attrGatewayUrl;
    this.gatewayArn = this.gateway.attrGatewayArn;
  }
}

/** Whether two role references are the same role: the same object, or the same ARN once resolved. */
function sameRole(stack: Stack, a: IRole, b: IRole): boolean {
  return a === b || JSON.stringify(stack.resolve(a.roleArn)) === JSON.stringify(stack.resolve(b.roleArn));
}
