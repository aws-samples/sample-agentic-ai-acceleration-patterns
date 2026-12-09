// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { deriveSessionId, deriveUserId, readConversationId } from '../../src/shared/session';

// Expected values are the SHA-256 of the length-prefixed text in the comment,
// computed outside this code base (sha256sum over the exact string).

describe('deriveSessionId (R-16)', () => {
  test.each<[string, [string, string, string, string], string]>([
    ['plain values', ['A', 'u1', 'c1', 'default'], 'b792d6895a00786d49aebe87b65740701e9e7e873c959efe674f59cad9ea64bf'], // 1:A2:u12:c17:default
    ['values that hold the separator and digits', ['1:A', '2:b', 'c1', 'x'], '945e5f14ed41ed411c1038d35784b6d44a1a58b4f9355af390c3ef54fa6b0727'], // 3:1:A3:2:b2:c11:x
    ['a multi-byte value is counted in bytes', ['é', 'u1', 'c1', 'abc'], '1dea6bf8ee1c9ea0504a940fc22ed4d9e1196ee146a55676757aefc479b58edb'], // 2:é2:u12:c13:abc
    ['a conversation id with every allowed character class', ['A', 'u1', 'c1', 'conv-1_Z9a0b'], '36cd1640c58248155abca33c5f0697019a19172cb531f72b7f847a0442f4de43'], // 1:A2:u12:c112:conv-1_Z9a0b
  ])('%s', (_name, [tenant, sub, client, conversation], expected) => {
    expect(deriveSessionId(tenant, sub, client, conversation)).toBe(expected);
  });

  test('the id is 64 lower-case hex characters, above the platform minimum of 33', () => {
    expect(deriveSessionId('A', 'u1', 'c1', 'default')).toMatch(/^[0-9a-f]{64}$/);
  });

  test('moving a boundary between two fields changes the id', () => {
    const base = deriveSessionId('ab', 'c', 'd', 'e');
    expect(deriveSessionId('a', 'bc', 'd', 'e')).not.toBe(base);
    expect(deriveSessionId('ab', 'cd', '', 'e')).not.toBe(deriveSessionId('ab', 'c', 'd', 'e'));
  });

  test('values built from digits and colons do not collide', () => {
    const ids = [
      deriveSessionId('1', '2:3', 'c', 'x'),
      deriveSessionId('1:2', '3', 'c', 'x'),
      deriveSessionId('1:2:3', '', 'c', 'x'),
      deriveSessionId('', '1:2:3', 'c', 'x'),
      deriveSessionId('11:2', '3', 'c', 'x'),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('tenants A and B with the same user and conversation get different ids', () => {
    expect(deriveSessionId('A', 'u1', 'c1', 'default')).not.toBe(deriveSessionId('B', 'u1', 'c1', 'default'));
  });

  test('a different conversation id gives a different session', () => {
    expect(deriveSessionId('A', 'u1', 'c1', 'one')).not.toBe(deriveSessionId('A', 'u1', 'c1', 'two'));
  });
});

describe('deriveUserId (R-16)', () => {
  test.each<[string, [string, string], string]>([
    ['plain values', ['A', 'u1'], '343d10caa115716aabf36d741368c60bbdd032c8d28df6a51adf7edcc8de228c'], // 1:A2:u1
    ['values that hold the separator and digits', ['1:A', '2:b'], 'c0852de5069af527c4d10d2f6541b2be8859ab6a8f8ebb3863a88d7f99b952e8'], // 3:1:A3:2:b
  ])('%s', (_name, [tenant, sub], expected) => {
    expect(deriveUserId(tenant, sub)).toBe(expected);
  });

  test('a fixed length and character set, with no tenant or user value in it', () => {
    const id = deriveUserId('tenant-A', 'user-sub');
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toContain('tenant');
  });

  test('moving a boundary between tenant and user changes the id', () => {
    expect(deriveUserId('ab', 'c')).not.toBe(deriveUserId('a', 'bc'));
    expect(deriveUserId('1', '2:3')).not.toBe(deriveUserId('1:2', '3'));
  });

  test('differs from the session id of the same user', () => {
    expect(deriveUserId('A', 'u1')).not.toBe(deriveSessionId('A', 'u1', 'c1', 'default'));
  });
});

describe('readConversationId (R-16)', () => {
  test('no header means default', () => {
    expect(readConversationId(null)).toBe('default');
  });

  test.each(['a', 'conv-1_Z', 'A'.repeat(64), '0'])('accepts %s', (value) => {
    expect(readConversationId(value)).toBe(value);
  });

  test.each<[string, string | readonly string[]]>([
    ['65 characters', 'a'.repeat(65)],
    ['a space', 'a b'],
    ['a slash', 'a/b'],
    ['empty', ''],
    ['a newline', 'a\nb'],
    ['a trailing newline', 'ab\n'],
    ['a non-ASCII letter', 'é'],
    ['repeated', ['one', 'two']],
    ['repeated with the same value', ['one', 'one']],
    ['an empty list', []],
  ])('refuses %s', (_name, value) => {
    expect(readConversationId(value)).toBeUndefined();
  });

  test('a list of exactly one valid value is that value', () => {
    expect(readConversationId(['one'])).toBe('one');
  });
});
