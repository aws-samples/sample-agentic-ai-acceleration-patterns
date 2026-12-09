// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Duration, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AgentGatewayShellStack } from '../../src/agent-ingress/agent-gateway-shell';
import { attachRuntimeResourcePolicies, CONTROL_PLANE_ACTIONS } from '../../src/agent-ingress/runtime-resource-policy';

// What the U-2 sub-step 2 smoke deploy showed and the shell now builds.

const DISCOVERY = 'https://cognito-idp.us-west-2.amazonaws.com/us-west-2_x/.well-known/openid-configuration';

function build(extra: Record<string, unknown> = {}): Template {
  const stack = new AgentGatewayShellStack(new App(), 'Shell', {
    signInClientIds: ['client1'],
    discoveryUrl: DISCOVERY,
    ...extra,
  });
  return Template.fromStack(stack);
}

describe('the smoke shell', () => {
  test('the interceptor permission names the service principal with the gateway as source (Q-11 b)', () => {
    const template = build();
    const [permission] = Object.values(template.findResources('AWS::Lambda::Permission'));
    const props = permission.Properties as Record<string, any>;
    expect(props.Principal).toBe('bedrock-agentcore.amazonaws.com');
    expect(props.SourceArn).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^AgentGateway/), 'GatewayArn'] });
  });

  test('the template has no circular reference: it synthesises and the gateway does not depend on the permission', () => {
    const template = build();
    const [gateway] = Object.values(template.findResources('AWS::BedrockAgentCore::Gateway'));
    expect(JSON.stringify((gateway as any).DependsOn ?? [])).not.toContain('AgentGatewayInvoke');
  });

  test('each resource policy names only its own resource, and the two differ in Resource only', () => {
    const runtimeArn = 'arn:aws:bedrock-agentcore:us-west-2:111111111111:runtime/Echo-0123456789';
    const endpointArn = `${runtimeArn}/runtime-endpoint/DEFAULT`;
    const stack = new Stack(new App(), 'Policies');
    attachRuntimeResourcePolicies(stack, 'P', { runtimeArn, endpointArn, gatewayRoleArn: 'arn:aws:iam::111111111111:role/gw' });
    const documents = Object.values(Template.fromStack(stack).findResources('AWS::BedrockAgentCore::ResourcePolicy'))
      .map((r) => JSON.parse((r.Properties as any).Policy as string));
    expect(documents).toHaveLength(2);
    const [forRuntime, forEndpoint] = documents;
    expect(forRuntime.Statement.map((s: any) => s.Resource)).toEqual([[runtimeArn], [runtimeArn]]);
    expect(forEndpoint.Statement.map((s: any) => s.Resource)).toEqual([[endpointArn], [endpointArn]]);
    const strip = (d: any): any => ({ ...d, Statement: d.Statement.map((s: any) => ({ ...s, Resource: undefined })) });
    expect(strip(forRuntime)).toEqual(strip(forEndpoint));
  });

  test('the control-plane list holds only the nine names the service accepts in a resource policy', () => {
    expect(CONTROL_PLANE_ACTIONS).toHaveLength(9);
    for (const refused of ['ListAgentRuntimes', 'GetResourcePolicy', 'PutResourcePolicy', 'DeleteResourcePolicy', 'TagResource', 'UntagResource', 'ListTagsForResource']) {
      expect(CONTROL_PLANE_ACTIONS).not.toContain(`bedrock-agentcore:${refused}`);
    }
  });

  test('test-only inputs: the interceptor code and timeout, and no resource policies', () => {
    const template = build({
      testInterceptor: { code: 'exports.handler = async () => { throw new Error("x"); };', timeout: Duration.seconds(3) },
      testSkipRuntimePolicies: true,
    });
    template.resourceCountIs('AWS::BedrockAgentCore::ResourcePolicy', 0);
    const [fn] = Object.values(template.findResources('AWS::Lambda::Function'));
    expect((fn.Properties as any).Timeout).toBe(3);
    expect((fn.Properties as any).Code.ZipFile).toContain('throw new Error');
  });
});
