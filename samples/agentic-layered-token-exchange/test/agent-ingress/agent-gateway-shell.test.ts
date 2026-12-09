// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as fs from 'node:fs';
import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { AgentGatewayShellStack, cognitoDiscoveryUrl } from '../../src/agent-ingress/agent-gateway-shell';
import { CONTROL_PLANE_ACTIONS, DATA_PLANE_ACTIONS } from '../../src/agent-ingress/runtime-resource-policy';

const DISCOVERY = cognitoDiscoveryUrl('eu-central-1', 'pool-id');

/**
 * Turns a CloudFormation value into text: a join becomes its parts, any other
 * intrinsic a marker that holds the intrinsic itself, for example
 * `<Fn::GetAtt=['AgentGatewayRole',...]>`, so two markers are equal only when
 * they name the same thing.
 */
function flatten(value: unknown): string {
  if (typeof value === 'string') return value;
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join !== undefined) return join[1].map(flatten).join(join[0]);
  const [key] = Object.keys(value as object);
  return `<${key}=${JSON.stringify((value as Record<string, unknown>)[key]).replace(/"/g, "'")}>`;
}

type Statement = { Sid: string; Effect: string; NotAction?: string[]; Condition?: Record<string, Record<string, string[]>>; Principal: unknown };

function build(withOperator: boolean) {
  const app = new App();
  const ops = new Stack(app, 'Ops');
  const operator = new Role(ops, 'Operator', { assumedBy: new ServicePrincipal('lambda.amazonaws.com') });
  const stack = new AgentGatewayShellStack(app, 'Shell', {
    signInClientIds: ['signinclient1', 'signinclient2'],
    discoveryUrl: DISCOVERY,
    sessionOperatorRole: withOperator ? operator : undefined,
  });
  const template = Template.fromStack(stack);
  const policies = Object.values(template.findResources('AWS::BedrockAgentCore::ResourcePolicy'));
  const statements = (r: { [key: string]: any }): Statement[] =>
    JSON.parse(flatten(r.Properties.Policy)).Statement;
  return { app, stack, template, policies, statements };
}

describe('the shell stack', () => {
  const { template } = build(false);

  test('one gateway: no protocol type, a lower-case name, JWT authorizer on the sign-in clients', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::Gateway', 1);
    const [gateway] = Object.values(template.findResources('AWS::BedrockAgentCore::Gateway'));
    const props = gateway.Properties as Record<string, any>;
    expect(props.ProtocolType).toBeUndefined();
    expect(props.Name).toBe((props.Name as string).toLowerCase());
    expect(props.AuthorizerType).toBe('CUSTOM_JWT');
    expect(props.AuthorizerConfiguration).toEqual({
      CustomJWTAuthorizer: { DiscoveryUrl: DISCOVERY, AllowedClients: ['signinclient1', 'signinclient2'] },
    });
  });

  test('one REQUEST interceptor with passRequestHeaders on', () => {
    template.hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      InterceptorConfigurations: [{
        InterceptionPoints: ['REQUEST'],
        Interceptor: { Lambda: { Arn: Match.anyValue() } },
        InputConfiguration: { PassRequestHeaders: true },
      }],
    });
  });

  test('one Runtime target named for the agent: DEFAULT qualifier, GATEWAY_IAM_ROLE, no metadataConfiguration', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::GatewayTarget', 1);
    const [target] = Object.values(template.findResources('AWS::BedrockAgentCore::GatewayTarget'));
    const props = target.Properties as Record<string, any>;
    expect(props.Name).toBe('echo');
    expect(props.TargetConfiguration).toEqual({ Http: { AgentcoreRuntime: { Arn: { 'Fn::GetAtt': ['Runtime', 'AgentRuntimeArn'] }, Qualifier: 'DEFAULT' } } });
    expect(props.CredentialProviderConfigurations).toEqual([{ CredentialProviderType: 'GATEWAY_IAM_ROLE' }]);
    expect(props.MetadataConfiguration).toBeUndefined();
  });

  test('one Runtime: V2, IAM inbound auth, two-header allowlist, an arm64 image', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::Runtime', 1);
    const [runtime] = Object.values(template.findResources('AWS::BedrockAgentCore::Runtime'));
    const props = runtime.Properties as Record<string, any>;
    expect(props.PlatformVersion).toBe('V2');
    expect(props.AuthorizerConfiguration).toBeUndefined();
    expect(props.RequestHeaderConfiguration.RequestHeaderAllowlist).toHaveLength(2);
    expect(props.AgentRuntimeName).toMatch(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/);
  });

  test('the placeholder image is built for linux/arm64', () => {
    const { app } = build(false);
    const dir = app.synth().directory;
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'Shell.assets.json'), 'utf8'));
    const images = Object.values(manifest.dockerImages) as { source: { platform?: string; directory: string } }[];
    expect(images).toHaveLength(1);
    expect(images[0].source.platform).toBe('linux/arm64');
  });

  /** The statements of the identity policy attached to the role whose logical id starts with `prefix`. */
  const identityStatements = (prefix: string): { Action: string | string[]; Resource: unknown; Effect: string }[] => {
    const found = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p) => (p.Properties.Roles as { Ref: string }[]).some((r) => r.Ref.startsWith(prefix)));
    expect(found).toHaveLength(1);
    return found[0].Properties.PolicyDocument.Statement;
  };

  test('the gateway role is trusted by the AgentCore service for this account and for this gateway name only', () => {
    const [gateway] = Object.values(template.findResources('AWS::BedrockAgentCore::Gateway'));
    const name = gateway.Properties.Name as string;
    const roles = Object.entries(template.findResources('AWS::IAM::Role')).filter(([id]) => id.startsWith('AgentGatewayRole'));
    expect(roles).toHaveLength(1);
    const [statement] = roles[0][1].Properties.AssumeRolePolicyDocument.Statement;
    expect(statement.Principal).toEqual({ Service: 'bedrock-agentcore.amazonaws.com' });
    expect(statement.Condition.StringEquals['aws:SourceAccount']).toBeDefined();
    expect(flatten(statement.Condition.ArnLike['aws:SourceArn'])).toMatch(new RegExp(`:gateway/${name}-\\*$`));
  });

  test('the gateway role holds the two invoke actions on the Runtime and its endpoint, and invoke on the interceptor only', () => {
    const statements = identityStatements('AgentGatewayRole');
    expect(statements).toHaveLength(2);
    const invoke = statements.find((s) => Array.isArray(s.Action) && s.Action.includes('bedrock-agentcore:InvokeAgentRuntime'))!;
    expect(invoke.Action).toEqual(['bedrock-agentcore:InvokeAgentRuntime', 'bedrock-agentcore:InvokeAgentRuntimeForUser']);
    const resources = (invoke.Resource as unknown[]).map(flatten);
    expect(resources).toHaveLength(2);
    expect(resources[0]).toContain('AgentRuntimeArn');
    expect(resources[1]).toMatch(/^<Fn::GetAtt=.*AgentRuntimeArn.*>\/\*$/);
    const lambda = statements.find((s) => s.Action === 'lambda:InvokeFunction')!;
    expect(flatten(lambda.Resource)).toContain('Interceptor');
  });

  test('the Runtime role holds only image pull and log permissions: no Cognito, Secrets Manager or data permission', () => {
    const actions = identityStatements('RuntimeRole').flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) expect(action).toMatch(/^(ecr|logs):/);
  });
});

describe('the resource policy, sessionOperatorRole unset', () => {
  const { policies, statements } = build(false);

  test('one policy on the Runtime and one on its endpoint, identical except Resource, each Resource naming only its own ARN', () => {
    expect(policies).toHaveLength(2);
    const [onRuntime, onEndpoint] = policies.map((p) => JSON.parse(flatten(p.Properties.Policy)) as { Statement: { Resource: string[] }[] });
    const withoutResource = (d: { Statement: object[] }) => ({
      ...d, Statement: d.Statement.map((s) => ({ ...s, Resource: undefined })),
    });
    expect(withoutResource(onRuntime)).toEqual(withoutResource(onEndpoint));
    const runtimeArn = policies[0].Properties.ResourceArn;
    const endpointArn = policies[1].Properties.ResourceArn;
    for (const s of onRuntime.Statement) expect(s.Resource).toEqual([flatten(runtimeArn)]);
    for (const s of onEndpoint.Statement) expect(s.Resource).toEqual([flatten(endpointArn)]);
    expect(flatten(runtimeArn)).not.toBe(flatten(endpointArn));
  });

  test('statements A and B only; B is a Deny with NotAction, StringNotEquals on aws:PrincipalArn, no NotPrincipal', () => {
    const s = statements(policies[0]);
    expect(s.map((x) => x.Sid)).toEqual(['AllowGatewayInvoke', 'DenyDataPlaneExceptGateway']);
    const b = s[1];
    expect(b.Effect).toBe('Deny');
    expect(b.NotAction).toEqual(CONTROL_PLANE_ACTIONS);
    expect(Object.keys(b.Condition!)).toEqual(['StringNotEquals']);
    expect(Object.keys(b.Condition!.StringNotEquals)).toEqual(['aws:PrincipalArn']);
    expect(b.Condition!.StringNotEquals['aws:PrincipalArn']).toHaveLength(1);
    expect(JSON.stringify(policies[0].Properties.Policy)).not.toContain('NotPrincipal');
    for (const action of DATA_PLANE_ACTIONS) expect(b.NotAction).not.toContain(action);
  });

  test('the operator role is not in the document: no reference to another stack, and the gateway role is the only role named', () => {
    const text = flatten(policies[0].Properties.Policy);
    expect(text).not.toContain('Fn::ImportValue');
    expect(text.match(/AgentGatewayRole/g)!.length).toBeGreaterThan(0);
    expect(new Set(text.match(/<Fn::GetAtt=\['[A-Za-z0-9]*Role[A-Za-z0-9]*','Arn'\]>/g)).size).toBe(1);
  });
});

describe('the resource policy, sessionOperatorRole set', () => {
  const { policies, statements } = build(true);

  test('statement C exists, and B names two principals', () => {
    const s = statements(policies[0]);
    expect(s.map((x) => x.Sid)).toEqual(['AllowGatewayInvoke', 'DenyDataPlaneExceptGateway', 'DenyInvokeForOperator']);
    expect(s[1].Condition!.StringNotEquals['aws:PrincipalArn']).toHaveLength(2);
    expect(Object.keys(s[2].Condition!)).toEqual(['StringEquals']);
    expect(s[2].Effect).toBe('Deny');
    expect(s[2].NotAction).toContain('bedrock-agentcore:StopRuntimeSession');
    expect(JSON.stringify(policies[0].Properties.Policy)).not.toContain('NotPrincipal');
  });

  test('the operator role is the same role in B and in C, and is not the gateway role', () => {
    const s = statements(policies[0]);
    const [gateway, operator] = s[1].Condition!.StringNotEquals['aws:PrincipalArn'];
    expect(gateway).toContain('AgentGatewayRole');
    expect(operator).toContain('Fn::ImportValue');
    expect(operator).not.toBe(gateway);
    expect(s[2].Condition!.StringEquals['aws:PrincipalArn']).toEqual([operator]);
    expect(s[0].Principal).toEqual({ AWS: gateway });
  });
});
