// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as path from 'node:path';
import { RemovalPolicy } from 'aws-cdk-lib';
import { Architecture, LoggingFormat, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { acknowledgeLambdaBasicExecutionRole, acknowledgeNodeRuntime } from '../shared/nag';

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
  public constructor(scope: Construct, id: string, props: {
    readonly name: 'reports_read' | 'billing_read';
    /**
     * The tenant ids that hold the records of tenants `A` and `B`. A
     * tenant-identity tenant id is a ULID, so the demo names the two ids it
     * onboards. Without it the records are keyed `A` and `B`.
     */
    readonly tenantIds?: { readonly A: string; readonly B: string };
  }) {
    super(scope, id, {
      ...LAMBDA_DEFAULTS,
      entry: entryPoint('tool.handler'),
      memorySize: 128,
      environment: {
        TOOL_NAME: props.name,
        ...(props.tenantIds === undefined ? {} : { DEMO_TENANT_IDS: JSON.stringify(props.tenantIds) }),
      },
      logGroup: new LogGroup(scope, `${id}Logs`, { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    acknowledgeLambdaBasicExecutionRole(this);
    acknowledgeNodeRuntime(this);
  }
}
