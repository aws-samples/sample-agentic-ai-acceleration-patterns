// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { LineWriter, writeAuditLine } from '../shared/audit';
import { ExchangeClient, ClientCredentials, TokenEndpointError } from '../shared/exchange-client';
import { AuditLine, Claims, GatewayRefusal, REFUSAL_CODE } from '../shared/types';
import { TokenVerificationError } from '../shared/verify-token';

/**
 * The tool interceptor's logic (spec R-10, §2.3 steps 5 to 7, §5.2), apart from
 * the Lambda entry point so a unit test can drive it with doubles.
 *
 * Order, each step failing closed with the reason of spec §5.2:
 * 1. only `tools/call` is handled; every other method is passed on unchanged
 *    (it reaches no target), and a body that is not one JSON-RPC object is
 *    refused;
 * 2. both tokens are present (`missing token`);
 * 3. the hop-1 token passes the shared verifier and its claims: `client_id` is
 *    the agent-ingress client, `aud` is the audience, `act.client_id` is set
 *    (`invalid token`);
 * 4. the agent token passes the shared verifier and its `client_id` is a
 *    declared agent client (`invalid agent token`);
 * 5. the agent token's client equals the hop-1 token's `act.client_id`
 *    (`agent mismatch`);
 * 6. the tool name is in the tool map (`unknown tool`);
 * 7. only then the cache is read, and on a miss Cognito is asked.
 *
 * Steps 3 to 5 run on every call, so a warm cache never skips a check
 * (ADR-0008). No token is written to any line.
 */

/** One JSON-RPC request body, as the gateway parses it for an MCP target. */
type JsonObject = Record<string, unknown>;

/** What the gateway sends a REQUEST interceptor for an MCP target (docs: gateway-interceptors-types, read 2026-12-09). */
export interface ToolInterceptorEvent {
  readonly interceptorInputVersion?: string;
  readonly mcp?: {
    readonly gatewayRequest?: {
      readonly path?: string;
      readonly httpMethod?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: unknown;
    };
  };
}

export interface ToolInterceptorResult {
  readonly interceptorOutputVersion: '1.0';
  readonly mcp: {
    readonly transformedGatewayRequest?: { readonly headers?: Record<string, string>; readonly body: unknown };
    readonly transformedGatewayResponse?: { readonly statusCode: number; readonly body: unknown };
  };
}

/** The verifier surface the interceptor needs (`TokenVerifier` satisfies it). */
export interface Verifier {
  verify(token: string): Promise<Claims>;
}

export interface ToolInterceptorConfig {
  /** The shared audience. */
  readonly audience: string;
  /** Client id of the agent-ingress client: the `client_id` of every hop-1 token. */
  readonly agentIngressClientId: string;
  /** Client ids of the declared agents: the `client_id` of an agent token. */
  readonly agentClientIds: readonly string[];
  /** Tool name as the gateway lists it, to the tool's full scope. */
  readonly toolScopes: Readonly<Record<string, string>>;
  /** Name of the tenant claim, for the audit line. */
  readonly tenantClaim: string;
  readonly cacheEnabled: boolean;
  /** Seconds before `exp` a cached token is dropped. */
  readonly cacheCutoffSeconds: number;
}

export interface ToolInterceptorDeps {
  readonly config: ToolInterceptorConfig;
  readonly verifier: Verifier;
  readonly exchange: Pick<ExchangeClient, 'exchange'>;
  /** The tool-ingress client's id and secret. Read on demand; the caller decides how long to keep it. */
  readonly credentials: () => Promise<ClientCredentials>;
  /** Milliseconds since the epoch. */
  readonly now?: () => number;
  /** Where audit lines go. Default: stdout. */
  readonly write?: LineWriter;
}

/** Most entries the cache holds; the oldest goes first (spec §4). */
export const MAX_CACHE_ENTRIES = 256;

interface CacheEntry {
  readonly token: string;
  readonly jti?: string;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
}

export interface ToolInterceptor {
  handle(event: ToolInterceptorEvent, requestId?: string): Promise<ToolInterceptorResult>;
  /** Entries in the cache, for tests. */
  cacheSize(): number;
}

export function createToolInterceptor(deps: ToolInterceptorDeps): ToolInterceptor {
  const { config, verifier, exchange } = deps;
  const now = deps.now ?? Date.now;
  const agentClients = new Set(config.agentClientIds);
  const tools = new Map(Object.entries(config.toolScopes));
  const cache = new Map<string, CacheEntry>();
  const cutoffMs = config.cacheCutoffSeconds * 1000;

  const audit = (line: Omit<AuditLine, 'hop'>): void => {
    writeAuditLine({ ...line, hop: 'tool-ingress' }, deps.write);
  };

  async function handle(event: ToolInterceptorEvent, requestId?: string): Promise<ToolInterceptorResult> {
    const request = event?.mcp?.gatewayRequest;
    const body = request?.body;
    if (!isObject(body)) {
      // No request, or a batch (an array) that could hide a `tools/call`: fail closed.
      return refuse('internal error', undefined, { requestId });
    }
    const id = body.id;
    if (typeof body.method !== 'string') return refuse('internal error', id, { requestId });
    if (body.method !== 'tools/call') {
      // initialize, tools/list, ping and the rest reach no target: unchanged, no headers.
      return { interceptorOutputVersion: '1.0', mcp: { transformedGatewayRequest: { body } } };
    }

    // 2. Both tokens present, each in exactly one header.
    const hop1 = bearer(request?.headers, 'authorization');
    const agentToken = single(request?.headers, 'x-agent-token');
    if (hop1.state === 'ambiguous') return refuse('invalid token', id, { requestId });
    if (agentToken.state === 'ambiguous') return refuse('invalid agent token', id, { requestId });
    if (hop1.state === 'absent' || agentToken.state === 'absent') return refuse('missing token', id, { requestId });

    // 3. The hop-1 token: signature and kind by the shared verifier, claims here.
    let inbound: Claims;
    try {
      inbound = await verifier.verify(hop1.value);
    } catch (e) {
      if (e instanceof TokenVerificationError && e.reason !== 'jwks unavailable') return refuse('invalid token', id, { requestId });
      return refuse('internal error', id, { requestId });
    }
    const actor = inbound.act?.client_id;
    if (
      inbound.client_id !== config.agentIngressClientId ||
      !audienceIs(inbound.aud, config.audience) ||
      typeof actor !== 'string' || actor === '' ||
      typeof inbound.jti !== 'string' || inbound.jti === '' ||
      typeof inbound.exp !== 'number'
    ) {
      return refuse('invalid token', id, { requestId });
    }
    const who = {
      user: str(inbound.sub),
      tenant: tenantOf(inbound[config.tenantClaim]),
      jti_in: inbound.jti,
      requestId,
    };

    // 4. The agent token: the header is unverified when it arrives, so it is checked like any token.
    let presented: Claims;
    try {
      presented = await verifier.verify(agentToken.value);
    } catch (e) {
      if (e instanceof TokenVerificationError && e.reason !== 'jwks unavailable') return refuse('invalid agent token', id, { ...who, agent: actor });
      return refuse('internal error', id, { ...who, agent: actor });
    }
    if (
      typeof presented.client_id !== 'string' || !agentClients.has(presented.client_id) ||
      presented.act !== undefined || presented.aud !== undefined
    ) {
      return refuse('invalid agent token', id, { ...who, agent: actor });
    }

    // 5. The agent that presents the token is the agent it was issued to.
    if (presented.client_id !== actor) return refuse('agent mismatch', id, { ...who, agent: actor });

    // 6. The tool.
    const params = body.params;
    const toolName = isObject(params) ? params.name : undefined;
    const scope = typeof toolName === 'string' && tools.has(toolName) ? tools.get(toolName) : undefined;
    if (scope === undefined) return refuse('unknown tool', id, { ...who, agent: actor });
    const base = { ...who, agent: actor, scope };

    // 7. The cache, then Cognito.
    const key = [inbound.jti, actor, scope].join('\u0000');
    const hit = config.cacheEnabled ? lookup(key) : undefined;
    if (hit !== undefined) {
      audit({ ...base, decision: 'cached', jti_out: hit.jti });
      return allow(body, hit.token);
    }

    try {
      const credentials = await deps.credentials();
      const issued = await exchange.exchange({
        client: credentials,
        subjectToken: hop1.value,
        actorToken: agentToken.value,
        audience: config.audience,
        scopes: [scope],
      });
      const jti = decodeJti(issued.accessToken);
      if (config.cacheEnabled) {
        // Never outlives the hop-1 token it came from.
        const expiresAt = Math.min(now() + issued.expiresIn * 1000, inbound.exp * 1000);
        store(key, { token: issued.accessToken, jti, expiresAt });
      }
      audit({ ...base, decision: 'exchanged', jti_out: jti });
      return allow(body, issued.accessToken);
    } catch (e) {
      if (e instanceof TokenEndpointError) {
        return refuse(e.kind === 'throttled' ? 'throttled' : e.kind === 'refused' ? 'exchange refused' : 'internal error', id, base);
      }
      return refuse('internal error', id, base);
    }
  }

  /** A live entry, or nothing. An entry within the cutoff of its expiry is dropped, not served. */
  function lookup(key: string): CacheEntry | undefined {
    const entry = cache.get(key);
    if (entry === undefined) return undefined;
    if (now() >= entry.expiresAt - cutoffMs) {
      cache.delete(key);
      return undefined;
    }
    return entry;
  }

  function store(key: string, entry: CacheEntry): void {
    cache.delete(key);
    for (const [k, v] of cache) {
      if (now() >= v.expiresAt - cutoffMs) cache.delete(k);
    }
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value as string;
      cache.delete(oldest);
    }
    cache.set(key, entry);
  }

  function allow(body: JsonObject, token: string): ToolInterceptorResult {
    // Only `Authorization` goes on, so `x-agent-token` and the hop-1 token are not forwarded.
    // shortcut: whether the gateway merges these headers into the original ones or
    // replaces them is untested for the tool gateway, so a client-sent `x-agent-token` may stay on the
    // request (threat model T-12); both end with the hop-2 token as Authorization.
    return {
      interceptorOutputVersion: '1.0',
      mcp: { transformedGatewayRequest: { headers: { Authorization: `Bearer ${token}` }, body } },
    };
  }

  function refuse(reason: GatewayRefusal, id: unknown, line: Partial<Omit<AuditLine, 'hop' | 'decision' | 'reason'>> = {}): ToolInterceptorResult {
    audit({ ...line, decision: 'refused', reason });
    return {
      interceptorOutputVersion: '1.0',
      mcp: {
        transformedGatewayResponse: {
          statusCode: 200,
          body: { jsonrpc: '2.0', id: typeof id === 'string' || typeof id === 'number' ? id : null, error: { code: REFUSAL_CODE, message: reason } },
        },
      },
    };
  }

  return { handle, cacheSize: () => cache.size };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The tenant for the audit line: one non-empty string, or a list of exactly one (as the tool reads it). */
function tenantOf(value: unknown): string | undefined {
  const one = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return typeof one === 'string' && one !== '' ? one : undefined;
}

/** `aud` as Cognito writes it is a string; a list is accepted only when it holds exactly the audience. */
function audienceIs(aud: unknown, audience: string): boolean {
  if (typeof aud === 'string') return aud === audience;
  return Array.isArray(aud) && aud.length === 1 && aud[0] === audience;
}

type HeaderRead = { readonly state: 'absent' } | { readonly state: 'ambiguous' } | { readonly state: 'present'; readonly value: string };

/** One header by case-insensitive name. Two keys that differ only in case are ambiguous, not merged. */
function single(headers: Readonly<Record<string, string>> | undefined, name: string): HeaderRead {
  const found = Object.keys(headers ?? {}).filter((k) => k.toLowerCase() === name);
  if (found.length === 0) return { state: 'absent' };
  if (found.length > 1) return { state: 'ambiguous' };
  const value = headers?.[found[0]];
  return typeof value === 'string' && value.trim() !== '' ? { state: 'present', value: value.trim() } : { state: 'absent' };
}

/** `Authorization: Bearer <token>`: the scheme is case-insensitive, anything else is absent. */
function bearer(headers: Readonly<Record<string, string>> | undefined, name: string): HeaderRead {
  const read = single(headers, name);
  if (read.state !== 'present') return read;
  const match = /^bearer +(\S+)$/i.exec(read.value);
  return match ? { state: 'present', value: match[1] } : { state: 'absent' };
}

/** The `jti` of a token Cognito just issued over TLS. It is read for the audit line, not trusted for access. */
function decodeJti(token: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return isObject(payload) && typeof payload.jti === 'string' ? payload.jti : undefined;
  } catch {
    return undefined;
  }
}
