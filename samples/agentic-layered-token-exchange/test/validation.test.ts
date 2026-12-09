// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Duration } from 'aws-cdk-lib';
import { LayeredTokenExchange } from '../src';
import { makeStack } from './helpers';
import { LayeredTokenExchangeProps } from '../src/props';
import { validateProps } from '../src/validation';

/** The prop path that the error names. */
function propOf(props: LayeredTokenExchangeProps): string {
  try {
    validateProps(props);
  } catch (e) {
    return (e as { prop: string }).prop;
  }
  throw new Error('expected validation to fail');
}

describe('prop validation names the prop', () => {
  const { props } = makeStack();
  const base = props;

  test('the valid props pass', () => {
    expect(() => validateProps(base)).not.toThrow();
  });

  test.each<[string, Partial<LayeredTokenExchangeProps>, string]>([
    ['empty signInClientIds', { signInClientIds: [] }, 'signInClientIds'],
    ['malformed sign-in client id', { signInClientIds: ['not a client id'] }, 'signInClientIds[0]'],
    ['no managed login domain', { userPool: { ...base.userPool, managedLoginDomain: '' } }, 'userPool.managedLoginDomain'],
    ['a URL instead of a host', { userPool: { ...base.userPool, managedLoginDomain: 'https://example.com/x' } }, 'userPool.managedLoginDomain'],
    ['empty tools', { tools: [] }, 'tools'],
    ['empty agents', { agents: [] }, 'agents'],
    ['tenant claim with a space', { tenantClaim: 'tenant id' }, 'tenantClaim'],
    ['audience equal to the agent resource server', { audience: 'agent' }, 'audience'],
    ['audience with a slash', { audience: 'a/b' }, 'audience'],
    ['validity of 4 minutes', { accessTokenValidity: Duration.minutes(4) }, 'accessTokenValidity'],
    ['validity of 61 minutes', { accessTokenValidity: Duration.minutes(61) }, 'accessTokenValidity'],
    ['validity of 5.5 minutes', { accessTokenValidity: Duration.seconds(330) }, 'accessTokenValidity'],
    ['cutoff equal to the default validity', { tokenCacheCutoffSeconds: 300 }, 'tokenCacheCutoffSeconds'],
    ['negative cutoff', { tokenCacheCutoffSeconds: -1 }, 'tokenCacheCutoffSeconds'],
    ['cutoff not below a custom validity', { accessTokenValidity: Duration.minutes(10), tokenCacheCutoffSeconds: 600 }, 'tokenCacheCutoffSeconds'],
    ['cutoff of 300 with a 10 minute validity', { accessTokenValidity: Duration.minutes(10), tokenCacheCutoffSeconds: 300 }, 'tokenCacheCutoffSeconds'],
    ['cutoff above 300 with a 10 minute validity', { accessTokenValidity: Duration.minutes(10), tokenCacheCutoffSeconds: 400 }, 'tokenCacheCutoffSeconds'],
    ['agent name with a trailing hyphen', { agents: [{ name: 'analyst-', tools: ['reports_read'] }] }, 'agents[0].name'],
    ['agent name with two hyphens in a row', { agents: [{ name: 'ana--lyst', tools: ['reports_read'] }] }, 'agents[0].name'],
  ])('%s', (_name, override, expected) => {
    expect(propOf({ ...base, ...override })).toBe(expected);
  });

  test('a cutoff of 299 with a 10 minute validity passes', () => {
    expect(() => validateProps({ ...base, accessTokenValidity: Duration.minutes(10), tokenCacheCutoffSeconds: 299 })).not.toThrow();
  });

  test('50 tools pass and 51 name tools', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...base.tools[0], name: `tool_${i}`, scope: `scope.${i}` }));
    const agents = [{ name: 'analyst', tools: ['tool_0'] }];
    expect(() => validateProps({ ...base, tools: many(50), agents })).not.toThrow();
    expect(propOf({ ...base, tools: many(51), agents })).toBe('tools');
  });

  test('an agent name with single hyphens inside passes', () => {
    expect(() => validateProps({ ...base, agents: [{ name: 'tax-analyst-2', tools: ['reports_read'] }] })).not.toThrow();
  });

  test('a scope shared by two tools names the second tool', () => {
    const tools = [base.tools[0], { ...base.tools[1], scope: base.tools[0].scope }];
    expect(propOf({ ...base, tools })).toBe('tools[1].scope');
  });

  test('a scope with a slash is refused', () => {
    const tools = [{ ...base.tools[0], scope: 'tools/reports.read' }, base.tools[1]];
    expect(propOf({ ...base, tools })).toBe('tools[0].scope');
  });

  test('a tool declared twice is refused', () => {
    const tools = [base.tools[0], { ...base.tools[1], name: base.tools[0].name }];
    expect(propOf({ ...base, tools })).toBe('tools[1].name');
  });

  test('an agent naming an unknown tool names the tool entry', () => {
    const agents = [{ name: 'analyst', tools: ['reports_read', 'nope'] }];
    expect(propOf({ ...base, agents })).toBe('agents[0].tools[1]');
  });

  test('an agent with no tools is refused', () => {
    expect(propOf({ ...base, agents: [{ name: 'analyst', tools: [] }] })).toBe('agents[0].tools');
  });

  test('an agent declared twice is refused', () => {
    const agents = [base.agents[0], { ...base.agents[1], name: base.agents[0].name }];
    expect(propOf({ ...base, agents })).toBe('agents[1].name');
  });

  test('a bad agent name is refused', () => {
    expect(propOf({ ...base, agents: [{ name: 'Analyst', tools: ['reports_read'] }] })).toBe('agents[0].name');
  });

  test('the message starts with the prop path', () => {
    expect(() => validateProps({ ...base, signInClientIds: [] })).toThrow(/^LayeredTokenExchange props\.signInClientIds: /);
  });
});

describe('the construct validates its props', () => {
  test('synth fails with the prop name', () => {
    const { stack, props } = makeStack();
    expect(() => new LayeredTokenExchange(stack, 'Bad', { ...props, tools: [] })).toThrow(/props\.tools:/);
  });
});
