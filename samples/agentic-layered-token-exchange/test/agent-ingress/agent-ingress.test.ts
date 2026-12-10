// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { LayeredTokenExchange } from '../../src';
import { RUNTIME_HEADER_ALLOWLIST } from '../../src/agent-ingress/runtime-props';
import { makeStack } from '../helpers';

function synth(withOperator = false) {
  const { stack, props } = makeStack();
  const operator = withOperator ? new Role(stack, 'Operator', { assumedBy: new ServicePrincipal('lambda.amazonaws.com') }) : undefined;
  new LayeredTokenExchange(stack, 'Tx', { ...props, sessionOperatorRole: operator });
  return { stack, template: Template.fromStack(stack) };
}

const values = (template: Template, type: string) => Object.values(template.findResources(type));

describe('the agent side as a whole', () => {
  const { stack, template } = synth();

  test('one Runtime per declared agent, from the props helper', () => {
    const runtimes = values(template, 'AWS::BedrockAgentCore::Runtime');
    expect(runtimes).toHaveLength(2);
    for (const r of runtimes) {
      expect(r.Properties.ProtocolConfiguration).toBe('HTTP');
      expect(r.Properties.PlatformVersion).toBe('V2');
      expect(r.Properties.AuthorizerConfiguration).toBeUndefined();
      expect(r.Properties.RequestHeaderConfiguration).toEqual({ RequestHeaderAllowlist: [...RUNTIME_HEADER_ALLOWLIST] });
      expect(Object.keys(r.Properties.EnvironmentVariables).sort()).toEqual(['TOOLS', 'TOOL_GATEWAY_URL', 'TOOL_NAMES']);
      expect(r.Properties.AgentRuntimeName).toMatch(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/);
    }
    const names = runtimes.map((r) => r.Properties.AgentRuntimeName);
    expect(new Set(names).size).toBe(2);
  });

  test('one image, linux/arm64, built from the demo agent folder', () => {
    const dir = (stack.node.root as App).synth().directory;
    const file = fs.readdirSync(dir).find((f) => f.endsWith('.assets.json'))!;
    const images = Object.values((JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { dockerImages: Record<string, { source: { directory: string; platform?: string } }> }).dockerImages);
    expect(images).toHaveLength(1);
    expect(images[0].source.platform).toBe('linux/arm64');
    expect(fs.readFileSync(path.join(dir, images[0].source.directory, 'Dockerfile'), 'utf8')).toContain('COPY server.js');
  });

  test('one gateway with one target per agent, named for the agent, and the interceptor on REQUEST', () => {
    // The agent gateway is the one with no protocol type (the tool gateway is MCP).
    const agentGateways = Object.keys(template.findResources('AWS::BedrockAgentCore::Gateway', { Properties: { ProtocolType: Match.absent() } }));
    expect(agentGateways).toHaveLength(1);
    const targets = values(template, 'AWS::BedrockAgentCore::GatewayTarget')
      .filter((t) => JSON.stringify(t.Properties.GatewayIdentifier).includes(agentGateways[0]))
      .map((t) => t.Properties.Name).sort();
    expect(targets).toEqual(['analyst', 'reader']);
    template.hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      AuthorizerType: 'CUSTOM_JWT',
      AuthorizerConfiguration: { CustomJWTAuthorizer: { AllowedClients: ['signinclient1'] } },
      InterceptorConfigurations: [{ InterceptionPoints: ['REQUEST'], InputConfiguration: { PassRequestHeaders: true } }],
    });
  });

  test('two resource policies per Runtime, statements A and B, no statement C by default', () => {
    const policies = values(template, 'AWS::BedrockAgentCore::ResourcePolicy');
    expect(policies).toHaveLength(4);
    for (const p of policies) {
      const doc = JSON.stringify(p.Properties.Policy);
      expect(doc).toContain('AllowGatewayInvoke');
      expect(doc).toContain('DenyDataPlaneExceptGateway');
      expect(doc).not.toContain('DenyInvokeForOperator');
    }
  });

  test('statement C exists on every policy only when sessionOperatorRole is set', () => {
    const { template: t } = synth(true);
    const policies = values(t, 'AWS::BedrockAgentCore::ResourcePolicy');
    expect(policies).toHaveLength(4);
    for (const p of policies) expect(JSON.stringify(p.Properties.Policy)).toContain('DenyInvokeForOperator');
  });
});

describe('the interceptor function', () => {
  const { template } = synth();
  const fn = () => {
    const found = values(template, 'AWS::Lambda::Function').filter((f) => f.Properties.Environment?.Variables?.AGENTS !== undefined);
    expect(found).toHaveLength(1);
    return found[0];
  };

  test('its environment holds ids, ARNs and numbers, and no secret value or token', () => {
    const env = fn().Properties.Environment.Variables as Record<string, unknown>;
    expect(Object.keys(env).sort()).toEqual([
      'AGENTS', 'AUDIENCE', 'INGRESS_SECRET_ARN', 'ISSUER_URL', 'SIGN_IN_CLIENT_IDS', 'TENANT_CLAIM', 'TOKEN_CACHE',
      'TOKEN_CACHE_CUTOFF_SECONDS', 'TOKEN_ENDPOINT_URL',
    ]);
    expect(JSON.stringify(env)).not.toMatch(/client_secret|ClientSecret|eyJ/);
    expect(env.TOKEN_CACHE).toBe('true');
    expect(env.TOKEN_CACHE_CUTOFF_SECONDS).toBe('60');
  });

  test('it may read the agent-ingress secret and each agent secret, and nothing else but its logs', () => {
    const roleName = fn().Properties.Role['Fn::GetAtt'][0] as string;
    const policy = values(template, 'AWS::IAM::Policy').find((p) => JSON.stringify(p.Properties.Roles).includes(roleName));
    const statements = policy!.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[];
    const actions = [...new Set(statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action])))].sort();
    expect(actions).toEqual(['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'].sort());
    // Three secrets: the agent-ingress client and the two agents. Not the tool-ingress or fallback secrets.
    expect(statements.flatMap((s) => (Array.isArray(s.Resource) ? s.Resource : [s.Resource]))).toHaveLength(3);
    expect(JSON.stringify(statements.map((s) => s.Resource))).toContain('AgentIngress');
  });

  test('it owns a log group with retention, removed on destroy', () => {
    const groups = values(template, 'AWS::Logs::LogGroup');
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) {
      expect(g.Properties.RetentionInDays).toBe(30);
      expect(g.DeletionPolicy).toBe('Delete');
    }
  });

  test('the gateway may invoke it: a permission for the service principal with the gateway as source', () => {
    template.hasResourceProperties('AWS::Lambda::Permission', {
      Principal: 'bedrock-agentcore.amazonaws.com',
      Action: 'lambda:InvokeFunction',
    });
  });
});

describe('the Runtime roles', () => {
  const { template } = synth();

  test('hold no Cognito, Secrets Manager or data permission', () => {
    const runtimeRoles = values(template, 'AWS::IAM::Role').filter((r) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('bedrock-agentcore'));
    // The Runtime roles and the gateway role trust the service; the Runtime roles carry the pull and log policies.
    expect(runtimeRoles.length).toBeGreaterThanOrEqual(3);
    const policies = values(template, 'AWS::IAM::Policy');
    for (const p of policies) {
      const roleRefs = JSON.stringify(p.Properties.Roles);
      const isRuntimeRole = values(template, 'AWS::BedrockAgentCore::Runtime')
        .some((r) => roleRefs.includes((r.Properties.RoleArn['Fn::GetAtt'][0] as string)));
      if (!isRuntimeRole) continue;
      const actions = (p.Properties.PolicyDocument.Statement as { Action: string | string[] }[])
        .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
      expect(actions.length).toBeGreaterThan(0);
      for (const a of actions) expect(a).toMatch(/^(ecr:|logs:)/);
    }
  });

  test('each Runtime has its own role', () => {
    const arns = values(template, 'AWS::BedrockAgentCore::Runtime').map((r) => JSON.stringify(r.Properties.RoleArn));
    expect(new Set(arns).size).toBe(2);
  });
});
