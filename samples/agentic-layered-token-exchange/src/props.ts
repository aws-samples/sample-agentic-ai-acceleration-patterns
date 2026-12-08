// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Duration } from 'aws-cdk-lib';
import { IUserPool } from 'aws-cdk-lib/aws-cognito';
import { IFunction } from 'aws-cdk-lib/aws-lambda';

/**
 * The consumed user pool (spec §3.3). The construct creates no pool, no user
 * and no trigger; it adds resource servers and app clients to this one.
 */
export interface ConsumedUserPool {
  /** The pool. Essentials or Plus plan, with a pre token generation trigger that writes the tenant claim on sign-in and on exchange. */
  readonly pool: IUserPool;
  /**
   * Host name of the pool's managed login domain, version 2, for example
   * `<prefix>.auth.<region>.amazoncognito.com` (no scheme, no path). The
   * exchange runs at this domain's token endpoint. The construct never
   * creates the domain: a pool has one, and removing it would break the
   * consumer (ADR consume-a-pool-and-add-the-exchange-resources-to-it).
   * shortcut: the version of the domain cannot be read at synth; the
   * integration test probes the endpoint.
   */
  readonly managedLoginDomain: string;
}

/** A tool the deployment declares (spec §3.3). */
export interface ToolDeclaration {
  /** The tool's name as the gateway lists it, including any prefix the gateway adds for the target. */
  readonly name: string;
  /** The tool's scope name, unique within the deployment, without the audience: `reports.read` becomes `tools/reports.read`. */
  readonly scope: string;
  /** The Lambda function that is the tool's target. */
  readonly target: IFunction;
}

/** An agent the deployment declares (spec §3.3). */
export interface AgentDeclaration {
  readonly name: string;
  /** Names of the tools this agent may use; they become its hop-1 scopes. */
  readonly tools: readonly string[];
}

/** Rate and burst of the agent-ingress stage throttle (spec R-7). */
export interface IngressThrottle {
  /** Steady requests per second. */
  readonly rate: number;
  /** Burst requests. */
  readonly burst: number;
}

/** Props of {@link LayeredTokenExchange} (spec §3.3). */
export interface LayeredTokenExchangeProps {
  /** The consumed pool. */
  readonly userPool: ConsumedUserPool;
  /** The pool's sign-in app clients whose tokens the agent ingress accepts (P-9). */
  readonly signInClientIds: readonly string[];
  /** The claim every receiver reads for the tenant. @default 'tenant_id' */
  readonly tenantClaim?: string;
  /** The shared audience: the identifier of the tools resource server. @default 'tools' */
  readonly audience?: string;
  /** The tools. */
  readonly tools: readonly ToolDeclaration[];
  /** The agents. */
  readonly agents: readonly AgentDeclaration[];
  /**
   * Validity of the agent-ingress and tool-ingress clients' access tokens, in
   * whole minutes between 5 minutes and 1 hour. An issued token lives until
   * the earlier of the subject's expiry and this.
   * @default Duration.minutes(5)
   */
  readonly accessTokenValidity?: Duration;
  /** The interceptor's token cache (P-8). @default true */
  readonly tokenCache?: boolean;
  /**
   * How long before `exp` a cached token is dropped, in seconds; below
   * `accessTokenValidity`. A test sets a larger value to see an eviction
   * without a long wait.
   * @default 60
   */
  readonly tokenCacheCutoffSeconds?: number;
  /**
   * Rate and burst of the agent-ingress stage throttle, below the exchange
   * rate Cognito allows.
   * shortcut: the default is a placeholder under the roughly 10 requests per
   * second measured for impersonation (spec P-8); checkpoint S-4 in U-3 sets it.
   * @default { rate: 5, burst: 10 }
   */
  readonly ingressThrottle?: IngressThrottle;
  /** Per-tenant CloudWatch metrics (ADR make-per-tenant-metrics-opt-in). @default false */
  readonly perTenantMetrics?: boolean;
}

/** The props with every default applied. Components receive this, never the raw props. */
export interface ResolvedConfig {
  readonly tenantClaim: string;
  readonly audience: string;
  readonly accessTokenValidity: Duration;
  readonly tokenCache: boolean;
  readonly tokenCacheCutoffSeconds: number;
  readonly ingressThrottle: IngressThrottle;
  readonly perTenantMetrics: boolean;
  readonly signInClientIds: readonly string[];
  readonly tools: readonly ToolDeclaration[];
  readonly agents: readonly AgentDeclaration[];
}

export const DEFAULT_TENANT_CLAIM = 'tenant_id';
export const DEFAULT_AUDIENCE = 'tools';
export const DEFAULT_ACCESS_TOKEN_VALIDITY = Duration.minutes(5);
export const DEFAULT_TOKEN_CACHE_CUTOFF_SECONDS = 60;
export const DEFAULT_INGRESS_THROTTLE: IngressThrottle = { rate: 5, burst: 10 };

/** Applies the defaults. Call `validateProps` first. */
export function resolveConfig(props: LayeredTokenExchangeProps): ResolvedConfig {
  return {
    tenantClaim: props.tenantClaim ?? DEFAULT_TENANT_CLAIM,
    audience: props.audience ?? DEFAULT_AUDIENCE,
    accessTokenValidity: props.accessTokenValidity ?? DEFAULT_ACCESS_TOKEN_VALIDITY,
    tokenCache: props.tokenCache ?? true,
    tokenCacheCutoffSeconds: props.tokenCacheCutoffSeconds ?? DEFAULT_TOKEN_CACHE_CUTOFF_SECONDS,
    ingressThrottle: props.ingressThrottle ?? DEFAULT_INGRESS_THROTTLE,
    perTenantMetrics: props.perTenantMetrics ?? false,
    signInClientIds: props.signInClientIds,
    tools: props.tools,
    agents: props.agents,
  };
}
