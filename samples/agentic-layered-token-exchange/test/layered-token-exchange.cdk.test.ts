// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Duration } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { LayeredTokenExchange } from '../src';
import { makeStack } from './helpers';

function synth(override: Record<string, unknown> = {}) {
  const { stack, props } = makeStack();
  const tx = new LayeredTokenExchange(stack, 'Tx', { ...props, ...override });
  return { stack, tx, template: Template.fromStack(stack) };
}

const clientsByName = (template: Template) =>
  Object.values(template.findResources('AWS::Cognito::UserPoolClient')).map((r) => r.Properties as Record<string, any>);

describe('resource servers', () => {
  const { template } = synth();

  test('two: tools with one scope per tool, and agent with invoke', () => {
    template.resourceCountIs('AWS::Cognito::UserPoolResourceServer', 2);
    template.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', {
      Identifier: 'tools',
      Scopes: [
        Match.objectLike({ ScopeName: 'reports.read' }),
        Match.objectLike({ ScopeName: 'billing.read' }),
      ],
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', {
      Identifier: 'agent',
      Scopes: [Match.objectLike({ ScopeName: 'invoke' })],
    });
  });

  test('a custom audience is the identifier and the scope prefix', () => {
    const { template: t } = synth({ audience: 'tools-v2' });
    t.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', { Identifier: 'tools-v2' });
    const scopes = clientsByName(t).flatMap((c) => c.AllowedOAuthScopes as string[]);
    expect(scopes).toContain('tools-v2/reports.read');
  });
});

describe('the four client kinds', () => {
  const { template } = synth();
  const clients = clientsByName(template);
  const exchanging = clients.filter((c) => c.ExplicitAuthFlows?.includes('ALLOW_TOKEN_EXCHANGE_DELEGATION'));
  const credentials = clients.filter((c) => c.AllowedOAuthFlows?.includes('client_credentials'));

  test('two agents plus ingress, tool ingress and fallback make five clients', () => {
    expect(clients).toHaveLength(5);
    expect(exchanging).toHaveLength(2);
    expect(credentials).toHaveLength(3);
  });

  test('every client has a secret', () => {
    expect(clients.every((c) => c.GenerateSecret === true)).toBe(true);
  });

  test('exchanging clients are delegation-only with every tool scope and no agent scope', () => {
    for (const c of exchanging) {
      expect(c.ExplicitAuthFlows).toEqual(['ALLOW_TOKEN_EXCHANGE_DELEGATION']);
      expect(JSON.stringify(c.ExplicitAuthFlows)).not.toContain('IMPERSONATION');
      expect([...c.AllowedOAuthScopes].sort()).toEqual(['tools/billing.read', 'tools/reports.read']);
      expect(c.AccessTokenValidity).toBe(5);
      expect(c.TokenValidityUnits.AccessToken).toBe('minutes');
    }
  });

  test('client-credentials clients hold agent/invoke only, no exchange flag, 5 minute tokens', () => {
    for (const c of credentials) {
      expect(c.AllowedOAuthScopes).toEqual(['agent/invoke']);
      expect(c.ExplicitAuthFlows).toEqual(['ALLOW_REFRESH_TOKEN_AUTH']);
      expect(c.AccessTokenValidity).toBe(5);
    }
  });

  test('the exchanging clients follow accessTokenValidity', () => {
    const { template: t } = synth({ accessTokenValidity: Duration.minutes(15) });
    const ex = clientsByName(t).filter((c) => c.ExplicitAuthFlows?.includes('ALLOW_TOKEN_EXCHANGE_DELEGATION'));
    expect(ex.map((c) => c.AccessTokenValidity)).toEqual([15, 15]);
  });

  test('clients wait for their resource servers', () => {
    const resources = template.findResources('AWS::Cognito::UserPoolClient');
    for (const r of Object.values(resources)) expect((r as any).DependsOn?.length).toBeGreaterThan(0);
  });
});

describe('secrets', () => {
  const { template } = synth();

  test('one per client, deleted with the stack', () => {
    template.resourceCountIs('AWS::SecretsManager::Secret', 5);
    for (const r of Object.values(template.findResources('AWS::SecretsManager::Secret'))) {
      expect(r.DeletionPolicy).toBe('Delete');
    }
  });

  test('the secret value is a reference to the client, never plain text', () => {
    const secrets = Object.values(template.findResources('AWS::SecretsManager::Secret'));
    for (const s of secrets) {
      const text = JSON.stringify(s.Properties.SecretString);
      expect(text).toContain('client_id');
      expect(text).toContain('client_secret');
      expect(text).toContain('Fn::GetAtt');
    }
  });

  test('no Lambda environment holds a secret or a token', () => {
    const fns = Object.values(template.findResources('AWS::Lambda::Function'));
    expect(JSON.stringify(fns)).not.toMatch(/ClientSecret|client_secret/);
  });
});

describe('the stub sub-constructs synthesise', () => {
  const { tx, template } = synth();

  test('each owns one audit log group with retention, removed on destroy', () => {
    // Agent interceptor, tool interceptor, tool API access log, and the log drain's and the Runtime log cleanup's own (never written).
    template.resourceCountIs('AWS::Logs::LogGroup', 5);
    template.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
    for (const r of Object.values(template.findResources('AWS::Logs::LogGroup'))) expect(r.DeletionPolicy).toBe('Delete');
  });

  test('the construct exposes the read-only properties of spec §6.4', () => {
    expect(tx.agentGatewayUrl).toBeDefined();
    // One agent gateway (no protocol type) and one tool gateway (MCP).
    expect(Object.keys(template.findResources('AWS::BedrockAgentCore::Gateway', { Properties: { ProtocolType: Match.absent() } }))).toHaveLength(1);
    expect(Object.keys(template.findResources('AWS::BedrockAgentCore::Gateway', { Properties: { ProtocolType: 'MCP' } }))).toHaveLength(1);
    expect(tx.toolGatewayUrl).toMatch(/^https:\/\//);
    expect(tx.agentIngressClientId).toBeDefined();
    expect(tx.toolIngressClientId).toBeDefined();
    expect(tx.auditLogGroupNames).toHaveLength(3);
  });

  test('the construct writes no output and no parameter of its own', () => {
    expect(template.toJSON().Outputs).toBeUndefined();
    template.resourceCountIs('AWS::SSM::Parameter', 0);
  });
});

describe('the consumed pool is left as found', () => {
  test('the construct adds no pool, no domain and no trigger', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::Cognito::UserPoolDomain', 0);
    template.resourceCountIs('AWS::Cognito::UserPool', 1); // only the test stack's own pool
  });
});
