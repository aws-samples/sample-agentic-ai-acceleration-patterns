// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// CDK app of the U-2 sub-step 3 deployed check: one throwaway stack of the full
// construct on the producer's pool. Not part of the sample's deployment
// (src/main.ts is). The tool side is still the U-1 stub, so the one tool is a
// placeholder function and the demo agent's tool gateway URL is the stub's.
//
//   npx cdk deploy --app 'npx ts-node -P tsconfig.json --prefer-ts-exts test/check/u2.app.ts' \
//     -c userPoolId=... -c signInClientId=... -c loginDomain=<host> LteCheckU2
//
// The login domain is created by scripts/check/domain.sh before the deploy and
// removed after the destroy, so this check stack does not own it. That differs
// from the sample's demo stack, which creates the domain on its own pool: this
// check runs on the producer's pool, which has no domain, and the script
// handles the domain outside the stack so the check's destroy leaves the pool
// as it found it.

import { App, CfnOutput, Stack } from 'aws-cdk-lib';
import { UserPool } from 'aws-cdk-lib/aws-cognito';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LayeredTokenExchange } from '../../src';

const app = new App();
const need = (key: string): string => {
  const value = app.node.tryGetContext(key) as string | undefined;
  if (value === undefined || value === '') throw new Error(`context ${key} is required`);
  return value;
};
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };

const stack = new Stack(app, 'LteCheckU2', { env });
const tool = new LambdaFunction(stack, 'ReportsPlaceholder', {
  runtime: Runtime.NODEJS_24_X,
  handler: 'index.handler',
  code: Code.fromInline('exports.handler = async () => ({});'),
});
const tx = new LayeredTokenExchange(stack, 'Exchange', {
  userPool: {
    pool: UserPool.fromUserPoolId(stack, 'Pool', need('userPoolId')),
    managedLoginDomain: need('loginDomain'),
  },
  signInClientIds: [need('signInClientId')],
  tools: [{ name: 'reports_read', scope: 'reports-read', target: tool }],
  agents: [{ name: 'analyst', tools: ['reports_read'] }],
});
new CfnOutput(stack, 'AgentGatewayUrl', { value: tx.agentGatewayUrl });
new CfnOutput(stack, 'AuditLogGroups', { value: tx.auditLogGroupNames.join(',') });
app.synth();
