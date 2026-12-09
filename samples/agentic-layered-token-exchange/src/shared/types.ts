// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Types shared by every runtime component (the two interceptors, the demo
 * agent, the tools) and by the build-time code. This file holds only types and
 * constants: it imports nothing, so a Lambda bundle can take it without
 * pulling in the CDK.
 */

/**
 * The claims of a Cognito access token that the sample reads (spec §6.2).
 * Every field is optional because a receiver checks each one itself (P-6) and
 * a token may lack any of them. The tenant claim has a configurable name
 * (`tenantClaim` prop, default `tenant_id`), so it is reached through the
 * index signature.
 */
export interface Claims {
  readonly sub?: string;
  readonly iss?: string;
  readonly token_use?: string;
  readonly client_id?: string;
  /** Space-separated scopes. */
  readonly scope?: string;
  /** Present on an exchanged token; absent on a sign-in token. */
  readonly aud?: string | readonly string[];
  /** The agent a token was issued to (delegation). */
  readonly act?: { readonly sub?: string; readonly client_id?: string };
  readonly exp?: number;
  readonly iat?: number;
  readonly jti?: string;
  readonly [claim: string]: unknown;
}

/** The three places a token is checked, in request order (spec §6.2). */
export type Hop = 'agent-ingress' | 'tool-ingress' | 'tool';

/**
 * What a hop did. `exchanged` is a new token from Cognito, `cached` a token
 * served from a cache (cost attribution counts `exchanged` lines only, spec
 * §7), `allowed` is a tool answering, `refused` is any refusal.
 */
export type Decision = 'exchanged' | 'cached' | 'allowed' | 'refused';

/**
 * Refusal reasons of the tool gateway, verbatim from spec §5.2. They are the
 * message of a JSON-RPC error with code `-32001` and never contain token
 * content.
 */
export const GATEWAY_REFUSALS = [
  'missing token',
  'invalid token',
  'invalid agent token',
  'agent mismatch',
  'exchange refused',
  'unknown tool',
  'throttled',
  'internal error',
] as const;

/**
 * Refusal reasons of the agent interceptor (spec §5.1). They go in the audit
 * line and in the body of the interceptor's refusal, never with token content.
 */
export const INGRESS_REFUSALS = [
  'invalid token',
  'already exchanged',
  'agent not declared',
  'tenant claim missing',
  'tenant claim ambiguous',
  'invalid conversation id',
  'exchange refused',
  'throttled',
  'upstream failure',
] as const;

/** The header that carries the hop-1 token to the Runtime (spec R-14 step 6). */
export const USER_TOKEN_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token';

/** The header that carries the agent's own token to the Runtime (spec R-14 step 6). */
export const AGENT_TOKEN_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token';

/** The Runtime session id header the interceptor sets (spec R-16). */
export const SESSION_ID_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id';

/** The Runtime user id header the interceptor sets (spec R-16). */
export const USER_ID_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-User-Id';

/** The client's optional conversation header; the agent interceptor consumes it (spec R-16). */
export const CONVERSATION_ID_HEADER = 'X-Conversation-Id';

/** A valid conversation id (spec R-16). The same pattern is in the Smithy model. */
export const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The conversation id used when the client sends none. */
export const DEFAULT_CONVERSATION_ID = 'default';

/**
 * Refusal reasons of a tool (spec P-6): one per check, in the order the tool
 * runs them.
 */
export const TOOL_REFUSALS = [
  'not an access token',
  'wrong audience',
  'wrong client',
  'no actor',
  'tenant claim missing',
  'tenant claim ambiguous',
  'wrong scope',
  'other tenant',
] as const;

export type GatewayRefusal = (typeof GATEWAY_REFUSALS)[number];
export type IngressRefusal = (typeof INGRESS_REFUSALS)[number];
export type ToolRefusal = (typeof TOOL_REFUSALS)[number];
export type RefusalReason = GatewayRefusal | IngressRefusal | ToolRefusal;

/** JSON-RPC error code of every interceptor refusal (spec §5.2). */
export const REFUSAL_CODE = -32001;

/**
 * One audit line per hop (spec §6.2, P-7). It holds identifiers only: no
 * token, and no claim other than these. `jti_in` is the identifier of the
 * token the hop received and `jti_out` the one it issued; joining lines on
 * `jti` follows a tool call back to the sign-in.
 */
export interface AuditLine {
  readonly hop: Hop;
  readonly decision: Decision;
  /** Set when `decision` is `refused`. */
  readonly reason?: RefusalReason;
  /** The user (`sub`). */
  readonly user?: string;
  /** The verified tenant claim. */
  readonly tenant?: string;
  /** The agent's client id (`act.client_id`). */
  readonly agent?: string;
  /** The scope, or for the agent interceptor the space-separated hop-1 scopes. */
  readonly scope?: string;
  /** The Runtime session id the agent interceptor derived (a digest, spec R-16). */
  readonly session?: string;
  readonly jti_in?: string;
  readonly jti_out?: string;
  readonly requestId?: string;
}

/** The keys an audit line may carry. `audit.ts` drops everything else. */
export const AUDIT_KEYS = [
  'hop',
  'decision',
  'reason',
  'user',
  'tenant',
  'agent',
  'scope',
  'session',
  'jti_in',
  'jti_out',
  'requestId',
] as const satisfies readonly (keyof AuditLine)[];

/**
 * A client secret as the sample stores it in Secrets Manager: one JSON
 * document per secret (spec §4). The id is not secret and sits next to the
 * secret so a reader needs one call.
 */
export interface ClientSecretDocument {
  readonly client_id: string;
  readonly client_secret: string;
}

/** The token-type URN of an access token (RFC 8693 §3). */
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

/** The grant type of a token exchange (RFC 8693 §2.1). */
export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

/** The scope an agent's own client holds, `<agent resource server>/invoke` (spec R-2). */
export const AGENT_SCOPE_NAME = 'invoke';

/** Identifier of the resource server that holds the agent scope (spec R-2). */
export const AGENT_RESOURCE_SERVER = 'agent';

/** The full agent scope, `agent/invoke`. */
export const AGENT_SCOPE = `${AGENT_RESOURCE_SERVER}/${AGENT_SCOPE_NAME}`;
