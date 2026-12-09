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

/** Turns a CloudFormation value into text: a join becomes its parts, any other intrinsic a marker. */
function flatten(value: unknown): string {
  if (typeof value === 'string') return value;
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join !== undefined) return join[1].map(flatten).join(join[0]);
  const [key] = Object.keys(value as object);
  return `<${key}>`;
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

  test('the gateway role is trusted by the AgentCore service for this account and this gateway name', () => {
    const roles = Object.values(template.findResources('AWS::IAM::Role'))
      .map((r) => JSON.stringify(r.Properties.AssumeRolePolicyDocument));
    const trust = roles.find((r) => r.includes('aws:SourceArn'));
    expect(trust).toBeDefined();
    expect(trust).toContain('bedrock-agentcore.amazonaws.com');
    expect(trust).toContain('aws:SourceAccount');
  });

  test('the gateway role holds the two invoke actions on the Runtime and its endpoint, and invoke on the interceptor', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const text = JSON.stringify(policies);
    expect(text).toContain('bedrock-agentcore:InvokeAgentRuntime');
    expect(text).toContain('bedrock-agentcore:InvokeAgentRuntimeForUser');
    expect(text).toContain('lambda:InvokeFunction');
  });

  test('the Runtime role holds no Cognito, Secrets Manager or data permission', () => {
    const text = JSON.stringify(Object.values(template.findResources('AWS::IAM::Policy')));
    expect(text).not.toContain('cognito-idp:');
    expect(text).not.toContain('secretsmanager:');
  });
});

describe('the resource policy, sessionOperatorRole unset', () => {
  const { policies, statements } = build(false);

  test('one policy on the Runtime and one on its endpoint, with the same document', () => {
    expect(policies).toHaveLength(2);
    expect(JSON.stringify(policies[0].Properties.Policy)).toBe(JSON.stringify(policies[1].Properties.Policy));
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

  test('the operator role is not in the document', () => {
    expect(flatten(policies[0].Properties.Policy)).not.toContain('Operator');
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

  test('the operator role is the same value in B and in C', () => {
    const s = statements(policies[0]);
    expect(s[1].Condition!.StringNotEquals['aws:PrincipalArn'][1]).toBe(s[2].Condition!.StringEquals['aws:PrincipalArn'][0]);
  });
});
