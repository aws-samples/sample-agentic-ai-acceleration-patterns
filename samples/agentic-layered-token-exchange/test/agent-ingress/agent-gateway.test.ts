// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { AgentGateway, AgentGatewayProps } from '../../src/agent-ingress/agent-gateway';
import { PropsValidationError } from '../../src/validation';

/** A Runtime ARN in the stack's own account and Region, of the form the service uses. */
const runtimeArn = (stack: Stack, name: string) =>
  stack.formatArn({ service: 'bedrock-agentcore', resource: 'runtime', resourceName: `${name}-abcdefghij` });

function setup() {
  const stack = new Stack(new App(), 'Test');
  const interceptor = new LambdaFunction(stack, 'Interceptor', {
    runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code: Code.fromInline('exports.handler = async () => ({});'),
  });
  const base: AgentGatewayProps = {
    name: 'Test-Gateway',
    discoveryUrl: 'https://example.invalid/.well-known/openid-configuration',
    allowedClients: ['signinclient1'],
    interceptor,
    targets: ['analyst', 'reader'].map((name) => ({ name, runtimeArn: runtimeArn(stack, name) })),
  };
  return { stack, base };
}

describe('the gateway is built from its inputs', () => {
  test('the name is lower-cased and each target is named for its agent', () => {
    const { stack, base } = setup();
    new AgentGateway(stack, 'Gw', base);
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::BedrockAgentCore::Gateway', { Name: 'test-gateway' });
    const names = Object.values(template.findResources('AWS::BedrockAgentCore::GatewayTarget')).map((r) => r.Properties.Name);
    expect(names.sort()).toEqual(['analyst', 'reader']);
  });

  test.each(['', 'a--b', 'a-', '-a', 'has space', 'a'.repeat(49), 'under_score'])('refuses the name %j', (name) => {
    const { stack, base } = setup();
    expect(() => new AgentGateway(stack, 'Gw', { ...base, name })).toThrow(/AgentGateway name/);
  });

  test('another interceptor and other targets are accepted (a test-only gateway)', () => {
    const { stack, base } = setup();
    const other = new LambdaFunction(stack, 'Other', {
      runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code: Code.fromInline('exports.handler = async () => ({});'),
    });
    expect(() => new AgentGateway(stack, 'Gw', { ...base, interceptor: other, targets: [{ name: 'probe', runtimeArn: runtimeArn(stack, 'probe') }] })).not.toThrow();
  });
});

describe('a sessionOperatorRole equal to the gateway role is refused at synth', () => {
  test('the same role object', () => {
    const { stack, base } = setup();
    const role = new Role(stack, 'GatewayRole', { assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com') });
    expect(() => new AgentGateway(stack, 'Gw1', { ...base, role, sessionOperatorRole: role })).toThrow(PropsValidationError);
    expect(() => new AgentGateway(stack, 'Gw2', { ...base, role, sessionOperatorRole: role })).toThrow(/props\.sessionOperatorRole: .*gateway role/);
  });

  test('another reference to the same ARN', () => {
    const { stack, base } = setup();
    const role = new Role(stack, 'GatewayRole', { assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com') });
    const alias = Role.fromRoleArn(stack, 'Alias', role.roleArn);
    expect(() => new AgentGateway(stack, 'Gw', { ...base, role, sessionOperatorRole: alias })).toThrow(PropsValidationError);
  });

  test('a different role is accepted', () => {
    const { stack, base } = setup();
    const role = new Role(stack, 'GatewayRole', { assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com') });
    const operator = new Role(stack, 'Operator', { assumedBy: new ServicePrincipal('lambda.amazonaws.com') });
    expect(() => new AgentGateway(stack, 'Gw', { ...base, role, sessionOperatorRole: operator })).not.toThrow();
  });

  test('with the role created by the gateway, a role of another ARN is accepted', () => {
    const { stack, base } = setup();
    const operator = new Role(stack, 'Operator', { assumedBy: new ServicePrincipal('lambda.amazonaws.com') });
    expect(() => new AgentGateway(stack, 'Gw', { ...base, sessionOperatorRole: operator })).not.toThrow();
  });
});
