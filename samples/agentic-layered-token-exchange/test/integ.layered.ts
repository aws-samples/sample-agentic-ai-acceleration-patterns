// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * The integration test app (specification §10, integration-test.md, ADR-0022).
 * `scripts/integ.sh` deploys these stacks with the CDK CLI, `test/integ/run.ts`
 * runs the steps against them, and the script destroys them.
 *
 * | Stack               | Content                                                                                                  |
 * |---------------------|----------------------------------------------------------------------------------------------------------|
 * | `LteIntegRoles`     | three throwaway roles: the test role (steps 19, 22), the second role and the session operator role (19) |
 * | `LteIntegDemo`      | the demo stack: login domain, the construct, two agents, two tools, the one parameter                    |
 * | `LteIntegTestOnly`  | the test-only tool gateway and its interceptor (step 17)                                                 |
 * | `LteIntegThrow`     | a test-only agent gateway whose interceptor throws, and its Runtime (step 17 a)                          |
 * | `LteIntegSleep`     | a test-only agent gateway whose interceptor sleeps past its timeout, and its Runtime (step 17 b)         |
 * | `LteIntegRuntime`   | a test-only Runtime with a resource policy that allows the test role (step 22)                           |
 *
 * None of the test-only resources is in the construct, in its `agents` list or
 * a target of the sample's own gateways; each is built from the sample's own
 * code (the gateway sub-constructs, the Runtime props helper) with the
 * interceptor, the target or the policy as the only input that differs. The
 * app publishes nothing but the demo stack's one parameter (ADR-0009): the
 * run reads the handles below from the stacks' outputs.
 *
 * Context: `runId` (tags every stack). Environment: CDK_DEFAULT_ACCOUNT and
 * CDK_DEFAULT_REGION.
 */

import { App, CfnOutput, Duration, RemovalPolicy, Stack, Tags } from 'aws-cdk-lib';
import { AccountRootPrincipal, Role } from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { AGENT_SLEEP_INTERCEPTOR, AGENT_THROW_INTERCEPTOR, TOOL_MODE_INTERCEPTOR } from './integ/interceptors';
import { TestRuntimeStack } from './integ/test-runtime-stack';
import { AgentGatewayShellStack } from '../src/agent-ingress/agent-gateway-shell';
import { LayeredTokenExchangeDemoStack } from '../src/demo-stack';
import { ToolGateway } from '../src/tool-gateway/tool-gateway';

/** The cache cutoff of the run: a cached token is dropped 30 s after it was issued (step 15). */
export const INTEG_CACHE_CUTOFF_SECONDS = 270;

const app = new App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
const runId = (app.node.tryGetContext('runId') as string | undefined) ?? 'local';
Tags.of(app).add('owner', 'layered-token-exchange');
Tags.of(app).add('run-id', runId);

// Throwaway roles. They carry no policy: the run attaches and removes the
// identity policies of step 19 itself, and removes them before the destroy.
const roles = new Stack(app, 'LteIntegRoles', { env });
const trust = new AccountRootPrincipal();
const testRole = new Role(roles, 'TestRole', { assumedBy: trust });
const secondRole = new Role(roles, 'SecondRole', { assumedBy: trust });
const operatorRole = new Role(roles, 'OperatorRole', { assumedBy: trust });
new CfnOutput(roles, 'Handles', {
  value: roles.toJsonString({ testRoleArn: testRole.roleArn, secondRoleArn: secondRole.roleArn, operatorRoleArn: operatorRole.roleArn }),
});

const demo = new LayeredTokenExchangeDemoStack(app, 'LteIntegDemo', {
  env,
  sessionOperatorRole: operatorRole,
  tokenCacheCutoffSeconds: INTEG_CACHE_CUTOFF_SECONDS,
});
const tx = demo.exchange;
const seams = tx._testSeams;
new CfnOutput(demo, 'Handles', {
  value: demo.toJsonString({
    userPoolId: demo.userPoolId,
    signInClientId: demo.signInClientId,
    agentGatewayUrl: tx.agentGatewayUrl,
    toolGatewayUrl: tx.toolGatewayUrl,
    toolApiUrl: seams.toolApi.url,
    loginDomainHost: demo.loginDomainHost,
    audience: seams.identity.audience,
    toolScopes: seams.identity.toolScopes,
    agentIngressClientId: tx.agentIngressClientId,
    toolIngressClientId: tx.toolIngressClientId,
    agentIngressSecretArn: seams.identity.agentIngressClient.secret.secretArn,
    toolIngressSecretArn: seams.identity.toolIngressClient.secret.secretArn,
    fallbackClientId: seams.identity.targetFallbackClient.clientId,
    fallbackSecretArn: seams.identity.targetFallbackClient.secret.secretArn,
    agents: Object.fromEntries(Object.entries(seams.identity.agents).map(([name, a]) => [name, {
      clientId: a.clientId,
      secretArn: a.secret.secretArn,
      scopes: a.scopes,
      runtimeArn: seams.agentRuntimeArns[name],
    }])),
    auditLogGroupNames: [...tx.auditLogGroupNames, ...demo.toolLogGroupNames],
  }),
});

// The test-only tool gateway: the sample's own ToolGateway code, with a test-only interceptor as the one input that differs.
const testOnly = new Stack(app, 'LteIntegTestOnly', { env });
const interceptorLogs = new LogGroup(testOnly, 'ToolInterceptorLogs', { retention: RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
const toolInterceptor = new LambdaFunction(testOnly, 'ToolInterceptor', {
  runtime: Runtime.NODEJS_24_X,
  handler: 'index.handler',
  code: Code.fromInline(TOOL_MODE_INTERCEPTOR),
  timeout: Duration.seconds(3),
  environment: { MODE: 'forward' },
  logGroup: interceptorLogs,
});
const toolGateway = new ToolGateway(testOnly, 'ToolGateway', {
  identity: seams.identity,
  config: seams.config,
  toolApi: seams.toolApi,
  interceptor: { functionArn: toolInterceptor.functionArn },
});
// The scratch log group of step 18 (a planted canary must be found there), owned by the stack so the destroy removes it.
const canaryLogs = new LogGroup(testOnly, 'CanaryLogs', { retention: RetentionDays.ONE_DAY, removalPolicy: RemovalPolicy.DESTROY });
new CfnOutput(testOnly, 'Handles', {
  value: testOnly.toJsonString({
    toolGatewayUrl: toolGateway.url, interceptorFunction: toolInterceptor.functionName, canaryLogGroup: canaryLogs.logGroupName,
  }),
});

// The test-only agent gateways: the sample's own gateway code, a Runtime from the same props helper, the interceptor as the one input that differs.
const discoveryUrl = `${seams.identity.issuerUrl}/.well-known/openid-configuration`;
const shell = { env, discoveryUrl, signInClientIds: [demo.signInClientId] };
const throwing = new AgentGatewayShellStack(app, 'LteIntegThrow', {
  ...shell, testInterceptor: { code: AGENT_THROW_INTERCEPTOR, timeout: Duration.seconds(3) },
});
const sleeping = new AgentGatewayShellStack(app, 'LteIntegSleep', {
  ...shell, testInterceptor: { code: AGENT_SLEEP_INTERCEPTOR, timeout: Duration.seconds(3) },
});
for (const [stack, name] of [[throwing, 'throw'], [sleeping, 'sleep']] as const) {
  new CfnOutput(stack, 'Handles', {
    value: stack.toJsonString({ name, gatewayUrl: stack.gateway.url, runtimeArn: stack.runtime.attrAgentRuntimeArn }),
  });
}

// The test-only Runtime of step 22.
const runtime = new TestRuntimeStack(app, 'LteIntegRuntime', { env, allowedRoleArn: testRole.roleArn });
new CfnOutput(runtime, 'Handles', { value: runtime.toJsonString({ runtimeArn: runtime.runtime.attrAgentRuntimeArn }) });

app.synth();
