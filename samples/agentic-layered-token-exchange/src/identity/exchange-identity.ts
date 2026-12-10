// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Duration, Names, RemovalPolicy, SecretValue, Stack, Validations } from 'aws-cdk-lib';
import { CfnUserPoolClient, ResourceServerScope, UserPoolResourceServer } from 'aws-cdk-lib/aws-cognito';
import { ISecret, Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { ConsumedUserPool, ResolvedConfig } from '../props';
import { AGENT_RESOURCE_SERVER, AGENT_SCOPE, AGENT_SCOPE_NAME } from '../shared/types';

/** An app client and the secret that holds its credentials. */
export interface ClientWithSecret {
  readonly clientId: string;
  /** Secrets Manager secret holding a `ClientSecretDocument` (`client_id`, `client_secret`). */
  readonly secret: ISecret;
}

/** One agent: its own client (the actor) and the hop-1 scopes it needs. */
export interface AgentIdentity extends ClientWithSecret {
  readonly name: string;
  /** Full scope names (`tools/reports.read`), one per tool the agent may use. */
  readonly scopes: readonly string[];
}

/**
 * What the identity wiring gives the components that follow (spec R-2 to R-5,
 * R-13). Plain data and secrets: a component's tests build one by hand and
 * need no user pool.
 */
export interface ExchangeIdentityOutputs {
  readonly userPoolId: string;
  /** The pool's issuer URL, `https://cognito-idp.<region>.amazonaws.com/<pool id>`. */
  readonly issuerUrl: string;
  /** `https://<managed login domain>/oauth2/token`. */
  readonly tokenEndpointUrl: string;
  /** The shared audience, the identifier of the tools resource server. */
  readonly audience: string;
  readonly tenantClaim: string;
  /** Full scope of each tool, by tool name: `{ reports_read: 'tools/reports.read' }`. */
  readonly toolScopes: Readonly<Record<string, string>>;
  /** The agents' scope, `agent/invoke`. */
  readonly agentScope: string;
  /** Client of the agent interceptor (R-4): delegation-only exchange, every tool scope. */
  readonly agentIngressClient: ClientWithSecret;
  /** Client of the tool interceptor (R-5): delegation-only exchange, every tool scope. Its id is the `client_id` of every tool token. */
  readonly toolIngressClient: ClientWithSecret;
  /** Client the gateway presents to each target until the interceptor replaces it (R-13). */
  readonly targetFallbackClient: ClientWithSecret;
  /** One client per declared agent (R-3), by agent name. */
  readonly agents: Readonly<Record<string, AgentIdentity>>;
  /** Validity of the exchanging clients' access tokens. */
  readonly accessTokenValidity: Duration;
}

export interface ExchangeIdentityProps {
  readonly userPool: ConsumedUserPool;
  readonly config: ResolvedConfig;
}

/**
 * The OAuth code flow needs a callback URL to be enabled. The client takes part
 * in the exchange through that flow and no sign-in page is built for it; nothing
 * enforces that no one uses it, and redeeming a code needs the client secret
 * (ADR-0014).
 */
const CALLBACK_URL = 'https://example.com/callback';
/** The agents' own tokens live 5 minutes, the shortest Cognito allows (spec R-3). */
const AGENT_TOKEN_VALIDITY = Duration.minutes(5);

/**
 * The resources the sample adds to the consumed pool (ADR-0003): two resource servers,
 * four kinds of app client and one Secrets Manager secret per client. It never
 * changes the pool's trigger, attributes, users or existing clients, and never
 * creates the managed login domain.
 */
export class ExchangeIdentity extends Construct implements ExchangeIdentityOutputs {
  public readonly userPoolId: string;
  public readonly issuerUrl: string;
  public readonly tokenEndpointUrl: string;
  public readonly audience: string;
  public readonly tenantClaim: string;
  public readonly toolScopes: Readonly<Record<string, string>>;
  public readonly agentScope = AGENT_SCOPE;
  public readonly agentIngressClient: ClientWithSecret;
  public readonly toolIngressClient: ClientWithSecret;
  public readonly targetFallbackClient: ClientWithSecret;
  public readonly agents: Readonly<Record<string, AgentIdentity>>;
  public readonly accessTokenValidity: Duration;

  public constructor(scope: Construct, id: string, props: ExchangeIdentityProps) {
    super(scope, id);
    const { config } = props;
    const pool = props.userPool.pool;
    const stack = Stack.of(this);

    this.userPoolId = pool.userPoolId;
    this.issuerUrl = `https://cognito-idp.${stack.region}.${stack.urlSuffix}/${pool.userPoolId}`;
    this.tokenEndpointUrl = `https://${props.userPool.managedLoginDomain}/oauth2/token`;
    this.audience = config.audience;
    this.tenantClaim = config.tenantClaim;
    this.accessTokenValidity = config.accessTokenValidity;

    // Names carry the deployment's unique prefix so two deployments on one pool do not collide.
    const prefix = Names.uniqueResourceName(this, { maxLength: 80, separator: '-' });

    // R-2: the two resource servers. A tool's scope is `<audience>/<scope>`.
    const toolsServer = new UserPoolResourceServer(this, 'ToolsResourceServer', {
      userPool: pool,
      identifier: config.audience,
      userPoolResourceServerName: `${prefix}-tools`,
      scopes: config.tools.map((t) => new ResourceServerScope({ scopeName: t.scope, scopeDescription: `Call the ${t.name} tool` })),
    });
    const agentServer = new UserPoolResourceServer(this, 'AgentResourceServer', {
      userPool: pool,
      identifier: AGENT_RESOURCE_SERVER,
      userPoolResourceServerName: `${prefix}-agent`,
      scopes: [new ResourceServerScope({ scopeName: AGENT_SCOPE_NAME, scopeDescription: 'Be an agent: get the actor token' })],
    });

    this.toolScopes = Object.fromEntries(config.tools.map((t) => [t.name, `${config.audience}/${t.scope}`]));
    const allToolScopes = Object.values(this.toolScopes);

    // R-4 and R-5: delegation-only exchanging clients. Cognito has no L2 flag for the
    // exchange flows, so these are L1. The construct exposes no prop to add the
    // impersonation flag (ADR-0014).
    const exchanging = (kind: 'agent-ingress' | 'tool-ingress', logicalId: string): ClientWithSecret => {
      const client = new CfnUserPoolClient(this, `${logicalId}Client`, {
        userPoolId: pool.userPoolId,
        clientName: `${prefix}-${kind}`,
        generateSecret: true,
        explicitAuthFlows: ['ALLOW_TOKEN_EXCHANGE_DELEGATION'],
        allowedOAuthFlowsUserPoolClient: true,
        allowedOAuthFlows: ['code'],
        allowedOAuthScopes: allToolScopes,
        supportedIdentityProviders: ['COGNITO'],
        callbackUrLs: [CALLBACK_URL],
        accessTokenValidity: config.accessTokenValidity.toMinutes(),
        idTokenValidity: config.accessTokenValidity.toMinutes(),
        tokenValidityUnits: { accessToken: 'minutes', idToken: 'minutes' },
      });
      client.node.addDependency(toolsServer);
      // The CloudFormation spec bundled with this CDK version does not list the
      // token-exchange flows yet; the Cognito API accepts them (spike S-2).
      Validations.of(client).acknowledge({
        id: 'CloudFormation-Validate::W3030',
        reason: 'ALLOW_TOKEN_EXCHANGE_DELEGATION is accepted by Cognito but missing from the bundled CloudFormation spec (spike S-2).',
      });
      return this.withSecret(logicalId, client);
    };
    this.agentIngressClient = exchanging('agent-ingress', 'AgentIngress');
    this.toolIngressClient = exchanging('tool-ingress', 'ToolIngress');

    // R-3 and R-13: client-credentials clients that hold only the agent scope.
    const credentialsClient = (name: string, logicalId: string): ClientWithSecret => {
      const client = new CfnUserPoolClient(this, `${logicalId}Client`, {
        userPoolId: pool.userPoolId,
        clientName: name,
        generateSecret: true,
        explicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'],
        allowedOAuthFlowsUserPoolClient: true,
        allowedOAuthFlows: ['client_credentials'],
        allowedOAuthScopes: [AGENT_SCOPE],
        supportedIdentityProviders: ['COGNITO'],
        accessTokenValidity: AGENT_TOKEN_VALIDITY.toMinutes(),
        tokenValidityUnits: { accessToken: 'minutes' },
      });
      client.node.addDependency(agentServer);
      return this.withSecret(logicalId, client);
    };
    this.targetFallbackClient = credentialsClient(`${prefix}-target-fallback`, 'TargetFallback');

    const agents: Record<string, AgentIdentity> = {};
    for (const agent of config.agents) {
      const logicalId = `Agent${agent.name.replace(/(^|-)([a-z0-9])/g, (_m, _d, c: string) => c.toUpperCase())}`;
      const client = credentialsClient(`${prefix}-agent-${agent.name}`, logicalId);
      agents[agent.name] = { ...client, name: agent.name, scopes: agent.tools.map((t) => this.toolScopes[t]) };
    }
    this.agents = agents;
  }

  /**
   * One secret per client, holding `{ client_id, client_secret }` (spec §4).
   * The secret value reaches Secrets Manager inside CloudFormation and appears
   * in no template as plain text, no environment variable and no log. The name
   * is generated, so a destroy that leaves the secret in its deletion window
   * does not block the next deploy; components read it by ARN.
   */
  private withSecret(logicalId: string, client: CfnUserPoolClient): ClientWithSecret {
    const secret = new Secret(this, `${logicalId}Secret`, {
      description: 'Client credentials of an app client of the agentic layered token exchange sample',
      secretObjectValue: {
        client_id: SecretValue.unsafePlainText(client.ref),
        client_secret: SecretValue.resourceAttribute(client.attrClientSecret),
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    Validations.of(secret).acknowledge({
      id: 'AwsSolutions-SMG4',
      reason: 'The secret holds the secret of a Cognito app client, which Secrets Manager cannot rotate: a rotation Lambda would have to create a new app client and update every reader. Rotation is a redeploy of the client. What it still allows: a leaked client secret stays valid until the client is replaced; it is readable only by the one role that needs it (threat-model T-8, T-19).',
    });
    return { clientId: client.ref, secret };
  }
}
