// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { DemoToolFunction, LayeredTokenExchange } from '../../src';
import { interceptorInvokePrincipal } from '../../src/tool-gateway/tool-gateway';
import { makeStack } from '../helpers';

function synth(override: Record<string, unknown> = {}) {
  const { stack, props } = makeStack();
  const tx = new LayeredTokenExchange(stack, 'Tx', { ...props, ...override });
  return { stack, tx, template: Template.fromStack(stack) };
}

const one = (template: Template, type: string, filter?: Record<string, unknown>) => {
  const found = Object.entries(template.findResources(type, filter));
  expect(found).toHaveLength(1);
  return { id: found[0][0], resource: found[0][1] as { Properties: Record<string, any>; DependsOn?: string[]; DeletionPolicy?: string } };
};
const all = (template: Template, type: string) => Object.entries(template.findResources(type)).map(([id, r]) => ({
  id, resource: r as { Properties: Record<string, any>; DependsOn?: string[]; DeletionPolicy?: string },
}));
const text = (value: unknown) => JSON.stringify(value);

describe('the tool gateway', () => {
  const { template } = synth();
  // The tool gateway is the MCP one (the agent gateway has no protocol type).
  const gateway = one(template, 'AWS::BedrockAgentCore::Gateway', { Properties: { ProtocolType: 'MCP' } });
  // The tool gateway's own targets (the agent gateway's targets are in the same template).
  const ownTargets = () => all(template, 'AWS::BedrockAgentCore::GatewayTarget').filter((t) => text(t.resource.Properties.GatewayIdentifier).includes(gateway.id));

  test('is an MCP gateway with a JWT authorizer for the agent-ingress client and the tools audience only', () => {
    const props = gateway.resource.Properties;
    expect(props.ProtocolType).toBe('MCP');
    expect(props.AuthorizerType).toBe('CUSTOM_JWT');
    const jwt = props.AuthorizerConfiguration.CustomJWTAuthorizer;
    expect(jwt.AllowedAudience).toEqual(['tools']);
    expect(jwt.AllowedClients).toHaveLength(1);
    expect(text(jwt.AllowedClients)).toContain('IdentityAgentIngressClient');
    // Not the sign-in clients, the tool-ingress client, the fallback client or an agent's client.
    expect(text(jwt.AllowedClients)).not.toMatch(/ToolIngress|TargetFallback|AgentAnalyst|AgentReader|signinclient1/);
    expect(text(jwt.DiscoveryUrl)).toContain('/.well-known/openid-configuration');
    expect(jwt.AllowedScopes).toBeUndefined();
  });

  test('has one REQUEST interceptor with the request headers passed on', () => {
    const configs = gateway.resource.Properties.InterceptorConfigurations;
    expect(configs).toHaveLength(1);
    expect(configs[0].InterceptionPoints).toEqual(['REQUEST']);
    expect(configs[0].InputConfiguration).toEqual({ PassRequestHeaders: true });
    expect(text(configs[0].Interceptor.Lambda.Arn)).toContain('InterceptorFunction');
  });

  test('the name is lower case and in the form the gateway role trusts', () => {
    const name = gateway.resource.Properties.Name as string;
    expect(name).toMatch(/^[0-9a-z]+(-[0-9a-z]+)*$/);
    expect(name.length).toBeLessThanOrEqual(40);
    const { resource: role } = all(template, 'AWS::IAM::Role').find((r) => text(r.resource.Properties.AssumeRolePolicyDocument).includes('bedrock-agentcore'))!;
    const statement = role.Properties.AssumeRolePolicyDocument.Statement[0];
    expect(statement.Principal).toEqual({ Service: 'bedrock-agentcore.amazonaws.com' });
    expect(statement.Condition.StringEquals['aws:SourceAccount']).toBeDefined();
    expect(text(statement.Condition.ArnLike['aws:SourceArn'])).toContain(`gateway/${name}-*`);
  });

  test('has one target per tool, each an OpenAPI target with one operation on the tools API', () => {
    const targets = ownTargets();
    expect(targets.map((t) => t.resource.Properties.Name).sort()).toEqual(['billing-read', 'reports-read']);
    for (const { resource } of targets) {
      const schema = text(resource.Properties.TargetConfiguration.Mcp.OpenApiSchema.InlinePayload);
      expect(schema).toContain('operationId');
      expect(schema).toContain('servers');
      expect(schema).toContain('ToolApi');
      expect(resource.Properties.MetadataConfiguration).toBeUndefined();
    }
    const reports = targets.find((t) => t.resource.Properties.Name === 'reports-read')!;
    const payload = text(reports.resource.Properties.TargetConfiguration.Mcp.OpenApiSchema.InlinePayload);
    expect(payload).toContain('/reports_read');
    expect(payload).not.toContain('/billing_read');
  });

  test('each target\'s outbound credential is the fallback client\'s OAuth provider with the agent scope, not the gateway role', () => {
    const targets = ownTargets();
    for (const { resource } of targets) {
      const configs = resource.Properties.CredentialProviderConfigurations;
      expect(configs).toHaveLength(1);
      expect(configs[0].CredentialProviderType).toBe('OAUTH');
      const oauth = configs[0].CredentialProvider.OauthCredentialProvider;
      expect(oauth.Scopes).toEqual(['agent/invoke']);
      expect(oauth.GrantType).toBe('CLIENT_CREDENTIALS');
      expect(text(oauth.ProviderArn)).toContain('FallbackProvider');
      expect(text(configs)).not.toContain('GATEWAY_IAM_ROLE');
    }
  });

  test('the OAuth provider holds the fallback client, its secret as a deploy-time reference and the pool\'s endpoints', () => {
    const provider = one(template, 'AWS::BedrockAgentCore::OAuth2CredentialProvider');
    const custom = provider.resource.Properties.Oauth2ProviderConfigInput.CustomOauth2ProviderConfig;
    expect(provider.resource.Properties.CredentialProviderVendor).toBe('CustomOauth2');
    expect(text(custom.ClientId)).toContain('TargetFallbackClient');
    expect(text(custom.ClientSecret)).toContain('{{resolve:secretsmanager:');
    expect(text(custom.ClientSecret)).toContain('TargetFallbackSecret');
    expect(text(custom.ClientSecret)).toContain('client_secret');
    const metadata = custom.OauthDiscovery.AuthorizationServerMetadata;
    expect(metadata.TokenEndpoint).toBe('https://example-prefix.auth.eu-central-1.amazoncognito.com/oauth2/token');
    expect(metadata.AuthorizationEndpoint).toBe('https://example-prefix.auth.eu-central-1.amazoncognito.com/oauth2/authorize');
    expect(text(metadata.Issuer)).toContain('cognito-idp');
    expect(provider.resource.DeletionPolicy).toBe('Delete');
  });

  test('the template holds no client secret value', () => {
    const json = text(template.toJSON());
    expect(json).not.toMatch(/client_secret"\s*:\s*"[A-Za-z0-9]/);
  });

  test('the gateway waits for its role\'s policy and the interceptor permission, a target for the policy, and each uses the role and provider through an attribute', () => {
    expect(text(gateway.resource.DependsOn)).toContain('ToolGatewayRoleDefaultPolicy');
    expect(text(gateway.resource.DependsOn)).toContain('InterceptorInvoke');
    expect(text(gateway.resource.Properties.RoleArn)).toContain('ToolGatewayRole');
    for (const { resource } of ownTargets()) {
      expect(text(resource.DependsOn)).toContain('ToolGatewayRoleDefaultPolicy');
      expect(text(resource.Properties.CredentialProviderConfigurations)).toContain('FallbackProvider');
      expect(text(resource.Properties.GatewayIdentifier)).toContain('ToolGateway');
    }
  });

  test('the interceptor\'s permission names the gateway role through one function', () => {
    const permission = all(template, 'AWS::Lambda::Permission').find((p) => p.resource.Properties.Principal !== 'apigateway.amazonaws.com')!;
    expect(permission.resource.Properties.Action).toBe('lambda:InvokeFunction');
    expect(text(permission.resource.Properties.FunctionName)).toContain('InterceptorFunction');
    expect(text(permission.resource.Properties.Principal)).toContain('ToolGatewayRole');
    expect(text(permission.resource.Properties.Principal)).toContain('Arn');
    const { stack } = makeStack();
    const role = new Role(stack, 'R', { assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com') });
    expect(interceptorInvokePrincipal(role)).toBe(role.roleArn);
  });

  test('the gateway role may invoke the interceptor and use the provider, and nothing on the tools or secrets of the clients', () => {
    const policies = all(template, 'AWS::IAM::Policy').filter((p) => text(p.resource.Properties.Roles).includes('ToolGatewayRole'));
    expect(policies).toHaveLength(1);
    const statements = policies[0].resource.Properties.PolicyDocument.Statement as { Action: string | string[] }[];
    const actions = statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action])).sort();
    expect(actions).toEqual([
      'bedrock-agentcore:GetResourceOauth2Token', 'bedrock-agentcore:GetWorkloadAccessToken', 'lambda:InvokeFunction', 'secretsmanager:GetSecretValue',
    ]);
    // The only secret the role reads is the provider's own copy, by name pattern, never one of the five client secrets.
    const secretStatement = statements.find((s) => s.Action === 'secretsmanager:GetSecretValue') as unknown as { Resource: unknown };
    expect(text(secretStatement.Resource)).toContain('bedrock-agentcore-identity!default/oauth2/');
  });

  test('exposes an https MCP url and an ARN to the rest of the construct', () => {
    const { tx } = synth();
    expect(tx.toolGatewayUrl).toMatch(/^https:\/\//);
    expect(tx.toolGatewayUrl).toContain('.gateway.bedrock-agentcore.');
    expect(tx.toolGatewayUrl.endsWith('/mcp')).toBe(true);
  });

  test('two tools that give one target name are refused', () => {
    const { stack, props } = makeStack();
    const fn = (id: string) => new LambdaFunction(stack, id, { runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code: Code.fromInline('x') });
    const tools = [
      { name: 'a_b', scope: 'a.read', target: fn('A') },
      { name: 'a-b', scope: 'b.read', target: fn('B') },
    ];
    expect(() => new LayeredTokenExchange(stack, 'Tx', { ...props, tools, agents: [{ name: 'x', tools: ['a_b'] }] })).toThrow(/target name 'a-b'/);
  });
});

describe('the tool interceptor function', () => {
  const { template } = synth();
  const fn = all(template, 'AWS::Lambda::Function').find((f) => text(f.resource.Properties.Environment ?? {}).includes('TOOL_SCOPES'))!;
  const env = fn.resource.Properties.Environment.Variables as Record<string, unknown>;

  test('runs Node.js 24 on arm64 with JSON logs, its own log group and a timeout above the token call\'s', () => {
    expect(fn.resource.Properties.Runtime).toBe('nodejs24.x');
    expect(fn.resource.Properties.Architectures).toEqual(['arm64']);
    expect(fn.resource.Properties.LoggingConfig.LogFormat).toBe('JSON');
    expect(fn.resource.Properties.Timeout).toBeGreaterThan(5);
    expect(text(fn.resource.Properties.LoggingConfig.LogGroup)).toContain('AuditLogs');
  });

  test('is told the pool, the endpoint, the audience, the clients and the tools, and holds no secret or token', () => {
    expect(text(env.ISSUER_URL)).toContain('cognito-idp');
    expect(text(env.TOKEN_ENDPOINT_URL)).toContain('/oauth2/token');
    expect(env.AUDIENCE).toBe('tools');
    expect(text(env.AGENT_INGRESS_CLIENT_ID)).toContain('IdentityAgentIngressClient');
    expect(text(env.AGENT_CLIENT_IDS)).toContain('AgentAnalystClient');
    expect(text(env.AGENT_CLIENT_IDS)).toContain('AgentReaderClient');
    expect(text(env.AGENT_CLIENT_IDS)).not.toMatch(/TargetFallback|IdentityAgentIngress|ToolIngress/);
    expect(text(env.TOOL_SCOPES)).toContain('reports-read___reports_read');
    expect(text(env.TOOL_SCOPES)).toContain('tools/billing.read');
    expect(env.TENANT_CLAIM).toBe('tenant_id');
    expect(env.TOKEN_CACHE).toBe('true');
    expect(env.TOKEN_CACHE_CUTOFF_SECONDS).toBe('60');
    expect(text(env.TOOL_INGRESS_SECRET_ARN)).toContain('ToolIngressSecret');
    expect(text(env)).not.toMatch(/client_secret|ClientSecret|eyJ/);
  });

  test('the cache props reach the function', () => {
    const { template: t } = synth({ tokenCache: false, tokenCacheCutoffSeconds: 120 });
    const f = all(t, 'AWS::Lambda::Function').find((x) => text(x.resource.Properties.Environment ?? {}).includes('TOOL_SCOPES'))!;
    expect(f.resource.Properties.Environment.Variables.TOKEN_CACHE).toBe('false');
    expect(f.resource.Properties.Environment.Variables.TOKEN_CACHE_CUTOFF_SECONDS).toBe('120');
  });

  test('may read the tool-ingress secret and no other', () => {
    const readers = all(template, 'AWS::IAM::Policy').filter((p) => text(p.resource.Properties.PolicyDocument).includes('secretsmanager:GetSecretValue'));
    // The agent side's interceptor (under AgentIngress) reads its own secrets; it is not the tool interceptor.
    const interceptorReaders = readers.filter((p) => !text(p.resource.Properties.Roles).includes('ToolGatewayRole') && !text(p.resource.Properties.Roles).includes('AgentIngress'));
    expect(interceptorReaders).toHaveLength(1);
    const resources = (interceptorReaders[0].resource.Properties.PolicyDocument.Statement as { Resource: unknown }[]).map((s) => text(s.Resource));
    expect(resources).toHaveLength(1);
    expect(resources[0]).toContain('ToolIngressSecret');
    expect(resources[0]).not.toMatch(/AgentIngressSecret|TargetFallbackSecret|AgentAnalystSecret|AgentReaderSecret/);
  });

  test('owns one audit log group with retention, removed on destroy', () => {
    const groups = all(template, 'AWS::Logs::LogGroup');
    expect(groups).toHaveLength(4);
    for (const g of groups) {
      expect(g.resource.Properties.RetentionInDays).toBe(30);
      expect((g.resource as unknown as { DeletionPolicy?: string }).DeletionPolicy).toBe('Delete');
    }
  });
});

describe('the tools API', () => {
  const { template } = synth();

  test('is an HTTP API with one POST route per tool, each behind the JWT authorizer, and no other route', () => {
    one(template, 'AWS::ApiGatewayV2::Api');
    const routes = all(template, 'AWS::ApiGatewayV2::Route');
    expect(routes.map((r) => r.resource.Properties.RouteKey).sort()).toEqual(['POST /billing_read', 'POST /reports_read']);
    for (const { resource } of routes) {
      expect(resource.Properties.AuthorizationType).toBe('JWT');
      expect(resource.Properties.AuthorizerId).toBeDefined();
    }
  });

  test('the authorizer takes the pool\'s issuer and the shared audience only, from the Authorization header', () => {
    const authorizer = one(template, 'AWS::ApiGatewayV2::Authorizer').resource.Properties;
    expect(authorizer.AuthorizerType).toBe('JWT');
    expect(authorizer.JwtConfiguration.Audience).toEqual(['tools']);
    expect(text(authorizer.JwtConfiguration.Issuer)).toContain('cognito-idp');
    expect(authorizer.IdentitySource).toEqual(['$request.header.Authorization']);
  });

  test('each route integrates the tool\'s own function', () => {
    const integrations = all(template, 'AWS::ApiGatewayV2::Integration');
    expect(integrations).toHaveLength(2);
    const targets = integrations.map((i) => text(i.resource.Properties.IntegrationUri));
    expect(targets.some((t) => t.includes('ReportsFn'))).toBe(true);
    expect(targets.some((t) => t.includes('BillingFn'))).toBe(true);
  });

  test('the tool functions are told their scope, the audience, the tenant claim and the tool-ingress client', () => {
    const reports = all(template, 'AWS::Lambda::Function').find((f) => f.id.startsWith('ReportsFn'))!;
    const vars = reports.resource.Properties.Environment.Variables as Record<string, unknown>;
    expect(vars.TOOL_NAME).toBe('reports_read');
    expect(vars.TOOL_SCOPE).toBe('tools/reports.read');
    expect(vars.TOOL_AUDIENCE).toBe('tools');
    expect(vars.TOOL_TENANT_CLAIM).toBe('tenant_id');
    expect(text(vars.TOOL_EXPECTED_CLIENT_ID)).toContain('IdentityToolIngressClient');
    const billing = all(template, 'AWS::Lambda::Function').find((f) => f.id.startsWith('BillingFn'))!;
    expect(billing.resource.Properties.Environment.Variables.TOOL_SCOPE).toBe('tools/billing.read');
  });

  test('a custom tenant claim and audience reach the tools and the authorizer', () => {
    const { template: t } = synth({ tenantClaim: 'org', audience: 'tools-v2' });
    const reports = all(t, 'AWS::Lambda::Function').find((f) => f.id.startsWith('ReportsFn'))!;
    expect(reports.resource.Properties.Environment.Variables.TOOL_TENANT_CLAIM).toBe('org');
    expect(reports.resource.Properties.Environment.Variables.TOOL_SCOPE).toBe('tools-v2/reports.read');
    expect(one(t, 'AWS::ApiGatewayV2::Authorizer').resource.Properties.JwtConfiguration.Audience).toEqual(['tools-v2']);
  });

  test('writes an access log with identifiers only, to its own log group', () => {
    const stage = one(template, 'AWS::ApiGatewayV2::Stage').resource.Properties;
    expect(text(stage.AccessLogSettings.DestinationArn)).toContain('AuditLogs');
    const format = JSON.parse(stage.AccessLogSettings.Format) as Record<string, string>;
    expect(Object.values(format).join(' ')).not.toMatch(/authorization|claims|token/i);
  });

  test('orders the stage, the log drain and the access log group so the group is deleted last', () => {
    const stage = one(template, 'AWS::ApiGatewayV2::Stage');
    const drain = one(template, 'AWS::CloudFormation::CustomResource');
    const group = all(template, 'AWS::Logs::LogGroup').find((g) => text(g.resource.Properties).length > 0 && g.id.includes('ToolApiAuditLogs'))!;
    expect(group).toBeDefined();
    expect(stage.resource.DependsOn).toContain(drain.id);
    expect(drain.resource.DependsOn).toContain(group.id);
    expect(drain.resource.Properties.DelaySeconds).toBe(90);
    expect(group.resource.Properties.RetentionInDays).toBe(30);
    expect(group.resource.DeletionPolicy).toBe('Delete');
  });

  test('the tool gateway owns no placeholder log group', () => {
    expect(all(template, 'AWS::Logs::LogGroup').filter((g) => g.id.includes('ToolGatewayAuditLogs'))).toHaveLength(0);
  });
});

describe('the demo tool functions', () => {
  test('bundle their own code, own a log group and are accepted as tools\' targets', () => {
    const { stack, props } = makeStack();
    const tools = [
      { name: 'reports_read', scope: 'reports.read', target: new DemoToolFunction(stack, 'DemoReports', { name: 'reports_read' }) },
      { name: 'billing_read', scope: 'billing.read', target: new DemoToolFunction(stack, 'DemoBilling', { name: 'billing_read' }) },
    ];
    new LayeredTokenExchange(stack, 'Tx', { ...props, tools });
    const template = Template.fromStack(stack);
    const demo = all(template, 'AWS::Lambda::Function').filter((f) => f.id.startsWith('Demo'));
    expect(demo).toHaveLength(2);
    for (const { resource } of demo) {
      expect(resource.Properties.Runtime).toBe('nodejs24.x');
      expect(resource.Properties.Handler).toBe('index.handler');
      expect(resource.Properties.LoggingConfig.LogGroup).toBeDefined();
    }
    const reports = demo.find((f) => f.id.startsWith('DemoReports'))!;
    expect(reports.resource.Properties.Environment.Variables).toMatchObject({ TOOL_NAME: 'reports_read', TOOL_SCOPE: 'tools/reports.read' });
    const groups = all(template, 'AWS::Logs::LogGroup').filter((g) => g.id.startsWith('Demo'));
    expect(groups).toHaveLength(2);
    for (const g of groups) expect(g.resource.Properties.RetentionInDays).toBe(30);
  });
});

describe('the synthesized template', () => {
  test('carries no annotation of the CDK or CloudFormation validation', () => {
    const { stack } = synth();
    expect(Annotations.fromStack(stack).findWarning('*', Match.anyValue())).toEqual([]);
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toEqual([]);
  });
});
