// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { ArnFormat, Names, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { CfnGateway, CfnGatewayTarget, CfnOAuth2CredentialProvider } from 'aws-cdk-lib/aws-bedrockagentcore';
import { IRole, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { CfnPermission } from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { ExchangeIdentityOutputs } from '../identity/exchange-identity';
import { ResolvedConfig } from '../props';
import { toolNaming } from './tool-naming';
import { acknowledgeGranularFinding, nagFindingResource } from '../shared/nag';

export interface ToolGatewayProps {
  readonly identity: ExchangeIdentityOutputs;
  readonly config: ResolvedConfig;
  /** The tools' HTTP API, from `ToolApi`: the gateway targets are its routes. */
  readonly toolApi: { readonly url: string; readonly executeApiArn: string };
  /** The interceptor, from `ToolInterceptor`. */
  readonly interceptor: { readonly functionArn: string };
}

/**
 * The principal of the interceptor's Lambda permission (spec R-10).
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
 * The gateway's built-in exchange is not built ([ADR-0011](../../adr/0011-run-the-tool-ingress-exchange-in-a-gateway-interceptor.md)).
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

    // As in the agent gateway: the trust names the account and the gateway-name pattern.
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
    const workloadIdentityArns = stack.formatArn({ service: 'bedrock-agentcore', resource: 'workload-identity-directory/default/workload-identity', resourceName: '*' });
    const providerSecretArn = stack.formatArn({ service: 'secretsmanager', resource: 'secret', resourceName: `bedrock-agentcore-identity!default/oauth2/${providerName}*`, arnFormat: ArnFormat.COLON_RESOURCE_NAME });
    acknowledgeGranularFinding(
      role,
      `AwsSolutions-IAM5[Resource::${nagFindingResource(this, workloadIdentityArns)}]`,
      'The workload identity the gateway creates for itself has an id the service assigns, so it is not known at deploy time. This still allows the gateway role to get an access token for any workload identity in the default directory of this account, not only its own. Accepted: the role is assumable only by the AgentCore service for a gateway of this account whose name starts with this stack\'s prefix. The policy does not bind these two actions to the credential provider named beside them, and no test shows whether the service does, so assume the role can fetch workload tokens for any identity in that directory (threat-model T-24).',
    );
    acknowledgeGranularFinding(
      role,
      `AwsSolutions-IAM5[Resource::${nagFindingResource(this, providerSecretArn)}]`,
      'Secrets Manager appends a random six-character suffix to a secret ARN, so the ARN cannot be written without a trailing wildcard. This still allows reading any secret in the account whose name starts with bedrock-agentcore-identity!default/oauth2/ and this provider\'s unique name; the provider name carries a hash of the construct path, so in practice it matches only the provider\'s own secret, which holds the fallback client\'s secret and nothing a tool accepts (threat-model T-8, T-21).',
    );
    role.addToPrincipalPolicy(new PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: [
        stack.formatArn({ service: 'bedrock-agentcore', resource: 'workload-identity-directory/default' }),
        workloadIdentityArns,
        stack.formatArn({ service: 'bedrock-agentcore', resource: 'token-vault/default' }),
        stack.formatArn({ service: 'bedrock-agentcore', resource: 'token-vault/default/oauth2credentialprovider', resourceName: providerName }),
      ],
    }));
    role.addToPrincipalPolicy(new PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [providerSecretArn],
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

    // The gateway writes no log group of its own (no request or header logging, T-22), so it owns none.
    this.auditLogGroupNames = [];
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
