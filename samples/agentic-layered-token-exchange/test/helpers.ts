// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Stack } from 'aws-cdk-lib';
import { UserPool } from 'aws-cdk-lib/aws-cognito';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LayeredTokenExchangeProps } from '../src/props';

/** A bare test stack with a user pool and two tool functions (tenants A and B are data, not deployment). */
export function makeStack(): { stack: Stack; props: LayeredTokenExchangeProps } {
  const app = new App();
  const stack = new Stack(app, 'Test');
  const pool = new UserPool(stack, 'Pool');
  const fn = (id: string) =>
    new LambdaFunction(stack, id, { runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code: Code.fromInline('exports.handler = async () => ({});') });
  return {
    stack,
    props: {
      userPool: { pool, managedLoginDomain: 'example-prefix.auth.eu-central-1.amazoncognito.com' },
      signInClientIds: ['signinclient1'],
      tools: [
        { name: 'reports_read', scope: 'reports.read', target: fn('ReportsFn') },
        { name: 'billing_read', scope: 'billing.read', target: fn('BillingFn') },
      ],
      agents: [
        { name: 'analyst', tools: ['reports_read', 'billing_read'] },
        { name: 'reader', tools: ['reports_read'] },
      ],
    },
  };
}
