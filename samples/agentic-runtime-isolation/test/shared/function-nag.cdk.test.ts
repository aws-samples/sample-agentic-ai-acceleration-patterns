// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { App, Duration, Stack, Validations } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { AwsSolutionsChecks } from 'cdk-nag';
import { Construct } from 'constructs';
import { acknowledgeLambdaFindings, functionProps } from '../../src/shared/function.cdk';

// AwsSolutions-L1 is acknowledged on each Node.js 24 function only, never on
// the scope that builds it, so another function in that scope keeps the rule.
function synth(withOther: boolean): () => Template {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
  const stack = new Stack(app, 'Test', { env: { account: '111122223333', region: 'eu-central-1' } });
  const scope = new Construct(stack, 'Scope');
  const fn = new NodejsFunction(scope, 'NodeFn', {
    ...functionProps(scope, 'NodeFnLogs', Duration.seconds(10)),
    entry: path.join(__dirname, '..', '..', 'src', 'shared', 'registry-entry.function.ts'),
  });
  acknowledgeLambdaFindings(fn);
  if (withOther) {
    new lambda.Function(scope, 'OldPython', {
      runtime: lambda.Runtime.PYTHON_3_9,
      handler: 'index.handler',
      code: lambda.Code.fromInline('def handler(event, context):\n    return None\n'),
    });
  }
  return () => Template.fromStack(stack);
}

describe('AwsSolutions-L1 acknowledgment scope', () => {
  test('a functionProps function with acknowledgeLambdaFindings raises no L1', () => {
    expect(synth(false)).not.toThrow();
  });

  test('an unrelated older-runtime function in the same scope still raises L1', () => {
    expect(synth(true)).toThrow(/AwsSolutions-L1[\s\S]*Scope\/OldPython|Scope\/OldPython[\s\S]*AwsSolutions-L1/);
  });
});
