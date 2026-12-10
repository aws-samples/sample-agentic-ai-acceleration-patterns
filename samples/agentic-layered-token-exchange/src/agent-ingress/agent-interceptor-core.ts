// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { TokenEndpointError } from '../shared/exchange-client';
import { deriveSessionId, deriveUserId, readConversationId } from '../shared/session';
import {
  AGENT_SCOPE,
  AGENT_TOKEN_HEADER,
  AuditLine,
  Claims,
  CONVERSATION_ID_HEADER,
  IngressRefusal,
  SESSION_ID_HEADER,
  USER_ID_HEADER,
  USER_TOKEN_HEADER,
} from '../shared/types';
import { TokenVerificationError } from '../shared/verify-token';

/**
 * The logic of the agent interceptor (spec R-14, R-16), with every outside
 * thing passed in: the verifier, the token endpoint client, the secrets, the
 * clock and the audit writer. The Lambda entry point is
 * `agent-interceptor-handler.ts`; tests call this file with doubles.
 *
 * Fail closed: any refusal, and any unexpected error, answers with a response
 * and never forwards the client's request. No token is written to any log: the
 * only output is the audit line, which holds identifiers only.
 */

/** One declared agent, as the interceptor knows it. */
export interface AgentSetting {
  readonly name: string;
  /** The agent's own app client id: a field of the session id. */
  readonly clientId: string;
  /** The secret that holds the agent client's credentials. */
  readonly secretArn: string;
  /** The hop-1 scopes of the agent, full names (`tools/reports.read`). */
  readonly scopes: readonly string[];
}

export interface InterceptorConfig {
  readonly audience: string;
  readonly tenantClaim: string;
  readonly signInClientIds: readonly string[];
  /** The secret of the agent-ingress client, the one that exchanges. */
  readonly ingressSecretArn: string;
  readonly agents: readonly AgentSetting[];
  /** Whether an agent's token is cached between calls (P-8). */
  readonly tokenCache: boolean;
  /** Seconds before `exp` at which a cached agent token is no longer handed on. */
  readonly cutoffSeconds: number;
}

export interface InterceptorDeps {
  readonly config: InterceptorConfig;
  readonly verifier: { verify(token: string): Promise<Claims> };
  readonly exchange: {
    exchange(request: {
      client: { clientId: string; clientSecret: string };
      subjectToken: string;
      actorToken: string;
      audience: string;
      scopes: readonly string[];
    }): Promise<{ accessToken: string; expiresIn: number }>;
    clientCredentials(request: {
      client: { clientId: string; clientSecret: string };
      scope: string;
    }): Promise<{ accessToken: string; expiresIn: number }>;
  };
  /** Reads a client's credentials by secret ARN. */
  readonly secrets: (arn: string) => Promise<{ clientId: string; clientSecret: string }>;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  readonly audit: (line: AuditLine) => void;
}

/** The gateway's event for a REQUEST interceptor, `http` shape (observed in the smoke deploy). */
export interface InterceptorEvent {
  readonly http?: {
    readonly gatewayRequest?: {
      readonly path?: string;
      readonly httpMethod?: string;
      readonly headers?: Readonly<Record<string, string | readonly string[]>>;
      readonly body?: string;
    };
  };
}

export type InterceptorOutput =
  | {
    readonly interceptorOutputVersion: '1.0';
    readonly http: {
      readonly transformedGatewayRequest: {
        readonly headers: Readonly<Record<string, string>>;
        readonly body?: string;
      };
    };
  }
  | {
    readonly interceptorOutputVersion: '1.0';
    readonly http: {
      readonly transformedGatewayResponse: {
        readonly statusCode: number;
        readonly headers: Readonly<Record<string, string>>;
        readonly body: string;
      };
    };
  };

/** The status of each refusal (spec §5.1). */
export const REFUSAL_STATUS: Readonly<Record<IngressRefusal, number>> = {
  'invalid token': 403,
  'already exchanged': 403,
  'agent not declared': 403,
  'tenant claim missing': 403,
  'tenant claim ambiguous': 403,
  'invalid conversation id': 400,
  'exchange refused': 403,
  'throttled': 429,
  'upstream failure': 502,
};

/** A refusal in flight: the reason, and what is known about the caller so far. */
class Refusal extends Error {
  public constructor(public readonly reason: IngressRefusal) {
    super(reason);
    this.name = 'Refusal';
  }
}

/** The only client headers that are forwarded (spec R-14 step 6). */
const FORWARDED = ['content-type', 'accept'] as const;

/** `/<name>/invocations`: one segment, no query, no encoded character, no trailing slash. */
const PATH = /^\/([^/?#%\\]+)\/invocations$/;

interface Cached {
  readonly token: string;
  readonly expiresAtMs: number;
}

export function createInterceptor(deps: InterceptorDeps): (event: InterceptorEvent, requestId?: string) => Promise<InterceptorOutput> {
  const { config } = deps;
  const agents = new Map(config.agents.map((a) => [a.name, a]));
  const signIn = new Set(config.signInClientIds);
  const agentTokens = new Map<string, Cached>();

  /** The agent's own token: from the cache while enough life is left, else a new one. */
  async function agentToken(agent: AgentSetting): Promise<string> {
    const cached = agentTokens.get(agent.name);
    if (config.tokenCache && cached !== undefined && cached.expiresAtMs - deps.now() >= config.cutoffSeconds * 1000) {
      return cached.token;
    }
    try {
      const client = await deps.secrets(agent.secretArn);
      const issued = await deps.exchange.clientCredentials({ client, scope: AGENT_SCOPE });
      if (config.tokenCache) {
        agentTokens.set(agent.name, { token: issued.accessToken, expiresAtMs: deps.now() + issued.expiresIn * 1000 });
      }
      return issued.accessToken;
    } catch (error) {
      throw mapEndpointFailure(error, /* a refusal of the agent's own client is the platform's fault, not the user's */ true);
    }
  }

  return async function intercept(event, requestId) {
    const known: { user?: string; tenant?: string; agent?: string; scope?: string; session?: string; jti_in?: string } = {};
    try {
      const request = event?.http?.gatewayRequest;
      if (request === undefined) throw new Refusal('upstream failure');
      const headers = request.headers ?? {};

      // (1) The token: signature, issuer, kind, expiry; then client and kind of token.
      const bearer = bearerToken(headers);
      if (bearer === undefined) throw new Refusal('invalid token');
      let claims: Claims;
      try {
        claims = await deps.verifier.verify(bearer);
      } catch (error) {
        throw error instanceof TokenVerificationError && error.reason !== 'jwks unavailable' ? new Refusal('invalid token') : new Refusal('upstream failure');
      }
      known.jti_in = typeof claims.jti === 'string' ? claims.jti : undefined;
      // An exchanged token carries `act` and `aud`. Checked before the client:
      // a real exchanged token also comes from a client outside the sign-in list.
      if (claims.act !== undefined || claims.aud !== undefined) throw new Refusal('already exchanged');
      if (claims.token_use !== 'access' || typeof claims.client_id !== 'string' || !signIn.has(claims.client_id)) {
        throw new Refusal('invalid token');
      }
      const sub = claims.sub;
      if (typeof sub !== 'string' || sub === '') throw new Refusal('invalid token');
      known.user = sub;

      // (2) The path: exactly `/<declared agent>/invocations`.
      const match = typeof request.path === 'string' ? PATH.exec(request.path) : null;
      const agent = match === null ? undefined : agents.get(match[1]);
      if (agent === undefined) throw new Refusal('agent not declared');
      known.agent = agent.clientId;
      known.scope = agent.scopes.join(' ');

      // The conversation id (spec R-16): absent means `default`; a repeated or malformed one is refused.
      const conversationHeader = headerValues(headers, CONVERSATION_ID_HEADER);
      const conversationId = readConversationId(conversationHeader.length === 0 ? null : conversationHeader);
      if (conversationId === undefined) throw new Refusal('invalid conversation id');

      // (3) The tenant claim: one value.
      const tenant = tenantOf(claims, config.tenantClaim);
      known.tenant = tenant;
      const sessionId = deriveSessionId(tenant, sub, agent.clientId, conversationId);
      const userId = deriveUserId(tenant, sub);
      known.session = sessionId;

      // (4) The agent's token, (5) the exchange.
      const actor = await agentToken(agent);
      let hop1: string;
      try {
        const ingress = await deps.secrets(config.ingressSecretArn);
        const issued = await deps.exchange.exchange({
          client: ingress,
          subjectToken: bearer,
          actorToken: actor,
          audience: config.audience,
          scopes: agent.scopes,
        });
        hop1 = issued.accessToken;
      } catch (error) {
        throw mapEndpointFailure(error, false);
      }

      // (6) The outgoing request, built from scratch as an allow-list. The gateway
      // merges these headers into the client's (smoke deploy), so each of the four
      // is set on every call, and the client's own values for the same names are
      // replaced. The merge does not remove other client headers: the Runtime's
      // header allowlist (exactly the two token names) is what drops them.
      const out: Record<string, string> = {};
      for (const name of FORWARDED) {
        const values = headerValues(headers, name);
        const keys = Object.keys(headers).filter((k) => k.toLowerCase() === name);
        if (values.length === 1 && keys.length === 1) out[name] = values[0];
      }
      out[USER_TOKEN_HEADER] = hop1;
      out[AGENT_TOKEN_HEADER] = actor;
      out[SESSION_ID_HEADER] = sessionId;
      out[USER_ID_HEADER] = userId;

      // (7) One audit line, identifiers only.
      deps.audit({ hop: 'agent-ingress', decision: 'exchanged', ...known, jti_out: jtiOf(hop1), requestId });
      return {
        interceptorOutputVersion: '1.0',
        // No `path`: the gateway refused an output that sets one ("Received
        // invalid response from interceptor", deployed check,
        // 2026-12-09). The gateway keeps the client's path, which step (2)
        // matched exactly against `/<declared agent>/invocations`, so no other
        // path reaches the Runtime.
        http: { transformedGatewayRequest: { headers: out, body: request.body } },
      };
    } catch (error) {
      const reason: IngressRefusal = error instanceof Refusal ? error.reason : 'upstream failure';
      deps.audit({ hop: 'agent-ingress', decision: 'refused', reason, ...known, requestId });
      return refusal(reason);
    }
  };
}

/** The refusal as a gateway response: the status of the reason and a JSON body that names it. */
function refusal(reason: IngressRefusal): InterceptorOutput {
  return {
    interceptorOutputVersion: '1.0',
    http: {
      transformedGatewayResponse: {
        statusCode: REFUSAL_STATUS[reason],
        headers: { 'content-type': 'application/json' },
        // The gateway takes the body base64-encoded, as it sends the request
        // body (deployed check, 2026-12-09: a plain JSON body was refused with
        // "invalid base64-encoded transformedGatewayResponse body").
        body: Buffer.from(JSON.stringify({ error: reason }), 'utf8').toString('base64'),
      },
    },
  };
}

/** Every value the client sent under a header name, whatever the case of the key. */
function headerValues(headers: Readonly<Record<string, string | readonly string[]>>, name: string): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name.toLowerCase()) continue;
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) out.push(...(value as string[]));
  }
  return out;
}

/** The bearer token of the one `Authorization` header, or undefined. */
function bearerToken(headers: Readonly<Record<string, string | readonly string[]>>): string | undefined {
  const values = headerValues(headers, 'authorization');
  if (values.length !== 1) return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(values[0]);
  return match === null ? undefined : match[1];
}

/** The tenant claim: exactly one non-empty string value. */
function tenantOf(claims: Claims, name: string): string {
  const value = claims[name];
  if (Array.isArray(value)) {
    if (value.length > 1) throw new Refusal('tenant claim ambiguous');
    if (value.length === 1 && typeof value[0] === 'string' && value[0] !== '') return value[0];
    throw new Refusal('tenant claim missing');
  }
  if (typeof value === 'string' && value !== '') return value;
  throw new Refusal('tenant claim missing');
}

/** Maps a token-endpoint failure to a refusal. `own` is the agent's own client-credentials request. */
function mapEndpointFailure(error: unknown, own: boolean): Refusal {
  if (error instanceof Refusal) return error;
  if (error instanceof TokenEndpointError) {
    if (error.kind === 'throttled') return new Refusal('throttled');
    if (error.kind === 'refused' && !own) return new Refusal('exchange refused');
  }
  return new Refusal('upstream failure');
}

/** The `jti` of a token the endpoint issued, or undefined. Never throws. */
function jtiOf(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { jti?: unknown };
    return typeof payload.jti === 'string' ? payload.jti : undefined;
  } catch {
    return undefined;
  }
}
