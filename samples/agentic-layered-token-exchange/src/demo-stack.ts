// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createHash } from 'node:crypto';
import { CfnOutput, Stack, StackProps, Token } from 'aws-cdk-lib';
import { CfnUserPoolDomain, UserPool } from 'aws-cdk-lib/aws-cognito';
import { IRole } from 'aws-cdk-lib/aws-iam';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { DemoToolFunction, LayeredTokenExchange } from './index';

/** Where `tenant-identity` publishes the pool and the sign-in client (its spec R-6). */
export const IDENTITY_PARAMETER_PREFIX = '/application-plane/shared/identity';

/** The one parameter the demo stack publishes (ADR-0009, specification §6.4). */
export const LAYERED_PARAMETER_NAME = '/application-plane/shared/token-exchange/layered';

/** The version of the parameter's JSON document. */
export const LAYERED_PARAMETER_VERSION = 1;

/**
 * The two demo tenants. A tenant-identity tenant id is a ULID (26 characters of
 * Crockford base32), so the demo names two fixed ids and the demo tools keep the
 * records of tenants `A` and `B` under them.
 */
export const DEMO_TENANT_IDS = { A: `${'0'.repeat(25)}A`, B: `${'0'.repeat(25)}B` } as const;

/** The demo's tools and agents. Scope names follow the tenant-identity catalogue pattern (`[a-z0-9-]`). */
export const DEMO_TOOL_SCOPES = { reports_read: 'reports-read', billing_read: 'billing-read' } as const;
export const DEMO_AGENTS = [
  { name: 'analyst', tools: ['reports_read'] },
  { name: 'auditor', tools: ['billing_read'] },
] as const;

export interface LayeredTokenExchangeDemoStackProps extends StackProps {
  /** Use these instead of the `tenant-identity` parameters (a unit test passes fixed ids). */
  readonly userPoolId?: string;
  readonly signInClientId?: string;
  /** Passed to the construct. The integration test sets it (step 19). */
  readonly sessionOperatorRole?: IRole;
  /** Passed to the construct. The integration test sets it (step 15). */
  readonly tokenCacheCutoffSeconds?: number;
}

/**
 * The demo stack (specification §6.4): the managed login domain, version 2, on
 * the pool of a `tenant-identity` `shared-pool` deployment, the construct with
 * two demo tools and two demo agents, and the one published parameter. Deploy it
 * with `scripts/demo.sh`, which also onboards the demo tenants and removes
 * everything on exit.
 *
 * The stack owns the login domain, so its destroy removes the domain and leaves
 * the pool as it was found (ADR-0003). The demo tools hold synthetic records of
 * the tenants {@link DEMO_TENANT_IDS}.
 */
export class LayeredTokenExchangeDemoStack extends Stack {
  public readonly exchange: LayeredTokenExchange;
  /** Host name of the managed login domain. */
  public readonly loginDomainHost: string;
  /** The producer's pool and its sign-in client (tokens at synth, values at deploy). */
  public readonly userPoolId: string;
  public readonly signInClientId: string;
  /** Log groups of the demo tools, which hold the `tool` audit lines. */
  public readonly toolLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, props: LayeredTokenExchangeDemoStackProps = {}) {
    super(scope, id, props);

    const poolId = props.userPoolId ?? StringParameter.valueForStringParameter(this, `${IDENTITY_PARAMETER_PREFIX}/userPoolId`);
    const clientId = props.signInClientId ?? StringParameter.valueForStringParameter(this, `${IDENTITY_PARAMETER_PREFIX}/appClientId`);

    this.userPoolId = poolId;
    this.signInClientId = clientId;

    // A prefix that is unique to this account and Region: the hash of both and of the construct path.
    // An environment-agnostic synth (the build) has no account or Region, so it hashes a fixed text.
    const where = Token.isUnresolved(this.account) || Token.isUnresolved(this.region) ? 'agnostic' : `${this.account}|${this.region}`;
    const prefix = `lte${createHash('sha256').update(`${where}|${this.node.addr}`).digest('hex').slice(0, 16)}`;
    const domain = new CfnUserPoolDomain(this, 'LoginDomain', { userPoolId: poolId, domain: prefix, managedLoginVersion: 2 });
    this.loginDomainHost = `${prefix}.auth.${this.region}.amazoncognito.com`;

    const tools: DemoToolFunction[] = [];
    const tool = (name: 'reports_read' | 'billing_read'): DemoToolFunction => {
      const fn = new DemoToolFunction(this, `Tool-${name}`, { name, tenantIds: DEMO_TENANT_IDS });
      tools.push(fn);
      return fn;
    };
    this.exchange = new LayeredTokenExchange(this, 'Exchange', {
      userPool: { pool: UserPool.fromUserPoolId(this, 'Pool', poolId), managedLoginDomain: this.loginDomainHost },
      signInClientIds: [clientId],
      tools: [
        { name: 'reports_read', scope: DEMO_TOOL_SCOPES.reports_read, target: tool('reports_read') },
        { name: 'billing_read', scope: DEMO_TOOL_SCOPES.billing_read, target: tool('billing_read') },
      ],
      agents: DEMO_AGENTS.map((a) => ({ name: a.name, tools: [...a.tools] })),
      sessionOperatorRole: props.sessionOperatorRole,
      tokenCacheCutoffSeconds: props.tokenCacheCutoffSeconds,
    });
    // The exchanging clients' token endpoint is the domain's: it must exist first.
    this.exchange.node.addDependency(domain);

    // The demo tools write the `tool` audit line to their own log groups.
    this.toolLogGroupNames = tools.map((fn) => fn.logGroup.logGroupName);

    const tx = this.exchange;
    new StringParameter(this, 'Published', {
      parameterName: LAYERED_PARAMETER_NAME,
      description: 'Interface of the agentic layered token exchange demo (one JSON document)',
      stringValue: this.toJsonString({
        version: LAYERED_PARAMETER_VERSION,
        agentGatewayUrl: tx.agentGatewayUrl,
        toolGatewayUrl: tx.toolGatewayUrl,
        audience: tx._testSeams.identity.audience,
        toolScopes: tx._testSeams.identity.toolScopes,
        agentIngressClientId: tx.agentIngressClientId,
        toolIngressClientId: tx.toolIngressClientId,
        auditLogGroupNames: tx.auditLogGroupNames,
      }),
    });

    new CfnOutput(this, 'AgentGatewayUrl', { value: tx.agentGatewayUrl });
    new CfnOutput(this, 'ToolGatewayUrl', { value: tx.toolGatewayUrl });
    new CfnOutput(this, 'LoginDomainHost', { value: this.loginDomainHost });
  }
}
