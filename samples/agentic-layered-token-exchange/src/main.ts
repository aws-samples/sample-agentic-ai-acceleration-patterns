// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Stack } from 'aws-cdk-lib';
import { UserPool } from 'aws-cdk-lib/aws-cognito';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LayeredTokenExchange } from './index';

/**
 * PLACEHOLDER (U-1). The demo stack (the managed login domain on the
 * producer's pool, the construct, the one published parameter) arrives in U-5
 * and replaces this file. Until then the app synthesises the construct on an
 * imported pool with placeholder values, so `npx projen build` runs a real
 * synth of every sub-construct. The values are unusable in a deployment: the
 * pool id and the client id name nothing, and the domain is a reserved name.
 */
const app = new App();
const stack = new Stack(app, 'LayeredTokenExchangePlaceholder');
const echo = (id: string) =>
  new LambdaFunction(stack, id, {
    runtime: Runtime.NODEJS_24_X,
    handler: 'index.handler',
    code: Code.fromInline('exports.handler = async () => ({});'),
  });
new LayeredTokenExchange(stack, 'Exchange', {
  userPool: {
    pool: UserPool.fromUserPoolId(stack, 'Pool', 'placeholder_pool'),
    managedLoginDomain: 'placeholder.auth.example.com',
  },
  signInClientIds: ['placeholderclient'],
  tools: [{ name: 'reports_read', scope: 'reports.read', target: echo('ReportsPlaceholder') }],
  agents: [{ name: 'analyst', tools: ['reports_read'] }],
});
app.synth();
