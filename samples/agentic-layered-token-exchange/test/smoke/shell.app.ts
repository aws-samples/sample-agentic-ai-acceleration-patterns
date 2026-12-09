// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// CDK app of the U-2 sub-step 2 smoke. Not part of the sample's deployment
// (src/main.ts is). Three gateway stacks, all from AgentGatewayShellStack, and
// an opt-in probe role:
//
// - LteSmokeShell: the sample's own agent gateway shell (placeholder interceptor).
// - LteSmokeThrow: a test-only agent gateway whose interceptor throws.
// - LteSmokeSleep: a test-only agent gateway whose interceptor sleeps past its timeout.
// - LteSmokeProbe (only with `stacks=...,probe`): a throwaway role with a broad
//   `bedrock-agentcore` identity policy, assumable by any principal of the account.
//
// The test-only gateways differ from the shell in the interceptor code and
// timeout only; their Runtimes come from the same props helper.
//
//   npx cdk deploy --app 'npx ts-node -P tsconfig.json --prefer-ts-exts test/smoke/shell.app.ts' \
//     -c discoveryUrl=<pool discovery URL> -c signInClientId=<app client id> LteSmokeShell
//
// Context: discoveryUrl and signInClientId (from scripts/smoke/producer-token.sh up).
// Optional: stacks=shell,throw,sleep (default all three).

import { App, CfnOutput, Duration, Stack } from 'aws-cdk-lib';
import { AccountRootPrincipal, PolicyStatement, Role } from 'aws-cdk-lib/aws-iam';
import { AgentGatewayShellStack } from '../../src/agent-ingress/agent-gateway-shell';

// A call that carries the header `x-smoke-control` gets a working interceptor
// (the same forward as the shell's placeholder), so the smoke can show, on the
// very gateway under test, that the Runtime's log records a call that does
// reach it. Every other call hits the failure.
const CONTROL_FORWARD = `
function isControl(event) {
  const headers = event.http.gatewayRequest.headers || {};
  return Object.keys(headers).some((name) => name.toLowerCase() === 'x-smoke-control');
}
function forward(event) {
  const incoming = event.http.gatewayRequest.headers || {};
  const headers = {};
  for (const name of Object.keys(incoming)) {
    const lower = name.toLowerCase();
    if (lower === 'content-type' || lower === 'accept') headers[lower] = incoming[name];
  }
  headers['X-Amzn-Bedrock-AgentCore-Runtime-Session-Id'] = 'smoke-control-session-000000000000000000';
  headers['X-Amzn-Bedrock-AgentCore-Runtime-User-Id'] = 'smoke-control-user';
  return {
    interceptorOutputVersion: '1.0',
    http: { transformedGatewayRequest: { headers, body: event.http.gatewayRequest.body } },
  };
}
`;

const THROW_INTERCEPTOR = `${CONTROL_FORWARD}
exports.handler = async (event) => {
  if (isControl(event)) return forward(event);
  throw new Error('smoke: the interceptor throws');
};
`;

/** Sleeps well past the function timeout of 3 seconds. */
const SLEEP_INTERCEPTOR = `${CONTROL_FORWARD}
exports.handler = async (event) => {
  if (isControl(event)) return forward(event);
  await new Promise((resolve) => setTimeout(resolve, 20000));
  return forward(event);
};
`;

function output(stack: AgentGatewayShellStack): void {
  new CfnOutput(stack, 'GatewayUrl', { value: stack.gateway.url });
  new CfnOutput(stack, 'GatewayId', { value: stack.gateway.gateway.attrGatewayIdentifier });
  new CfnOutput(stack, 'RuntimeId', { value: stack.runtime.attrAgentRuntimeId });
  new CfnOutput(stack, 'RuntimeArn', { value: stack.runtime.attrAgentRuntimeArn });
  new CfnOutput(stack, 'GatewayRoleArn', { value: stack.gateway.role.roleArn });
}

const app = new App();
const discoveryUrl = app.node.tryGetContext('discoveryUrl') as string | undefined;
const clientId = app.node.tryGetContext('signInClientId') as string | undefined;
if (discoveryUrl === undefined || clientId === undefined) {
  throw new Error('context discoveryUrl and signInClientId are required (scripts/smoke/producer-token.sh up writes them)');
}
const wanted = new Set(String(app.node.tryGetContext('stacks') ?? 'shell,throw,sleep').split(','));
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
const skip = app.node.tryGetContext('skipPolicies') === 'true';
const description = app.node.tryGetContext('runtimeDescription') as string | undefined;
const common = {
  env, discoveryUrl, signInClientIds: [clientId], testSkipRuntimePolicies: skip, runtimeDescription: description,
};

if (wanted.has('probe')) {
  // A throwaway role with a broad bedrock-agentcore identity policy, so only a
  // resource policy can refuse it (spec R-15, statement B). Owned by a stack, so
  // the teardown removes it.
  const probe = new Stack(app, 'LteSmokeProbe', { env });
  const role = new Role(probe, 'ProbeRole', { assumedBy: new AccountRootPrincipal() });
  role.addToPolicy(new PolicyStatement({ actions: ['bedrock-agentcore:*'], resources: ['*'] }));
  new CfnOutput(probe, 'ProbeRoleArn', { value: role.roleArn });
}
if (wanted.has('shell')) output(new AgentGatewayShellStack(app, 'LteSmokeShell', common));
if (wanted.has('throw')) {
  output(new AgentGatewayShellStack(app, 'LteSmokeThrow', {
    ...common,
    testInterceptor: { code: THROW_INTERCEPTOR, timeout: Duration.seconds(3) },
  }));
}
if (wanted.has('sleep')) {
  output(new AgentGatewayShellStack(app, 'LteSmokeSleep', {
    ...common,
    testInterceptor: { code: SLEEP_INTERCEPTOR, timeout: Duration.seconds(3) },
  }));
}
