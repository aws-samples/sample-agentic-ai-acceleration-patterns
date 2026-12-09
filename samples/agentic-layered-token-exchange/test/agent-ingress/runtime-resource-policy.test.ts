// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import {
  buildRuntimeResourcePolicy,
  CONTROL_PLANE_ACTIONS,
  DATA_PLANE_ACTIONS,
  defaultEndpointArn,
  GATEWAY_INVOKE_ACTIONS,
  PolicyStatementJson,
  STOP_SESSION_ACTION,
} from '../../src/agent-ingress/runtime-resource-policy';

const RUNTIME = 'runtime-arn';
const ENDPOINT = 'endpoint-arn';
const GATEWAY_ROLE = 'gateway-role-arn';
const OPERATOR_ROLE = 'operator-role-arn';

const statement = (sid: string, statements: readonly PolicyStatementJson[]) => statements.find((s) => s.Sid === sid);

describe('with sessionOperatorRole unset', () => {
  const policy = buildRuntimeResourcePolicy({ runtimeArn: RUNTIME, endpointArn: ENDPOINT, gatewayRoleArn: GATEWAY_ROLE });

  test('two statements: A and B', () => {
    expect(policy.Version).toBe('2012-10-17');
    expect(policy.Statement.map((s) => s.Sid)).toEqual(['AllowGatewayInvoke', 'DenyDataPlaneExceptGateway']);
  });

  test('A allows the gateway role the two invoke actions on the Runtime and its endpoint', () => {
    expect(statement('AllowGatewayInvoke', policy.Statement)).toEqual({
      Sid: 'AllowGatewayInvoke',
      Effect: 'Allow',
      Principal: { AWS: GATEWAY_ROLE },
      Action: ['bedrock-agentcore:InvokeAgentRuntime', 'bedrock-agentcore:InvokeAgentRuntimeForUser'],
      Resource: [RUNTIME, ENDPOINT],
    });
  });

  test('B is a Deny with NotAction and StringNotEquals on aws:PrincipalArn, and no NotPrincipal', () => {
    const b = statement('DenyDataPlaneExceptGateway', policy.Statement)!;
    expect(b.Effect).toBe('Deny');
    expect(b.Principal).toBe('*');
    expect(b.NotAction).toEqual(CONTROL_PLANE_ACTIONS);
    expect(b.Action).toBeUndefined();
    expect(b.Resource).toEqual([RUNTIME, ENDPOINT]);
    expect(b.Condition).toEqual({ StringNotEquals: { 'aws:PrincipalArn': [GATEWAY_ROLE] } });
    expect(JSON.stringify(policy)).not.toContain('NotPrincipal');
  });

  test('the operator role appears nowhere and there is no statement C', () => {
    expect(JSON.stringify(policy)).not.toContain(OPERATOR_ROLE);
    expect(statement('DenyInvokeForOperator', policy.Statement)).toBeUndefined();
  });
});

describe('with sessionOperatorRole set', () => {
  const policy = buildRuntimeResourcePolicy({
    runtimeArn: RUNTIME, endpointArn: ENDPOINT, gatewayRoleArn: GATEWAY_ROLE, operatorRoleArn: OPERATOR_ROLE,
  });

  test('three statements: A, B and C', () => {
    expect(policy.Statement.map((s) => s.Sid)).toEqual(['AllowGatewayInvoke', 'DenyDataPlaneExceptGateway', 'DenyInvokeForOperator']);
  });

  test('B exempts the gateway role and the operator role, and keeps its shape', () => {
    const b = statement('DenyDataPlaneExceptGateway', policy.Statement)!;
    expect(b.Effect).toBe('Deny');
    expect(b.NotAction).toEqual(CONTROL_PLANE_ACTIONS);
    expect(b.Condition).toEqual({ StringNotEquals: { 'aws:PrincipalArn': [GATEWAY_ROLE, OPERATOR_ROLE] } });
  });

  test('C denies the operator role every action except StopRuntimeSession and the control plane', () => {
    expect(statement('DenyInvokeForOperator', policy.Statement)).toEqual({
      Sid: 'DenyInvokeForOperator',
      Effect: 'Deny',
      Principal: '*',
      NotAction: [STOP_SESSION_ACTION, ...CONTROL_PLANE_ACTIONS],
      Resource: [RUNTIME, ENDPOINT],
      Condition: { StringEquals: { 'aws:PrincipalArn': [OPERATOR_ROLE] } },
    });
  });

  test('no NotPrincipal in either state', () => {
    expect(JSON.stringify(policy)).not.toContain('NotPrincipal');
  });

  test('A still names the gateway role only', () => {
    expect(statement('AllowGatewayInvoke', policy.Statement)!.Principal).toEqual({ AWS: GATEWAY_ROLE });
  });
});

describe('the action lists', () => {
  test('the eight data-plane actions of R-15', () => {
    expect([...DATA_PLANE_ACTIONS].sort()).toEqual([
      'bedrock-agentcore:GetAgentCard',
      'bedrock-agentcore:GetRuntimeProtectedResourceMetadata',
      'bedrock-agentcore:InvokeAgentRuntime',
      'bedrock-agentcore:InvokeAgentRuntimeCommand',
      'bedrock-agentcore:InvokeAgentRuntimeCommandShell',
      'bedrock-agentcore:InvokeAgentRuntimeForUser',
      'bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStream',
      'bedrock-agentcore:StopRuntimeSession',
    ]);
  });

  test('B denies every data-plane action: none is on the control-plane list', () => {
    for (const action of DATA_PLANE_ACTIONS) expect(CONTROL_PLANE_ACTIONS).not.toContain(action);
  });

  test('the gateway role holds the two invoke actions, and they are data-plane actions', () => {
    expect(GATEWAY_INVOKE_ACTIONS).toHaveLength(2);
    for (const action of GATEWAY_INVOKE_ACTIONS) expect(DATA_PLANE_ACTIONS).toContain(action);
  });

  test('every control-plane action is a bedrock-agentcore action, listed once', () => {
    for (const action of CONTROL_PLANE_ACTIONS) expect(action).toMatch(/^bedrock-agentcore:[A-Za-z]+$/);
    expect(new Set(CONTROL_PLANE_ACTIONS).size).toBe(CONTROL_PLANE_ACTIONS.length);
  });
});

test('the endpoint ARN is the Runtime ARN with the DEFAULT endpoint', () => {
  expect(defaultEndpointArn(RUNTIME)).toBe('runtime-arn/runtime-endpoint/DEFAULT');
});
