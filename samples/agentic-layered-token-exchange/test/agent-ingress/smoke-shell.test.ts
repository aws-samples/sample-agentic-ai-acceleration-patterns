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
    template.resourceCountIs('AWS::Lambda::Permission', 1);
    const [permission] = Object.values(template.findResources('AWS::Lambda::Permission'));
    const props = permission.Properties as Record<string, any>;
    expect(props.Action).toBe('lambda:InvokeFunction');
    expect(props.Principal).toBe('bedrock-agentcore.amazonaws.com');
    expect(props.SourceArn).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^AgentGateway/), 'GatewayArn'] });
    expect(props.SourceAccount).toBeDefined();
  });

  test('the template has no cycle through the interceptor permission (the gateway refers to the function ARN only)', () => {
    const template = build();
    const resources = template.toJSON().Resources as Record<string, any>;
    const references = (value: unknown, found = new Set<string>()): Set<string> => {
      if (Array.isArray(value)) value.forEach((v) => references(v, found));
      else if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
          if (key === 'Ref' && typeof inner === 'string') found.add(inner);
          else if (key === 'Fn::GetAtt' && Array.isArray(inner)) found.add(String(inner[0]));
          else references(inner, found);
        }
      }
      return found;
    };
    const edges = (id: string): string[] => {
      const r = resources[id];
      const deps = typeof r.DependsOn === 'string' ? [r.DependsOn] : (r.DependsOn ?? []);
      return [...references(r.Properties), ...deps].filter((d) => d in resources);
    };
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (id: string): void => {
      if (done.has(id)) return;
      if (visiting.has(id)) throw new Error(`cycle through ${id}`);
      visiting.add(id);
      edges(id).forEach(visit);
      visiting.delete(id);
      done.add(id);
    };
    expect(() => Object.keys(resources).forEach(visit)).not.toThrow();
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
