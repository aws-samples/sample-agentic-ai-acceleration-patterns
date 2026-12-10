// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CfnRuntime } from 'aws-cdk-lib/aws-bedrockagentcore';
import { Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { CLEANUP_SOURCE, RuntimeLogCleanup } from '../../src/observability/runtime-log-cleanup';

type Sent = { name: string; input: Record<string, unknown> };

/** Runs the function's source with a fake SDK and a fake HTTPS client; returns the answer it sent and the SDK calls. */
async function run(requestType: string, groups: string[], failDelete?: string, failPuts = 0) {
  let putsLeftToFail = failPuts;
  let attempts = 0;
  const sent: Sent[] = [];
  const answers: { Status: string; Reason: string; PhysicalResourceId: string }[] = [];
  const sdk = {
    CloudWatchLogsClient: class {
      send(command: Sent) {
        sent.push(command);
        if (command.name === 'DescribeLogGroups') {
          // A real service filters by prefix; this one also returns a stray group to prove the function checks again.
          return Promise.resolve({ logGroups: [...groups, '/other/group'].map((g) => ({ logGroupName: g })) });
        }
        if (failDelete !== undefined) return Promise.reject(Object.assign(new Error('x'), { name: failDelete }));
        return Promise.resolve({});
      }
    },
    DescribeLogGroupsCommand: class { name = 'DescribeLogGroups'; constructor(public input: Record<string, unknown>) {} },
    DeleteLogGroupCommand: class { name = 'DeleteLogGroup'; constructor(public input: Record<string, unknown>) {} },
  };
  const https = {
    request: (_options: unknown, callback: (res: { resume(): void; on(e: string, f: () => void): void }) => void) => {
      let onError: () => void = () => undefined;
      return {
        on: (event: string, f: () => void) => { if (event === 'error') onError = f; },
        end: (body: string) => {
          attempts += 1;
          if (putsLeftToFail > 0) {
            putsLeftToFail -= 1;
            onError();
            return;
          }
          answers.push(JSON.parse(body) as { Status: string; Reason: string; PhysicalResourceId: string });
          callback({ resume: () => undefined, on: (_e, f) => f() });
        },
      };
    },
  };
  const fakeRequire = (name: string) => {
    if (name === 'https') return https;
    if (name === 'url') return { URL };
    if (name === '@aws-sdk/client-cloudwatch-logs') return sdk;
    throw new Error(`unexpected require ${name}`);
  };
  const exports: { handler?: (event: unknown) => Promise<void> } = {};
  new Function('require', 'exports', CLEANUP_SOURCE)(fakeRequire, exports);
  await exports.handler!({
    RequestType: requestType,
    ResponseURL: 'https://example.com/respond',
    StackId: 's',
    RequestId: 'r',
    LogicalResourceId: 'l',
    ResourceProperties: { RuntimeName: 'Rt_abc', DelaySeconds: '0.001' },
  });
  return { sent, answers, attempts };
}

describe('RuntimeLogCleanup function', () => {
  it('answers a create at once and calls nothing', async () => {
    const { sent, answers } = await run('Create', []);
    expect(sent).toEqual([]);
    expect(answers).toHaveLength(1);
    expect(answers[0].Status).toBe('SUCCESS');
    expect(answers[0].PhysicalResourceId).toBe('runtime-log-cleanup-Rt_abc');
  });

  it('deletes only the groups under the runtime name prefix', async () => {
    const mine = '/aws/bedrock-agentcore/runtimes/Rt_abc-XyZ123-DEFAULT';
    const { sent, answers } = await run('Delete', [mine]);
    expect(sent[0].input.logGroupNamePrefix).toBe('/aws/bedrock-agentcore/runtimes/Rt_abc-');
    expect(sent.filter((c) => c.name === 'DeleteLogGroup').map((c) => c.input.logGroupName)).toEqual([mine]);
    expect(answers[0].Status).toBe('SUCCESS');
  });

  it('does not fail when the group is already gone', async () => {
    const { answers } = await run('Delete', ['/aws/bedrock-agentcore/runtimes/Rt_abc-XyZ123-DEFAULT'], 'ResourceNotFoundException');
    expect(answers[0].Status).toBe('SUCCESS');
  });

  it('sends the answer again when the first request fails, at most three times', async () => {
    const retried = await run('Create', [], undefined, 1);
    expect(retried.attempts).toBe(2);
    expect(retried.answers).toHaveLength(1);
    const lost = await run('Create', [], undefined, 5);
    expect(lost.attempts).toBe(3);
    expect(lost.answers).toHaveLength(0);
  }, 20_000); // the function waits 1 s and 2 s between tries, in real time

  it('answers FAILED at once on another error, so the stack does not wait an hour', async () => {
    const { answers } = await run('Delete', ['/aws/bedrock-agentcore/runtimes/Rt_abc-XyZ123-DEFAULT'], 'AccessDeniedException');
    expect(answers).toHaveLength(1);
    expect(answers[0].Status).toBe('FAILED');
    expect(answers[0].Reason).toContain('AccessDeniedException');
  });
});

describe('RuntimeLogCleanup construct', () => {
  function build() {
    const stack = new Stack(new App(), 'Test');
    const cleanup = new RuntimeLogCleanup(stack, 'Cleanup');
    const role = new Role(stack, 'RuntimeRole', { assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com') });
    const runtime = new CfnRuntime(stack, 'Runtime', {
      agentRuntimeName: 'Rt_abc',
      roleArn: role.roleArn,
      agentRuntimeArtifact: { containerConfiguration: { containerUri: 'example.com/x:1' } },
      networkConfiguration: { networkMode: 'PUBLIC' },
    });
    cleanup.protect('Rt_abc', runtime);
    return Template.fromStack(stack);
  }

  it('makes the Runtime depend on the cleanup resource, so the resource is deleted after it', () => {
    const template = build();
    const resources = template.findResources('Custom::RuntimeLogCleanup');
    expect(Object.keys(resources)).toHaveLength(1);
    const runtime = Object.values(template.findResources('AWS::BedrockAgentCore::Runtime'))[0] as { DependsOn?: string[] };
    expect(runtime.DependsOn).toContain(Object.keys(resources)[0]);
  });

  it('scopes DeleteLogGroup to the Runtime name prefix and gives the cleanup role no log write action', () => {
    const template = build();
    const policies = Object.values(template.findResources('AWS::IAM::Policy')) as { Properties: { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }[];
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const actions = statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    expect(actions.sort()).toEqual(['logs:DeleteLogGroup', 'logs:DescribeLogGroups']);
    const del = statements.find((s) => s.Action === 'logs:DeleteLogGroup');
    expect(JSON.stringify(del?.Resource)).toContain('/aws/bedrock-agentcore/runtimes/Rt_abc-*');
    template.hasResourceProperties('AWS::Lambda::Function', { LoggingConfig: Match.objectLike({ LogFormat: 'JSON' }) });
  });
});
