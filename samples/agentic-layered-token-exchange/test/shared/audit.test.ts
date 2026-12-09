// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { buildAuditLine, MAX_VALUE_LENGTH, REDACTED, writeAuditLine } from '../../src/shared/audit';
import { AuditLine } from '../../src/shared/types';

const line: AuditLine = {
  hop: 'tool-ingress',
  decision: 'exchanged',
  user: 'user-a',
  tenant: 'A',
  agent: 'agentclient1',
  scope: 'tools/reports.read',
  jti_in: '11111111-1111-1111-1111-111111111111',
  jti_out: '22222222-2222-2222-2222-222222222222',
  requestId: 'req-1',
};

/** A token-shaped string made of fixed filler, not a real token. */
const fakeJwt = `${'a'.repeat(20)}.${'b'.repeat(40)}.${'c'.repeat(20)}`;

describe('audit helper', () => {
  test('writes one JSON object per line to the writer, newline terminated', () => {
    const out: string[] = [];
    writeAuditLine(line, (t) => out.push(t));
    expect(out).toHaveLength(1);
    expect(out[0].endsWith('\n')).toBe(true);
    expect(JSON.parse(out[0])).toEqual(line);
  });

  test('the default writer is process.stdout.write, not console.log', () => {
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      writeAuditLine(line);
      expect(stdout).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
      expect(JSON.parse(String(stdout.mock.calls[0][0]))).toEqual(line);
    } finally {
      stdout.mockRestore();
      log.mockRestore();
    }
  });

  test('fields are top-level, so a log rule can key on $.tenant', () => {
    expect(Object.keys(buildAuditLine(line))).toEqual(expect.arrayContaining(['hop', 'decision', 'tenant', 'jti_in', 'jti_out']));
  });

  test('keeps the identifiers and drops every other key', () => {
    const extra = { ...line, access_token: fakeJwt, email: 'a@example.com', claims: { sub: 'x' } } as unknown as AuditLine;
    const safe = buildAuditLine(extra) as unknown as Record<string, unknown>;
    expect(Object.keys(safe).sort()).toEqual(Object.keys(line).sort());
    expect(JSON.stringify(safe)).not.toContain('a@example.com');
  });

  test('redacts a value that has the shape of a token, in any field', () => {
    for (const field of ['user', 'tenant', 'agent', 'scope', 'jti_in', 'jti_out', 'requestId'] as const) {
      const safe = buildAuditLine({ ...line, [field]: fakeJwt });
      expect(safe[field]).toBe(REDACTED);
      expect(JSON.stringify(safe)).not.toContain(fakeJwt);
    }
  });

  test('truncates a long value', () => {
    const safe = buildAuditLine({ ...line, user: 'x'.repeat(5000) });
    expect(safe.user).toHaveLength(MAX_VALUE_LENGTH);
  });

  test('a refusal carries its reason', () => {
    const safe = buildAuditLine({ hop: 'tool-ingress', decision: 'refused', reason: 'agent mismatch', tenant: 'B' });
    expect(safe).toEqual({ hop: 'tool-ingress', decision: 'refused', reason: 'agent mismatch', tenant: 'B' });
  });

  test('a value that is not a string is dropped', () => {
    const safe = buildAuditLine({ ...line, user: 42 as unknown as string });
    expect(safe.user).toBeUndefined();
  });
});
