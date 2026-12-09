// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createSign, generateKeyPairSync, KeyObject } from 'node:crypto';
import { MAX_CLOCK_SKEW_SECONDS, TokenVerificationError, TokenVerifier } from '../../src/shared/verify-token';

// Keys are generated for the test; no real token or real key is used.
const ISSUER = 'https://cognito-idp.eu-central-1.example.com/pool-one';
const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;

interface TestKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: Record<string, unknown>;
}

function makeKey(kid: string): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function sign(key: TestKey, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const h = b64({ alg: 'RS256', kid: key.kid, ...header });
  const p = b64({ iss: ISSUER, token_use: 'access', sub: 'user-a', exp: NOW + 300, ...claims });
  const signature = createSign('RSA-SHA256').update(`${h}.${p}`).sign(key.privateKey).toString('base64url');
  return `${h}.${p}.${signature}`;
}

function jwksResponse(...keys: TestKey[]): Response {
  return new Response(JSON.stringify({ keys: keys.map((k) => k.jwk) }), { status: 200 });
}

function setup(...keys: TestKey[]) {
  const state = { keys, fail: false, calls: 0, now: NOW_MS };
  const fetchDouble = jest.fn(async () => {
    state.calls += 1;
    if (state.fail) throw new Error('network down');
    return jwksResponse(...state.keys);
  });
  const verifier = new TokenVerifier({
    issuer: ISSUER,
    fetch: fetchDouble as unknown as typeof fetch,
    now: () => state.now,
    minRefreshSeconds: 10,
  });
  return { state, verifier, fetchDouble };
}

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(TokenVerificationError);
    return (e as TokenVerificationError).reason;
  }
  throw new Error('expected the token to be refused');
}

describe('TokenVerifier', () => {
  const key = makeKey('kid-1');

  test('accepts a valid RS256 access token and returns its claims', async () => {
    const { verifier } = setup(key);
    const claims = await verifier.verify(sign(key, { tenant_id: 'A', client_id: 'signinclient1' }));
    expect(claims).toMatchObject({ sub: 'user-a', tenant_id: 'A', token_use: 'access' });
  });

  test('refuses an unsigned token (alg none, empty signature)', async () => {
    const { verifier, fetchDouble } = setup(key);
    const token = `${b64({ alg: 'none', kid: key.kid })}.${b64({ iss: ISSUER, token_use: 'access', exp: NOW + 300 })}.`;
    expect(await reason(verifier.verify(token))).toBe('algorithm');
    expect(fetchDouble).not.toHaveBeenCalled(); // refused before any key work
  });

  test.each(['HS256', 'RS384', 'ES256', 'none', 'RS256 '])('refuses alg %p', async (alg) => {
    const { verifier } = setup(key);
    expect(await reason(verifier.verify(sign(key, {}, { alg })))).toBe('algorithm');
  });

  test('refuses a token signed by another key under a known kid', async () => {
    const { verifier } = setup(key);
    const forger = makeKey('kid-1');
    expect(await reason(verifier.verify(sign(forger)))).toBe('signature');
  });

  test('refuses a changed payload', async () => {
    const { verifier } = setup(key);
    const [h, , s] = sign(key).split('.');
    const forged = `${h}.${b64({ iss: ISSUER, token_use: 'access', sub: 'user-b', exp: NOW + 300 })}.${s}`;
    expect(await reason(verifier.verify(forged))).toBe('signature');
  });

  test('refuses a wrong issuer', async () => {
    const { verifier } = setup(key);
    expect(await reason(verifier.verify(sign(key, { iss: 'https://cognito-idp.eu-central-1.example.com/pool-two' })))).toBe('issuer');
  });

  test('refuses a wrong token_use', async () => {
    const { verifier } = setup(key);
    expect(await reason(verifier.verify(sign(key, { token_use: 'id' })))).toBe('token use');
  });

  test('refuses an expired token, with the skew bounded', async () => {
    const { verifier } = setup(key);
    expect(await reason(verifier.verify(sign(key, { exp: NOW - 60 })))).toBe('expired');
    // inside the default 5 s skew the token still counts
    await expect(verifier.verify(sign(key, { exp: NOW - 3 }))).resolves.toBeDefined();
    expect(await reason(verifier.verify(sign(key, { exp: NOW - 5 })))).toBe('expired');
  });

  test('refuses a token with no exp', async () => {
    const { verifier } = setup(key);
    const [h] = sign(key).split('.');
    const p = b64({ iss: ISSUER, token_use: 'access' });
    const signature = createSign('RSA-SHA256').update(`${h}.${p}`).sign(key.privateKey).toString('base64url');
    expect(await reason(verifier.verify(`${h}.${p}.${signature}`))).toBe('expired');
  });

  test('refuses a token that is not valid yet', async () => {
    const { verifier } = setup(key);
    expect(await reason(verifier.verify(sign(key, { nbf: NOW + 120 })))).toBe('not yet valid');
  });

  test('refuses a skew above the bound', () => {
    expect(() => new TokenVerifier({ issuer: ISSUER, clockSkewSeconds: MAX_CLOCK_SKEW_SECONDS + 1 })).toThrow(RangeError);
    expect(() => new TokenVerifier({ issuer: ISSUER, clockSkewSeconds: -1 })).toThrow(RangeError);
  });

  test.each(['', 'abc', 'a.b', 'a.b.c.d', '..', 'a b.c.d'])('refuses malformed token %p', async (token) => {
    const { verifier } = setup(key);
    expect(await reason(verifier.verify(token))).toBe('malformed');
  });

  test('refuses a token with no kid', async () => {
    const { verifier } = setup(key);
    const h = b64({ alg: 'RS256' });
    const p = b64({ iss: ISSUER });
    expect(await reason(verifier.verify(`${h}.${p}.c2ln`))).toBe('malformed');
  });

  describe('keys', () => {
    test('an unknown kid refreshes the key set once, then fails closed', async () => {
      const { verifier, fetchDouble, state } = setup(key);
      await verifier.verify(sign(key)); // loads the set: one fetch
      expect(fetchDouble).toHaveBeenCalledTimes(1);
      state.now += 11_000; // past the minimum refresh interval
      const stranger = makeKey('kid-unknown');
      expect(await reason(verifier.verify(sign(stranger)))).toBe('unknown kid');
      expect(fetchDouble).toHaveBeenCalledTimes(2); // one refresh, no more
    });

    test('forged kids cannot cause a fetch per request', async () => {
      const { verifier, fetchDouble, state } = setup(key);
      await verifier.verify(sign(key));
      state.now += 11_000;
      const stranger = makeKey('kid-unknown');
      for (let i = 0; i < 5; i++) expect(await reason(verifier.verify(sign(stranger)))).toBe('unknown kid');
      expect(fetchDouble).toHaveBeenCalledTimes(2);
    });

    test('a rotated key is picked up by the refresh', async () => {
      const { verifier, state } = setup(key);
      await verifier.verify(sign(key));
      const next = makeKey('kid-2');
      state.keys = [key, next];
      state.now += 11_000;
      await expect(verifier.verify(sign(next))).resolves.toBeDefined();
    });

    test('a JWKS fetch failure fails closed, and a call after minRefreshSeconds retries', async () => {
      const { verifier, state } = setup(key);
      state.fail = true;
      expect(await reason(verifier.verify(sign(key)))).toBe('jwks unavailable');
      state.fail = false;
      state.now += 11_000;
      await expect(verifier.verify(sign(key))).resolves.toBeDefined();
    });

    test('while the key endpoint is down, a cold verifier does not fetch per request', async () => {
      const { verifier, state, fetchDouble } = setup(key);
      state.fail = true;
      for (let i = 0; i < 5; i++) expect(await reason(verifier.verify(sign(key)))).toBe('jwks unavailable');
      expect(fetchDouble).toHaveBeenCalledTimes(1);
      state.now += 11_000;
      expect(await reason(verifier.verify(sign(key)))).toBe('jwks unavailable');
      expect(fetchDouble).toHaveBeenCalledTimes(2);
    });

    test('two concurrent calls on a cold verifier share one fetch and both succeed', async () => {
      const { verifier, fetchDouble } = setup(key);
      const results = await Promise.all([verifier.verify(sign(key)), verifier.verify(sign(key))]);
      expect(results).toHaveLength(2);
      expect(fetchDouble).toHaveBeenCalledTimes(1);
    });

    test('two concurrent calls on a cold verifier both fail closed when the shared fetch fails', async () => {
      const { verifier, state, fetchDouble } = setup(key);
      state.fail = true;
      const reasons = await Promise.all([reason(verifier.verify(sign(key))), reason(verifier.verify(sign(key)))]);
      expect(reasons).toEqual(['jwks unavailable', 'jwks unavailable']);
      expect(fetchDouble).toHaveBeenCalledTimes(1);
    });

    // Spec 5.1: a key fetch that fails is an upstream failure (the interceptors
    // map 'jwks unavailable' to `upstream failure`, 502), not an invalid token.
    // This holds for an unknown kid too: while the key set cannot be refreshed,
    // the verifier cannot tell a forged kid from a rotated one, so it does not
    // call the token invalid.
    test('an unknown kid whose refresh fails is jwks unavailable, not unknown kid', async () => {
      const { verifier, state } = setup(key);
      await verifier.verify(sign(key));
      state.fail = true;
      state.now += 11_000;
      expect(await reason(verifier.verify(sign(makeKey('kid-rotated'))))).toBe('jwks unavailable');
    });

    test('a refresh failure keeps the keys that were loaded', async () => {
      const { verifier, state } = setup(key);
      await verifier.verify(sign(key));
      state.fail = true;
      state.now += 11_000;
      expect(await reason(verifier.verify(sign(makeKey('kid-x'))))).toBe('jwks unavailable');
      await expect(verifier.verify(sign(key))).resolves.toBeDefined();
    });

    test('an HTTP error or a body without keys fails closed', async () => {
      const bad = [new Response('{}', { status: 500 }), new Response('{"nokeys":true}', { status: 200 }), new Response('not json', { status: 200 })];
      for (const response of bad) {
        const verifier = new TokenVerifier({ issuer: ISSUER, fetch: (async () => response) as unknown as typeof fetch, now: () => NOW_MS });
        expect(await reason(verifier.verify(sign(key)))).toBe('jwks unavailable');
      }
    });

    test('a non-RSA key in the set is ignored', async () => {
      const ec = { kty: 'EC', kid: 'kid-1', crv: 'P-256', x: 'AAAA', y: 'AAAA' };
      const verifier = new TokenVerifier({
        issuer: ISSUER,
        fetch: (async () => new Response(JSON.stringify({ keys: [ec] }), { status: 200 })) as unknown as typeof fetch,
        now: () => NOW_MS,
      });
      expect(await reason(verifier.verify(sign(key)))).toBe('unknown kid');
    });

    test('the key set is read from the issuer by default', async () => {
      const { verifier, fetchDouble } = setup(key);
      await verifier.verify(sign(key));
      expect((fetchDouble.mock.calls[0] as unknown as [string])[0]).toBe(`${ISSUER}/.well-known/jwks.json`);
    });
  });
});
