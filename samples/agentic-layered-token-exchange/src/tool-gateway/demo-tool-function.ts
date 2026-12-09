// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { RemovalPolicy } from 'aws-cdk-lib';
import { Architecture, LoggingFormat, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { acknowledgeLambdaBasicExecutionRole } from '../shared/nag';

/** The source file of a Lambda entry point next to this one: `.ts` under ts-node and ts-jest, `.js` once compiled. */
export function entryPoint(name: string): string {
  return path.join(__dirname, `${name}${path.extname(__filename)}`);
}

/** Props shared by the sample's own Lambda functions. */
export const LAMBDA_DEFAULTS: NodejsFunctionProps = {
  runtime: Runtime.NODEJS_24_X,
  architecture: Architecture.ARM_64,
  loggingFormat: LoggingFormat.JSON,
  bundling: { minify: false, sourceMap: false, externalModules: ['@aws-sdk/*'] },
};

/**
 * A demo tool (spec R-11): a Lambda function that holds the tool-side checks of
 * P-6 and synthetic data for tenants `A` and `B`. `name` is `reports_read` or
 * `billing_read`. `ToolApi` writes the settings the checks need onto the
 * function, so it is handed to `LayeredTokenExchange` as a tool's `target`. It
 * owns its log group, with retention, removed on destroy.
 */
export class DemoToolFunction extends NodejsFunction {
  public constructor(scope: Construct, id: string, props: { readonly name: 'reports_read' | 'billing_read' }) {
    super(scope, id, {
      ...LAMBDA_DEFAULTS,
      entry: entryPoint('tool.handler'),
      memorySize: 128,
      environment: { TOOL_NAME: props.name },
      logGroup: new LogGroup(scope, `${id}Logs`, { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    acknowledgeLambdaBasicExecutionRole(this);
  }
}
