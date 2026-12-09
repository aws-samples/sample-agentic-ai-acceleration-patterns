// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// CDK app of the live end-to-end run: one stack of the full construct (agent
// gateway, agent interceptor, demo agent, tool gateway, tool interceptor, two
// tools) on the producer's pool. The tools use a test-only handler that maps
// the two real tenant ids to the demo data.
//
//   npx cdk deploy --app 'npx ts-node -P tsconfig.json --prefer-ts-exts test/e2e/app.ts' \
//     -c userPoolId=... -c signInClientId=... -c loginDomain=<host> -c tenantA=... -c tenantB=... LteE2E

import * as path from 'node:path';
import { App, CfnOutput, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { UserPool } from 'aws-cdk-lib/aws-cognito';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { LayeredTokenExchange } from '../../src';
import { LAMBDA_DEFAULTS } from '../../src/tool-gateway/demo-tool-function';

const app = new App();
const need = (key: string): string => {
  const value = app.node.tryGetContext(key) as string | undefined;
  if (value === undefined || value === '') throw new Error(`context ${key} is required`);
  return value;
};
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };

const stack = new Stack(app, 'LteE2E', { env });
const tool = (id: string, name: string): NodejsFunction => new NodejsFunction(stack, id, {
  ...LAMBDA_DEFAULTS,
  entry: path.join(__dirname, 'tool.handler.ts'),
  memorySize: 128,
  environment: { TOOL_NAME: name, E2E_TENANT_A: need('tenantA'), E2E_TENANT_B: need('tenantB') },
  logGroup: new LogGroup(stack, `${id}Logs`, { retention: RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
});
const tx = new LayeredTokenExchange(stack, 'Exchange', {
  userPool: {
    pool: UserPool.fromUserPoolId(stack, 'Pool', need('userPoolId')),
    managedLoginDomain: need('loginDomain'),
  },
  signInClientIds: [need('signInClientId')],
  tools: [
    { name: 'reports_read', scope: 'reports-read', target: tool('Reports', 'reports_read') },
    { name: 'billing_read', scope: 'billing-read', target: tool('Billing', 'billing_read') },
  ],
  agents: [{ name: 'analyst', tools: ['reports_read'] }],
});
new CfnOutput(stack, 'AgentGatewayUrl', { value: tx.agentGatewayUrl });
new CfnOutput(stack, 'ToolGatewayUrl', { value: tx.toolGatewayUrl });
new CfnOutput(stack, 'AuditLogGroups', { value: tx.auditLogGroupNames.join(',') });
app.synth();
