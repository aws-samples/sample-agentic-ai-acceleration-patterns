// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AgentBackend, INGRESS_TAG_KEY, RegistryEntryResource, SharedIngress, type SharedIngressProps } from '../src/index';
import { isPinnedQualifier, RUNTIME_ENDPOINT_NAME } from '../src/shared/config';

/**
 * Issue 152, adr/pin-each-agent-to-a-named-runtime-endpoint.md: every agent
 * has its own named Runtime endpoint pinned to one Runtime version, and
 * every path that invokes it (the registry entry the ingress reads, the
 * Gateway target) names that endpoint, never DEFAULT.
 */

const FIXTURE_AGENT = path.join(__dirname, 'fixtures', 'agent');
const DISCOVERY_URL = 'https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_TESTPOOL00/.well-known/openid-configuration';
const AGENTS = ['default', 'billing'] as const;

function synth(ingress: SharedIngressProps['ingress'], runtimeVersion?: string): { template: Template; backends: AgentBackend[] } {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new Stack(app, 'Endpoints', { env: { account: '111122223333', region: 'eu-central-1' } });
  const shared = new SharedIngress(stack, 'Ingress', {
    ingress,
    identity: { discoveryUrl: DISCOVERY_URL, allowedClientIds: ['client-one'] },
    defaultBackend: 'default',
  } as SharedIngressProps);
  const backends = AGENTS.map(
    (name) =>
      new AgentBackend(stack, `Agent${name}`, {
        name,
        ingress: shared,
        agent: { codePath: FIXTURE_AGENT, modelId: 'amazon.nova-lite-v1:0', ...(name === 'billing' && runtimeVersion ? { runtimeVersion } : {}) },
        needs: [`${name}/chat`],
      }),
  );
  return { template: Template.fromStack(stack), backends };
}

const logicalIdOf = (template: Template, type: string, idPart: string): string => {
  const ids = Object.keys(template.findResources(type)).filter((id) => id.includes(idPart));
  expect(ids).toHaveLength(1);
  return ids[0];
};

describe.each(['api-gateway', 'agentcore-gateway'] as const)('named Runtime endpoint per agent (%s ingress)', (ingress) => {
  const { template, backends } = synth(ingress);

  it('each agent has its own CfnRuntimeEndpoint, named, pinned to its own Runtime\'s version, tagged for the ingress grant', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::RuntimeEndpoint', AGENTS.length);
    for (const name of AGENTS) {
      const runtimeId = logicalIdOf(template, 'AWS::BedrockAgentCore::Runtime', `Agent${name}`);
      const endpointId = logicalIdOf(template, 'AWS::BedrockAgentCore::RuntimeEndpoint', `Agent${name}`);
      const endpoint = template.toJSON().Resources[endpointId];
      expect(endpoint.Properties.Name).toBe(RUNTIME_ENDPOINT_NAME);
      expect(endpoint.Properties.AgentRuntimeId).toEqual({ 'Fn::GetAtt': [runtimeId, 'AgentRuntimeId'] });
      // Pinned: an explicit version, never left to follow the latest.
      expect(endpoint.Properties.AgentRuntimeVersion).toEqual({ 'Fn::GetAtt': [runtimeId, 'AgentRuntimeVersion'] });
      expect(endpoint.Properties.Tags[INGRESS_TAG_KEY]).toBeDefined();
    }
  });

  it('the registry entry each agent writes names its endpoint as the qualifier, so the ingress invoke passes it', () => {
    const entries = Object.entries(template.findResources('Custom::RuntimeIsolationRegistryEntry')) as [string, any][];
    expect(entries).toHaveLength(AGENTS.length);
    for (const [id, entry] of entries) {
      const agent = AGENTS.find((name) => id.includes(`Agent${name}`))!;
      expect(entry.Properties.Qualifier).toBe(RUNTIME_ENDPOINT_NAME);
      expect(entry.Properties.RuntimeArn).toEqual({ 'Fn::GetAtt': [logicalIdOf(template, 'AWS::BedrockAgentCore::Runtime', `Agent${agent}`), 'AgentRuntimeArn'] });
      // Written after the endpoint exists: the route is never live on a missing endpoint.
      expect(entry.DependsOn).toEqual(expect.arrayContaining([logicalIdOf(template, 'AWS::BedrockAgentCore::RuntimeEndpoint', `Agent${agent}`)]));
    }
    for (const backend of backends) {
      expect(backend.qualifier).toBe(RUNTIME_ENDPOINT_NAME);
    }
  });

  it('no Qualifier in the template is DEFAULT', () => {
    const qualifiers: unknown[] = [];
    JSON.stringify(template.toJSON(), (key, value) => {
      if (key === 'Qualifier') qualifiers.push(value);
      return value;
    });
    expect(qualifiers.length).toBeGreaterThanOrEqual(AGENTS.length);
    for (const q of qualifiers) {
      expect(isPinnedQualifier(q)).toBe(true);
    }
  });

  it('the log group resource settles the named endpoint\'s group beside the DEFAULT one', () => {
    for (const name of AGENTS) {
      const runtimeId = logicalIdOf(template, 'AWS::BedrockAgentCore::Runtime', `Agent${name}`);
      const id = logicalIdOf(template, 'Custom::RuntimeIsolationRuntimeLogGroup', `Agent${name}`);
      const resource = template.toJSON().Resources[id];
      expect(resource.Properties.EndpointLogGroupNames).toEqual([
        { 'Fn::Join': ['', ['/aws/bedrock-agentcore/runtimes/', { 'Fn::GetAtt': [runtimeId, 'AgentRuntimeId'] }, `-${RUNTIME_ENDPOINT_NAME}`]] },
      ]);
      expect(resource.DependsOn).toEqual(expect.arrayContaining([logicalIdOf(template, 'AWS::BedrockAgentCore::RuntimeEndpoint', `Agent${name}`)]));
    }
  });
});

describe('Gateway target (agentcore-gateway ingress)', () => {
  it('each agent\'s target invokes its named endpoint, not DEFAULT', () => {
    const { template } = synth('agentcore-gateway');
    const targets = Object.entries(template.findResources('AWS::BedrockAgentCore::GatewayTarget')) as [string, any][];
    expect(targets).toHaveLength(AGENTS.length);
    for (const [id, target] of targets) {
      const agent = AGENTS.find((name) => id.includes(`Agent${name}`))!;
      expect(target.Properties.TargetConfiguration.Http.AgentcoreRuntime.Qualifier).toBe(RUNTIME_ENDPOINT_NAME);
      expect(target.DependsOn).toEqual(expect.arrayContaining([logicalIdOf(template, 'AWS::BedrockAgentCore::RuntimeEndpoint', `Agent${agent}`)]));
    }
  });
});

describe('runtimeVersion', () => {
  it('an explicit version pins that agent\'s endpoint to it; the other agent still pins to the version its deploy creates', () => {
    const { template } = synth('api-gateway', '3');
    const billing = template.toJSON().Resources[logicalIdOf(template, 'AWS::BedrockAgentCore::RuntimeEndpoint', 'Agentbilling')];
    expect(billing.Properties.AgentRuntimeVersion).toBe('3');
    const def = template.toJSON().Resources[logicalIdOf(template, 'AWS::BedrockAgentCore::RuntimeEndpoint', 'Agentdefault')];
    expect(def.Properties.AgentRuntimeVersion).toEqual({ 'Fn::GetAtt': [logicalIdOf(template, 'AWS::BedrockAgentCore::Runtime', 'Agentdefault'), 'AgentRuntimeVersion'] });
  });

  it.each(['0', 'latest', 'DEFAULT', '1.0', ''])('refuses %p at synth', (version) => {
    expect(() => synth('api-gateway', version || 'x y')).toThrow(/agent\.runtimeVersion: must be a Runtime version number/);
  });
});

describe('RegistryEntryResource qualifier', () => {
  const base = { registryPrefix: '/p/', backend: 'b', runtimeArn: 'arn:aws:bedrock-agentcore:eu-central-1:111122223333:runtime/x', needs: ['b/x'], tools: [] };
  it.each(['DEFAULT', 'default', 'Default', '', '1live', 'has-dash'])('refuses %p at synth', (qualifier) => {
    const stack = new Stack(new App({ context: { 'aws:cdk:bundling-stacks': [] } }), 'Entry', { env: { account: '111122223333', region: 'eu-central-1' } });
    expect(() => new RegistryEntryResource(stack, 'E', { ...base, qualifier })).toThrow(/RegistryEntryResource: qualifier must name a Runtime endpoint other than DEFAULT/);
  });
});
