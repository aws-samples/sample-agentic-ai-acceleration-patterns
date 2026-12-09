// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Stack, Validations } from 'aws-cdk-lib';
import { UserPool } from 'aws-cdk-lib/aws-cognito';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { AwsSolutionsChecks } from 'cdk-nag';
import { LayeredTokenExchange } from './index';
import { acknowledgeLambdaBasicExecutionRole } from './shared/nag';

/**
 * PLACEHOLDER (U-1). The demo stack (the managed login domain on the
 * producer's pool, the construct, the one published parameter) arrives in U-5
 * and replaces this file. Until then the app synthesises the construct on an
 * imported pool with placeholder values, so `npx projen build` runs a real
 * synth of every sub-construct. The values are unusable in a deployment: the
 * pool id and the client id name nothing, and the domain is a reserved name.
 */
const app = new App();

// Security linting (cdk-nag v3): every construct is evaluated against the AWS
// Solutions rule pack at synth time. Findings fail synthesis; each intentional
// deviation is acknowledged inside the construct that causes it, with a reason
// that says what the wildcard or managed policy still allows and cites the
// threat-model entry. writeSuppressionsToCloudFormation copies each
// acknowledgment into the synthesised templates.
Validations.of(app).addPlugins(
  new AwsSolutionsChecks(app, { verbose: true, writeSuppressionsToCloudFormation: true }),
);
const stack = new Stack(app, 'LayeredTokenExchangePlaceholder');
const echo = (id: string) =>
  new LambdaFunction(stack, id, {
    runtime: Runtime.NODEJS_24_X,
    handler: 'index.handler',
    code: Code.fromInline('exports.handler = async () => ({});'),
  });
const placeholder = echo('ReportsPlaceholder');
acknowledgeLambdaBasicExecutionRole(placeholder);
new LayeredTokenExchange(stack, 'Exchange', {
  userPool: {
    pool: UserPool.fromUserPoolId(stack, 'Pool', 'placeholder_pool'),
    managedLoginDomain: 'placeholder.auth.example.com',
  },
  signInClientIds: ['placeholderclient'],
  tools: [{ name: 'reports_read', scope: 'reports.read', target: placeholder }],
  agents: [{ name: 'analyst', tools: ['reports_read'] }],
});
app.synth();
