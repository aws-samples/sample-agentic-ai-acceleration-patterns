// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { toolNaming } from '../../src/tool-gateway/tool-naming';

describe('toolNaming', () => {
  test.each([
    ['reports_read', 'reports-read', 'reports_read', ['reports_read', 'reports-read___reports_read']],
    ['billing.read', 'billing-read', 'billing.read', ['billing.read', 'billing-read___billing.read']],
    ['a__b--c', 'a-b-c', 'a__b--c', ['a__b--c', 'a-b-c___a__b--c']],
    ['search', 'search', 'search', ['search', 'search___search']],
  ])('a bare name %s becomes the target %s', (declared, targetName, operation, listedNames) => {
    expect(toolNaming(declared)).toEqual({ targetName, operation, listedNames });
  });

  test('a name that already holds the prefix is taken as the listed name', () => {
    expect(toolNaming('crm-target___lookup_account')).toEqual({ targetName: 'crm-target', operation: 'lookup_account', listedNames: ['crm-target___lookup_account'] });
  });

  test.each(['bad_target___x', 'a--b___x', '-a___x', 'a___'])('a prefixed name with a target part that is not a target name is refused: %s', (declared) => {
    expect(() => toolNaming(declared)).toThrow(/Tool name/);
  });

  test('a name that has no letters or digits cannot be a target', () => {
    expect(() => toolNaming('__')).toThrow(/cannot be turned into a gateway target name/);
  });

  test('a target name over 100 characters is refused', () => {
    expect(() => toolNaming('a'.repeat(101))).toThrow(/Tool name/);
  });
});
