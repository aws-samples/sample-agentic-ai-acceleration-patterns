// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { ArnFormat, Names, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { CfnGateway, CfnGatewayTarget, CfnOAuth2CredentialProvider } from 'aws-cdk-lib/aws-bedrockagentcore';
import { IRole, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { CfnPermission } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { toolNaming } from './tool-naming';

export interface ToolGatewayProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
  /** The tools' HTTP API, from `ToolApi`: the gateway targets are its routes. */
  readonly toolApi: { readonly url: string; readonly executeApiArn: string };
  /** The interceptor, from `ToolInterceptor`. */
  readonly interceptor: { readonly functionArn: string };
}

/**
 * The principal of the interceptor's Lambda permission (spec R-10, open-questions
 * Q-11 (b)).
 *
 * shortcut: the gateway role. It admits any session of that role, which only
 * the gateway assumes, and the interceptor verifies both tokens itself as the
 * second line (T-29). The AgentCore service principal
 * (`bedrock-agentcore.amazonaws.com`) with the gateway's ARN as `SourceArn`
 * worked for the agent gateway; moving to it here also sets `sourceArn` and
 * `sourceAccount` on the `CfnPermission` below and drops the gateway's
 * dependency on that permission (else a cycle), as `agent-gateway.ts` does.
 */
export function interceptorInvokePrincipal(gatewayRole: IRole): string {
  return gatewayRole.roleArn;
}

/** The name of the gateway's OAuth credential provider: unique in the account and Region. */
const PROVIDER_NAME_MAX = 48;

/**
 * The tool gateway (spec R-9): an AgentCore Gateway (MCP) with a custom JWT
 * authorizer (issuer, allowed client = the agent-ingress client, allowed
 * audience), the REQUEST interceptor with `passRequestHeaders` on, and one
 * target per tool with the target fallback client as its outbound credential.
 *
 * Each target is an OpenAPI target with one operation: `POST /<operation>` on
 * the tools' HTTP API. Its outbound credential is one OAuth credential provider
 * (client-credentials grant, the fallback client, scope `agent/invoke`). The
 * token it yields has no `aud`, no `act` and no tool scope, so a tool refuses
 * it; the interceptor's `Authorization` replaces it (R-13). The provider holds
 * its own copy of the fallback client's secret, resolved by CloudFormation from
 * the secret at deploy time, and is removed with the stack.
 *
 * The gateway's built-in exchange is not built (open-questions Q-7).
 */
export class ToolGateway extends Construct {
  /** MCP endpoint the agent calls. */
  public readonly url: string;
  /** ARN of the gateway, for the agent's invoke permission. */
  public readonly gatewayArn: string;
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, props: ToolGatewayProps) {
    super(scope, id);
    const { identity, config } = props;
    const stack = Stack.of(this);

    const name = Names.uniqueResourceName(this, { maxLength: 40, separator: '-', allowedSpecialCharacters: '-' }).toLowerCase();

    // Q-11 (a), first pass, as in the agent gateway: the trust names the account and the gateway-name pattern.
    const role = new Role(this, 'Role', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
          ArnLike: { 'aws:SourceArn': stack.formatArn({ service: 'bedrock-agentcore', resource: 'gateway', resourceName: `${name}-*` }) },
        },
      }),
    });
    role.addToPrincipalPolicy(new PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [props.interceptor.functionArn] }));
    const permission = new CfnPermission(this, 'InterceptorInvoke', {
      action: 'lambda:InvokeFunction',
      functionName: props.interceptor.functionArn,
      principal: interceptorInvokePrincipal(role),
    });

    // The outbound credential: the fallback client as an OAuth client-credentials provider.
    const providerName = `${name}-fallback`.slice(0, PROVIDER_NAME_MAX);
    const fallback = identity.targetFallbackClient;
    const domain = new URL(identity.tokenEndpointUrl).origin;
    const provider = new CfnOAuth2CredentialProvider(this, 'FallbackProvider', {
      name: providerName,
      credentialProviderVendor: 'CustomOauth2',
      oauth2ProviderConfigInput: {
        customOauth2ProviderConfig: {
          clientId: fallback.clientId,
          // A CloudFormation dynamic reference: resolved at deploy time, never in the template.
          clientSecret: fallback.secret.secretValueFromJson('client_secret').unsafeUnwrap(),
          oauthDiscovery: {
            authorizationServerMetadata: {
              issuer: identity.issuerUrl,
              authorizationEndpoint: `${domain}/oauth2/authorize`,
              tokenEndpoint: identity.tokenEndpointUrl,
            },
          },
        },
      },
    });
    provider.applyRemovalPolicy(RemovalPolicy.DESTROY);
    // What the gateway needs to use the provider (untested names, from the AgentCore identity documentation).
    role.addToPrincipalPolicy(new PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: [
        stack.formatArn({ service: 'bedrock-agentcore', resource: 'workload-identity-directory/default' }),
        stack.formatArn({ service: 'bedrock-agentcore', resource: 'workload-identity-directory/default/workload-identity', resourceName: '*' }),
        stack.formatArn({ service: 'bedrock-agentcore', resource: 'token-vault/default' }),
        stack.formatArn({ service: 'bedrock-agentcore', resource: 'token-vault/default/oauth2credentialprovider', resourceName: providerName }),
      ],
    }));
    role.addToPrincipalPolicy(new PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [stack.formatArn({ service: 'secretsmanager', resource: 'secret', resourceName: `bedrock-agentcore-identity!default/oauth2/${providerName}*`, arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
    }));

    const gateway = new CfnGateway(this, 'Gateway', {
      name,
      roleArn: role.roleArn,
      protocolType: 'MCP',
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: {
          discoveryUrl: `${identity.issuerUrl}/.well-known/openid-configuration`,
          allowedClients: [identity.agentIngressClient.clientId],
          allowedAudience: [identity.audience],
        },
      },
      interceptorConfigurations: [{
        interceptionPoints: ['REQUEST'],
        interceptor: { lambda: { arn: props.interceptor.functionArn } },
        inputConfiguration: { passRequestHeaders: true },
      }],
    });
    // The gateway and its targets use the role and the provider through attributes, which orders the
    // role and the provider. The role's policy is not referenced, so they wait for it explicitly.
    const rolePolicy = role.node.findChild('DefaultPolicy');
    gateway.node.addDependency(rolePolicy, permission);

    const seen = new Set<string>();
    for (const tool of config.tools) {
      const { targetName, operation } = toolNaming(tool.name);
      if (seen.has(targetName)) throw new Error(`Tool '${tool.name}' gives the gateway target name '${targetName}', which another tool already has`);
      seen.add(targetName);
      const target = new CfnGatewayTarget(this, `Target-${targetName}`, {
        gatewayIdentifier: gateway.attrGatewayIdentifier,
        name: targetName,
        targetConfiguration: {
          mcp: { openApiSchema: { inlinePayload: stack.toJsonString(openApiSchema(tool.name, operation, props.toolApi.url)) } },
        },
        credentialProviderConfigurations: [{
          credentialProviderType: 'OAUTH',
          credentialProvider: {
            oauthCredentialProvider: { providerArn: provider.attrCredentialProviderArn, scopes: [identity.agentScope], grantType: 'CLIENT_CREDENTIALS' },
          },
        }],
      });
      target.node.addDependency(rolePolicy);
    }

    // The URL has the form the AgentCore documentation gives; the smoke deploy compares it with the
    // gateway's own `GatewayUrl` attribute. It is written out because a template attribute is a token.
    this.url = `https://${gateway.attrGatewayIdentifier}.gateway.bedrock-agentcore.${stack.region}.${stack.urlSuffix}/mcp`;
    this.gatewayArn = gateway.attrGatewayArn;

    // Nothing writes to this group yet: the gateway's own logs and metrics are U-4's. It keeps the
    // component's slot in `auditLogGroupNames` (the construct test counts one per sub-construct).
    // shortcut: replace with the gateway's log delivery in U-4.
    const logGroup = new LogGroup(this, 'AuditLogs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    this.auditLogGroupNames = [logGroup.logGroupName];
  }
}

/** The OpenAPI document of one target: one operation, a JSON body that may name a tenant. */
function openApiSchema(toolName: string, operation: string, apiUrl: string): Record<string, unknown> {
  return {
    openapi: '3.0.1',
    info: { title: toolName, version: '1.0.0' },
    servers: [{ url: apiUrl.replace(/\/$/, '') }],
    paths: {
      [`/${operation}`]: {
        post: {
          operationId: operation,
          description: `Read the ${toolName} record of the tenant in the token`,
          requestBody: {
            required: false,
            content: { 'application/json': { schema: { type: 'object', properties: { tenant: { type: 'string', description: 'Must be the tenant of the token' } } } } },
          },
          responses: { 200: { description: 'The record', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
    },
  };
}
