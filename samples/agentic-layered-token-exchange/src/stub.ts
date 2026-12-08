// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { RemovalPolicy, Stack } from 'aws-cdk-lib';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

/**
 * Helpers of the U-1 stub bodies. U-2 and U-3 stop using them when they fill
 * their sub-constructs in; U-6 deletes this file.
 */

/** Placeholder endpoint a stub returns. `.invalid` is reserved (RFC 2606) and never resolves. */
export const STUB_URL = 'https://stub.invalid/';

/** A placeholder ARN in the stack's own partition and Region. */
export function stubArn(scope: Construct, service: string, resource: string): string {
  return Stack.of(scope).formatArn({ service, resource: 'stub', resourceName: resource });
}

/** The one real resource of a stub: an audit log group with retention, removed on destroy. */
export function stubAuditLogGroup(scope: Construct): LogGroup {
  return new LogGroup(scope, 'AuditLogs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
}
