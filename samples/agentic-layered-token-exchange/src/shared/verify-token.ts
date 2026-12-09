// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createPublicKey, KeyObject, verify } from 'node:crypto';
import { Claims } from './types';

/**
 * The Cognito JWT verifier that the agent interceptor (U-2) and the tool
 * interceptor (U-3) share, so there is one implementation of the checks.
 *
 * Rules:
 * - RS256 only: `alg` none, HS* and every other value are refused before the
 *   signature is looked at;
 * - the key is picked by `kid` from the pool's JWKS; an unknown `kid` refreshes
 *   the key set once (at most every `minRefreshSeconds`), then fails closed;
 * - a failed key fetch fails closed: a token is never accepted without a
 *   verified signature;
 * - `iss` must equal the pool's issuer, `token_use` the expected kind, `exp`
 *   must be present and not past, `nbf` when present must not be in the
 *   future; clock skew is bounded to {@link MAX_CLOCK_SKEW_SECONDS}.
 *
 * It checks nothing about the client, the audience, `act` or the tenant:
 * those checks differ per receiver (P-6, P-9) and stay in the receiver.
 * shortcut: keys are cached for the life of the instance and refreshed only on
 * an unknown `kid`; upgrade to a time-based expiry if a pool revokes a key
 * without replacing it.
 */

/** Largest clock skew a caller may allow. */
export const MAX_CLOCK_SKEW_SECONDS = 60;

/** Why a token was refused. Never contains token content. */
export type VerifyFailure =
  | 'malformed'
  | 'algorithm'
  | 'unknown kid'
  | 'jwks unavailable'
  | 'signature'
  | 'issuer'
  | 'token use'
  | 'expired'
  | 'not yet valid';

export class TokenVerificationError extends Error {
  public constructor(public readonly reason: VerifyFailure) {
    super(`token refused: ${reason}`);
    this.name = 'TokenVerificationError';
  }
}

export interface TokenVerifierOptions {
  /** The pool's issuer URL, `https://cognito-idp.<region>.amazonaws.com/<pool id>`. */
  readonly issuer: string;
  /** The `token_use` to accept. @default 'access' */
  readonly tokenUse?: 'access' | 'id';
  /** Allowed clock skew in seconds, 0 to {@link MAX_CLOCK_SKEW_SECONDS}. @default 5 */
  readonly clockSkewSeconds?: number;
  /** Where the keys are. @default `<issuer>/.well-known/jwks.json` */
  readonly jwksUri?: string;
  /** Fewest seconds between two key-set refreshes caused by an unknown `kid`. @default 10 */
  readonly minRefreshSeconds?: number;
  /** Defaults to the global `fetch`. Tests pass a double. */
  readonly fetch?: typeof fetch;
  /** Milliseconds since the epoch. Tests pass a fixed clock. */
  readonly now?: () => number;
  /** Timeout of the key fetch. @default 3000 */
  readonly timeoutMs?: number;
}

/** Longest token accepted; a Cognito access token is about 1 KB. */
const MAX_TOKEN_LENGTH = 8192;

interface Jwk {
  readonly kty?: string;
  readonly kid?: string;
  readonly use?: string;
  readonly [member: string]: unknown;
}

export class TokenVerifier {
  private readonly issuer: string;
  private readonly tokenUse: string;
  private readonly skew: number;
  private readonly jwksUri: string;
  private readonly minRefreshMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private keys = new Map<string, KeyObject>();
  private lastAttemptAt: number | undefined;
  private inflight: Promise<void> | undefined;

  public constructor(options: TokenVerifierOptions) {
    const skew = options.clockSkewSeconds ?? 5;
    if (!Number.isFinite(skew) || skew < 0 || skew > MAX_CLOCK_SKEW_SECONDS) {
      throw new RangeError(`clockSkewSeconds must be between 0 and ${MAX_CLOCK_SKEW_SECONDS}`);
    }
    this.issuer = options.issuer;
    this.tokenUse = options.tokenUse ?? 'access';
    this.skew = skew;
    this.jwksUri = options.jwksUri ?? `${options.issuer.replace(/\/$/, '')}/.well-known/jwks.json`;
    this.minRefreshMs = (options.minRefreshSeconds ?? 10) * 1000;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 3000;
  }

  /** Verifies `token` and returns its claims, or throws {@link TokenVerificationError}. */
  public async verify(token: string): Promise<Claims> {
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) throw fail('malformed');
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] === '' || parts[1] === '' || !parts.every((p) => /^[A-Za-z0-9_-]*$/.test(p))) {
      throw fail('malformed');
    }
    const [h, p, s] = parts;
    const header = decodeJson(h);
    // The algorithm is fixed by this verifier, never taken from the token.
    if (header.alg !== 'RS256') throw fail('algorithm');
    if (typeof header.kid !== 'string' || header.kid === '') throw fail('malformed');
    const payload = decodeJson(p);

    const key = await this.keyFor(header.kid);
    const signature = Buffer.from(s, 'base64url');
    if (signature.length === 0 || !verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, signature)) {
      throw fail('signature');
    }

    const claims = payload as Claims;
    if (claims.iss !== this.issuer) throw fail('issuer');
    if (claims.token_use !== this.tokenUse) throw fail('token use');
    const nowSeconds = this.now() / 1000;
    if (typeof claims.exp !== 'number' || nowSeconds - this.skew >= claims.exp) throw fail('expired');
    if (typeof claims.nbf === 'number' && claims.nbf - this.skew > nowSeconds) throw fail('not yet valid');
    return claims;
  }

  /** The key for `kid`: from the cache, else after one refresh (rate-limited), else fail closed. */
  private async keyFor(kid: string): Promise<KeyObject> {
    if (this.keys.size === 0) {
      // Cold, or every earlier fetch failed: try now, but not more often than
      // every minRefreshSeconds, so an outage plus forged tokens is not a stream of fetches.
      // A caller that arrives while the first fetch is in flight shares it
      // instead of being refused by the rate limit that fetch just started.
      if (this.inflight === undefined && this.lastAttemptAt !== undefined && this.now() - this.lastAttemptAt < this.minRefreshMs) {
        throw fail('jwks unavailable');
      }
      await this.load();
    }
    let key = this.keys.get(kid);
    if (key === undefined && this.now() - (this.lastAttemptAt ?? 0) >= this.minRefreshMs) {
      // Unknown kid: refresh once, at most every minRefreshSeconds, so a stream
      // of forged kids cannot turn into a stream of fetches.
      await this.load();
      key = this.keys.get(kid);
    }
    if (key === undefined) throw fail('unknown kid');
    return key;
  }

  /** Fetches the key set. Concurrent callers share one request. A failure leaves the old keys in place and is not cached. */
  private load(): Promise<void> {
    this.inflight ??= this.fetchKeys().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchKeys(): Promise<void> {
    this.lastAttemptAt = this.now();
    let body: unknown;
    try {
      const response = await this.fetchImpl(this.jwksUri, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) throw new Error('status');
      body = await response.json();
    } catch {
      throw fail('jwks unavailable');
    }
    const list = (body as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(list)) throw fail('jwks unavailable');
    const keys = new Map<string, KeyObject>();
    for (const jwk of list as Jwk[]) {
      if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || (jwk.use !== undefined && jwk.use !== 'sig')) continue;
      try {
        keys.set(jwk.kid, createPublicKey({ key: jwk as never, format: 'jwk' }));
      } catch {
        // A key that does not parse is skipped: tokens that name it fail with unknown kid.
      }
    }
    this.keys = keys;
  }
}

function fail(reason: VerifyFailure): TokenVerificationError {
  return new TokenVerificationError(reason);
}

function decodeJson(segment: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw fail('malformed');
}
