// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { RUNTIME_HEADER_ALLOWLIST, runtimeProps } from '../../src/agent-ingress/runtime-props';

const base = { name: 'lte_echo', containerUri: 'example.invalid/image:tag', roleArn: 'role-arn' };

describe('runtimeProps', () => {
  const props = runtimeProps(base);

  test('platform version V2, HTTP protocol, container image', () => {
    expect(props.platformVersion).toBe('V2');
    expect(props.protocolConfiguration).toBe('HTTP');
    expect(props.agentRuntimeArtifact).toEqual({ containerConfiguration: { containerUri: base.containerUri } });
    expect(props.roleArn).toBe(base.roleArn);
  });

  test('IAM inbound auth: no authorizer configuration', () => {
    expect(props.authorizerConfiguration).toBeUndefined();
  });

  test('the header allowlist is exactly the two custom token headers', () => {
    expect(props.requestHeaderConfiguration).toEqual({
      requestHeaderAllowlist: [
        'X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token',
        'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token',
      ],
    });
    expect(RUNTIME_HEADER_ALLOWLIST).toHaveLength(2);
  });

  test('the allowlist given to a Runtime is a copy', () => {
    const list = (props.requestHeaderConfiguration as { requestHeaderAllowlist: string[] }).requestHeaderAllowlist;
    list.push('x');
    expect(RUNTIME_HEADER_ALLOWLIST).toHaveLength(2);
  });

  test('environment variables are copied, and absent when none are given', () => {
    expect(props.environmentVariables).toBeUndefined();
    expect(runtimeProps({ ...base, environment: { TOOL_GATEWAY_URL: 'https://example.invalid/' } }).environmentVariables)
      .toEqual({ TOOL_GATEWAY_URL: 'https://example.invalid/' });
  });

  test.each(['1abc', 'has-hyphen', '', 'a'.repeat(49), 'with space'])('refuses the name %j', (name) => {
    expect(() => runtimeProps({ ...base, name })).toThrow(/Runtime name/);
  });

  test('accepts a 48 character name', () => {
    expect(() => runtimeProps({ ...base, name: `a${'b'.repeat(47)}` })).not.toThrow();
  });
});
