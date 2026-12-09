// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { ACCESS_TOKEN_TYPE, TOKEN_EXCHANGE_GRANT } from './types';

/**
 * The Cognito token-endpoint client (spec §6.3). Two requests, both
 * `POST /oauth2/token` at the user pool's managed login domain, both with the
 * client secret in the `Authorization` header (HTTP Basic; the body form is
 * not relied on):
 *
 * - a token exchange (RFC 8693), used by the agent interceptor (hop 1) and the
 *   tool interceptor (hop 2);
 * - a client-credentials request, used to get an agent's own token (the actor
 *   token and the `x-agent-token`).
 *
 * The client never logs, and no error it throws carries a token or a secret:
 * an error holds the HTTP status, the OAuth `error` code and a short
 * description that Cognito wrote.
 */

/** A confidential app client: its id and its secret. */
export interface ClientCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** A token the endpoint issued. */
export interface IssuedToken {
  readonly accessToken: string;
  /** Seconds the token is valid, from the response. */
  readonly expiresIn: number;
  /** Space-separated scopes, when the response carries them. */
  readonly scope?: string;
}

export interface ExchangeRequest {
  readonly client: ClientCredentials;
  readonly subjectToken: string;
  /** The actor's own token. The exchanging clients are delegation-only, so it is required. */
  readonly actorToken: string;
  /** The resource server the issued token targets. Always passed, also at hop 2 (spec §6.3). */
  readonly audience: string;
  /** Always passed and never empty: an omitted scope copies the subject's (spec §6.3). */
  readonly scopes: readonly string[];
}

export interface ClientCredentialsRequest {
  readonly client: ClientCredentials;
  readonly scope: string;
}

/**
 * How a failed request ends, for the caller's own mapping to a status or a
 * refusal reason:
 *
 * - `throttled`: Cognito asked the caller to slow down (HTTP 429, or an OAuth
 *   error that means the same). The caller answers 429 or `throttled`.
 * - `refused`: Cognito refused the request (a 4xx other than a throttle, such
 *   as an invalid scope, an invalid grant or a delegation without an actor).
 *   The caller answers 403 or `exchange refused`.
 * - `upstream`: no usable answer (5xx, network error, timeout, a body that is
 *   not a token). The caller answers 502 or `internal error`.
 */
export type TokenEndpointFailure = 'throttled' | 'refused' | 'upstream';

export class TokenEndpointError extends Error {
  public constructor(
    public readonly kind: TokenEndpointFailure,
    /** HTTP status, or 0 when there was no response. */
    public readonly status: number,
    /** The OAuth `error` code from the body, when there is one. */
    public readonly oauthError?: string,
    /** Cognito's own description, truncated. Never a token. */
    public readonly description?: string,
  ) {
    super(`token endpoint ${kind} (status ${status}${oauthError ? `, ${oauthError}` : ''})`);
    this.name = 'TokenEndpointError';
  }
}

export interface ExchangeClientOptions {
  /** `https://<managed login domain>/oauth2/token`. */
  readonly tokenEndpoint: string;
  /** Defaults to the global `fetch`. Tests pass a double. */
  readonly fetch?: typeof fetch;
  /** Per-request timeout. Default 5000. */
  readonly timeoutMs?: number;
}

/**
 * OAuth `error` values that mean "slow down", besides HTTP 429.
 * shortcut: the token endpoint's throttle answer is not documented (spec P-8
 * measured the SDK's `TooManyRequestsException`); checkpoint S-4 in U-3
 * records the real status and code, and this set follows it.
 */
const THROTTLE_ERRORS = new Set(['too_many_requests', 'toomanyrequestsexception', 'slow_down', 'temporarily_unavailable']);

const MAX_DESCRIPTION = 200;

export class ExchangeClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  public constructor(private readonly options: ExchangeClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /** Exchanges `subjectToken` for a token with `audience` and exactly `scopes`, naming the actor. */
  public async exchange(request: ExchangeRequest): Promise<IssuedToken> {
    if (request.scopes.length === 0) {
      throw new TypeError('exchange: scopes must not be empty (an omitted scope copies the subject token\'s)');
    }
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: request.subjectToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      actor_token: request.actorToken,
      actor_token_type: ACCESS_TOKEN_TYPE,
      audience: request.audience,
      scope: request.scopes.join(' '),
    });
    return this.post(request.client, body);
  }

  /** The client-credentials grant: the client's own token for one scope. */
  public async clientCredentials(request: ClientCredentialsRequest): Promise<IssuedToken> {
    const body = new URLSearchParams({ grant_type: 'client_credentials', scope: request.scope });
    return this.post(request.client, body);
  }

  private async post(client: ClientCredentials, body: URLSearchParams): Promise<IssuedToken> {
    const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // A network error or a timeout. The cause can name the host, never a token.
      throw new TokenEndpointError('upstream', 0);
    }

    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>;
    } catch {
      // A body that is not JSON: handled below by status.
    }

    if (!response.ok) throw failure(response.status, payload);

    const accessToken = payload.access_token;
    const expiresIn = payload.expires_in;
    if (typeof accessToken !== 'string' || accessToken === '' || typeof expiresIn !== 'number') {
      throw new TokenEndpointError('upstream', response.status);
    }
    return {
      accessToken,
      expiresIn,
      scope: typeof payload.scope === 'string' ? payload.scope : undefined,
    };
  }
}

/** Maps a non-2xx answer to a failure kind. */
function failure(status: number, payload: Record<string, unknown>): TokenEndpointError {
  const code = typeof payload.error === 'string' ? payload.error.slice(0, 64) : undefined;
  const description =
    typeof payload.error_description === 'string' ? payload.error_description.slice(0, MAX_DESCRIPTION) : undefined;
  if (status === 429 || (code !== undefined && THROTTLE_ERRORS.has(code.toLowerCase()))) {
    return new TokenEndpointError('throttled', status, code, description);
  }
  if (status >= 400 && status < 500) return new TokenEndpointError('refused', status, code, description);
  return new TokenEndpointError('upstream', status, code, description);
}
