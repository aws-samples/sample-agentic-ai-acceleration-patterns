// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { ArnFormat, CustomResource, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct, IConstruct } from 'constructs';
import { acknowledgeGranularFinding, acknowledgeNodeRuntime, nagFindingResource, suppressTemplateScanners } from '../shared/nag';

/** The prefix under which the platform creates a Runtime's log group. */
export const RUNTIME_LOG_GROUP_PREFIX = '/aws/bedrock-agentcore/runtimes/';

export interface RuntimeLogCleanupProps {
  /** How long a delete waits for the Runtime's last log lines to land. @default 90 seconds */
  readonly delay?: Duration;
}

/**
 * Removes the log groups of the agent Runtimes when the stack is deleted
 * (adr/0020). The platform creates a Runtime's group on the first log line,
 * named `/aws/bedrock-agentcore/runtimes/<runtime id>-<endpoint>`, outside the
 * stack, with no retention. The id is not known before the Runtime exists, so
 * the stack cannot own the group by name without a circular dependency.
 *
 * One function serves every agent. `protect(runtimeName, runtime)` adds one
 * custom resource per Runtime that the Runtime depends on. On delete the
 * Runtime goes first (CloudFormation waits for it), then the resource waits
 * for late log delivery and deletes the groups whose names start with
 * `/aws/bedrock-agentcore/runtimes/<runtime name>-`. The Runtime name carries a
 * hash of the construct path, so the prefix does not reach another Runtime.
 *
 * The waiter's own log group is explicit and the role has no permission to
 * write to it, so the waiter creates no log group of its own.
 */
export class RuntimeLogCleanup extends Construct {
  private readonly fn: lambda.Function;
  private readonly role: iam.Role;
  private readonly delay: Duration;

  constructor(scope: Construct, id: string, props: RuntimeLogCleanupProps = {}) {
    super(scope, id);
    this.delay = props.delay ?? Duration.seconds(90);

    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Deletes the log groups of the stack\'s agent Runtimes on stack delete (adr/0020)',
    });

    const allGroups = Stack.of(this).formatArn({ service: 'logs', resource: 'log-group', resourceName: '*', arnFormat: ArnFormat.COLON_RESOURCE_NAME });
    this.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['logs:DescribeLogGroups'], resources: [allGroups] }));
    acknowledgeGranularFinding(
      this.role,
      `AwsSolutions-IAM5[Resource::${nagFindingResource(this, allGroups)}]`,
      'DescribeLogGroups cannot be limited to one prefix by resource ARN. This still allows listing the name, retention and size of every log group in the account and Region; the function asks for one Runtime name prefix and reads names only (threat-model T-36; adr/0020).',
    );

    const logGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    suppressTemplateScanners(logGroup, {
      cfnNag: [{ id: 'W84', reason: 'The cleanup function writes nothing to this group (adr/0020).' }],
      checkov: [{ id: 'CKV_AWS_158', comment: 'The cleanup function writes nothing to this group (adr/0020).' }],
    });

    this.fn = new lambda.Function(this, 'Function', {
      logGroup,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      role: this.role,
      timeout: this.delay.plus(Duration.minutes(2)),
      memorySize: 128,
      description: 'Deletes the platform-created log groups of the stack\'s agent Runtimes on stack delete (adr/0020)',
      code: lambda.Code.fromInline(CLEANUP_SOURCE),
      loggingFormat: lambda.LoggingFormat.JSON,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      applicationLogLevelV2: lambda.ApplicationLogLevel.ERROR,
    });
    acknowledgeNodeRuntime(this.fn);
    suppressTemplateScanners(this.fn, {
      cfnNag: [
        { id: 'W58', reason: 'The function deliberately has no CloudWatch Logs write permission: logging would create a log group after teardown (adr/0020).' },
        { id: 'W89', reason: 'Runs only on stack delete; no VPC resources are reached. It holds no token and no data.' },
        { id: 'W92', reason: 'Runs once per stack operation; reserved concurrency adds nothing. It holds no token and no data.' },
      ],
      checkov: [
        { id: 'CKV_AWS_115', comment: 'Runs once per stack operation; reserved concurrency adds nothing.' },
        { id: 'CKV_AWS_116', comment: 'CloudFormation retries the custom resource; a DLQ adds nothing.' },
        { id: 'CKV_AWS_117', comment: 'Runs only on stack delete; no VPC resources are reached.' },
        { id: 'CKV_AWS_173', comment: 'The function has no environment variables.' },
      ],
    });
  }

  /**
   * Deletes the log groups of the Runtime named `runtimeName` after the
   * Runtime is gone. The Runtime depends on the cleanup resource, which
   * therefore exists before it and is deleted after it.
   */
  protect(runtimeName: string, runtime: IConstruct): void {
    const stack = Stack.of(this);
    const pattern = stack.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: `${RUNTIME_LOG_GROUP_PREFIX}${runtimeName}-*`,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    const statement = new iam.PolicyStatement({ actions: ['logs:DeleteLogGroup'], resources: [pattern] });
    this.role.addToPrincipalPolicy(statement);
    const resource = new CustomResource(this, `Cleanup-${runtimeName}`, {
      serviceToken: this.fn.functionArn,
      resourceType: 'Custom::RuntimeLogCleanup',
      properties: { RuntimeName: runtimeName, DelaySeconds: this.delay.toSeconds() },
    });
    resource.node.addDependency(this.role);
    runtime.node.addDependency(resource);
    acknowledgeGranularFinding(
      this.role,
      `AwsSolutions-IAM5[Resource::${nagFindingResource(this, pattern)}]`,
      'The log group id is not known before the Runtime exists, so the grant names the Runtime\'s name and a trailing wildcard. This still allows deleting any log group whose name starts with that prefix, including a log group the platform created for the same Runtime name after the stack\'s Runtime is gone. The prefix holds a hash of the construct path, so it reaches no other Runtime (threat-model T-36; adr/0020).',
    );
  }

}

/**
 * The function. On Delete it waits `DelaySeconds`, lists the log groups under
 * `/aws/bedrock-agentcore/runtimes/<RuntimeName>-` and deletes each. It
 * reports through the pre-signed ResponseURL only, and always reports (the
 * try/finally), so a failure fails the resource at once instead of after the
 * hour a missing answer costs. A group that is already gone is not a failure.
 * Exported so a unit test can run it with a fake SDK.
 */
export const CLEANUP_SOURCE = `
const https = require('https');
const { URL } = require('url');
const PREFIX = '${RUNTIME_LOG_GROUP_PREFIX}';
function respond(event, status, reason) {
  const body = JSON.stringify({
    Status: status,
    Reason: reason,
    PhysicalResourceId: 'runtime-log-cleanup-' + event.ResourceProperties.RuntimeName,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
  });
  const url = new URL(event.ResponseURL);
  const put = () => new Promise((resolve) => {
    const req = https.request(
      { hostname: url.hostname, path: url.pathname + url.search, method: 'PUT',
        headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) } },
      (res) => { res.resume(); res.on('end', () => resolve(true)); },
    );
    req.on('error', () => resolve(false));
    req.end(body);
  });
  // Three tries: a lost answer leaves CloudFormation waiting for about an hour.
  return (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await put()) return;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  })();
}
exports.handler = async (event) => {
  let status = 'SUCCESS';
  let reason = 'See adr/0020';
  try {
    if (event.RequestType === 'Delete') {
      const props = event.ResourceProperties;
      const prefix = PREFIX + props.RuntimeName + '-';
      await new Promise((r) => setTimeout(r, (Number(props.DelaySeconds) || 90) * 1000));
      const sdk = require('@aws-sdk/client-cloudwatch-logs');
      const client = new sdk.CloudWatchLogsClient({});
      let token;
      do {
        const page = await client.send(new sdk.DescribeLogGroupsCommand({ logGroupNamePrefix: prefix, nextToken: token }));
        for (const group of page.logGroups || []) {
          if (!group.logGroupName.startsWith(prefix)) continue;
          try {
            await client.send(new sdk.DeleteLogGroupCommand({ logGroupName: group.logGroupName }));
          } catch (e) {
            if (e.name !== 'ResourceNotFoundException') throw e;
          }
        }
        token = page.nextToken;
      } while (token);
    }
  } catch (e) {
    status = 'FAILED';
    reason = 'Log group cleanup failed: ' + (e && e.name ? e.name : 'error');
  } finally {
    await respond(event, status, reason);
  }
};
`;
