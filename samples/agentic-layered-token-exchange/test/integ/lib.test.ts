// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { exchangeForm, TOKEN_EXCHANGE } from './aws';
import { brief, decodeJwt, findJwts, isJwtShaped, Recorder, scanText, scopesOf } from './lib';

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims: Record<string, unknown>): string => `${b64({ alg: 'RS256' })}.${b64(claims)}.c2lnbmF0dXJl`;

describe('JWT helpers', () => {
  it('decodes the claims and reads the scopes', () => {
    const claims = decodeJwt(jwt({ sub: 'u1', scope: 'tools/a tools/b' }));
    expect(claims.sub).toBe('u1');
    expect(scopesOf(claims)).toEqual(['tools/a', 'tools/b']);
    expect(scopesOf({})).toEqual([]);
  });

  it('refuses a text that is not a JWT', () => {
    expect(() => decodeJwt('not-a-token')).toThrow('not a JWT');
  });

  it('finds a JWT in a log line, also an unsigned one, and not a host name', () => {
    const token = jwt({ a: 1 });
    expect(findJwts(`x ${token} y`)).toEqual([token]);
    expect(findJwts(`${b64({ alg: 'none' })}.${b64({ a: 1 })}.`)).toHaveLength(1);
    expect(findJwts('https://bedrock-agentcore.us-west-2.amazonaws.com/runtimes')).toEqual([]);
    expect(isJwtShaped(token)).toBe(true);
    expect(isJwtShaped('a.b')).toBe(false);
  });

  it('keeps a token out of an evidence string', () => {
    const token = jwt({ sub: 'secret-user' });
    expect(brief(`HTTP 200 ${token}`)).toBe('HTTP 200 [jwt]');
    expect(brief('a'.repeat(500), 20)).toHaveLength(20);
  });
});

describe('scanText', () => {
  it('names which secrets a text holds and counts JWT-shaped values', () => {
    const token = jwt({ a: 1 });
    const found = scanText(`line ${token} and canary-secret`, ['canary-secret', 'absent', '']);
    expect(found.foundSecrets).toEqual([0]);
    expect(found.jwtShaped).toBe(1);
    expect(scanText('nothing here', ['x']).foundSecrets).toEqual([]);
  });
});

describe('Recorder', () => {
  it('fails a deny check that has no passing positive control in its step', () => {
    const rec = new Recorder();
    rec.step('9');
    expect(rec.deny('a refusal', true, 'HTTP 403')).toBe(false);
    expect(rec.failures).toHaveLength(1);
    expect(rec.failures[0].evidence).toContain('no passing positive control');
  });

  it('counts a deny check once a control of the same step passed', () => {
    const rec = new Recorder();
    rec.step('9');
    rec.control('honest call works', true);
    expect(rec.deny('a refusal', true)).toBe(true);
    expect(rec.deny('a call that was not refused', false)).toBe(false);
    expect(rec.failures.map((r) => r.check)).toEqual(['a call that was not refused']);
  });

  it('does not carry a control from one step to the next, and a failed control does not count', () => {
    const rec = new Recorder();
    rec.step('9');
    rec.control('honest call works', true);
    rec.step('10');
    expect(rec.deny('a refusal', true)).toBe(false);
    rec.step('11');
    rec.control('honest call works', false);
    expect(rec.deny('a refusal', true)).toBe(false);
  });

  it('prints one tab-separated line per row, with the evidence on one line', () => {
    const rec = new Recorder();
    rec.step('2');
    rec.pass('ready', 'two\nlines');
    rec.skip('later', 'not built');
    expect(rec.table().split('\n')).toEqual(['2\tPASS\tready\ttwo lines', '2\tSKIP\tlater\tnot built']);
  });
});

describe('exchangeForm', () => {
  it('builds a delegation exchange with the actor and the audience', () => {
    const form = exchangeForm('s', { actor: 'a', audience: 'tools', scope: 'tools/x' });
    expect(form).toMatchObject({ grant_type: TOKEN_EXCHANGE, subject_token: 's', actor_token: 'a', audience: 'tools', scope: 'tools/x' });
  });

  it('leaves out the actor, the audience and the scope when none is given', () => {
    const form = exchangeForm('s');
    expect(Object.keys(form).sort()).toEqual(['grant_type', 'subject_token', 'subject_token_type']);
  });
});
