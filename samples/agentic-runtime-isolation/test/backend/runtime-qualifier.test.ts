// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  DeleteLogGroupCommand,
  PutDataProtectionPolicyCommand,
  PutRetentionPolicyCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { AgentCoreRuntimeBackend } from '../../src/backend/agentcore-runtime.transport';
import type { ValidatedRequest } from '../../src/backend/backend';
import { handleEvent, type RuntimeLogGroupEvent } from '../../src/backend/runtime-log-group.function';
import { isPinnedQualifier, RUNTIME_ENDPOINT_NAME } from '../../src/shared/config';
import { parseRegistryEntry } from '../../src/shared/registry';
import { RUNTIME_ARN, RUNTIME_QUALIFIER } from '../helpers';

/**
 * Issue 152, adr/pin-each-agent-to-a-named-runtime-endpoint.md: the
 * qualifier rides from the registry entry to InvokeAgentRuntime, and DEFAULT
 * is refused at each step.
 */

const DEFAULT_SPELLINGS = ['DEFAULT', 'default', 'Default'];

describe('isPinnedQualifier', () => {
  it('accepts the sample\'s endpoint name and other endpoint names', () => {
    expect(RUNTIME_ENDPOINT_NAME).toBe('live');
    for (const ok of [RUNTIME_ENDPOINT_NAME, 'prod', 'v2_release', 'A'.repeat(48)]) {
      expect(isPinnedQualifier(ok)).toBe(true);
    }
  });

  it.each([...DEFAULT_SPELLINGS, '', '1live', 'has-dash', 'A'.repeat(49), undefined, null, 7])('refuses %p', (bad) => {
    expect(isPinnedQualifier(bad)).toBe(false);
  });
});

describe('registry entry qualifier', () => {
  const entry = (fields: Record<string, unknown>) =>
    JSON.stringify({ runtimeArn: RUNTIME_ARN, needs: ['agent/chat'], tools: [], version: 1, status: 'active', ...fields });

  it('carries the qualifier the entry names', () => {
    expect(parseRegistryEntry(entry({ qualifier: 'live' })).qualifier).toBe('live');
  });

  it.each([...DEFAULT_SPELLINGS, '', 'bad name'])('refuses an entry whose qualifier is %p', (qualifier) => {
    expect(() => parseRegistryEntry(entry({ qualifier }))).toThrow(/qualifier must name a Runtime endpoint other than DEFAULT/);
  });

  it('refuses an entry with no qualifier: it would invoke DEFAULT', () => {
    expect(() => parseRegistryEntry(entry({}))).toThrow(/qualifier/);
  });
});

describe('InvokeAgentRuntime qualifier', () => {
  const mock = mockClient(BedrockAgentCoreClient);
  beforeEach(() => mock.reset());
  const request = (overrides: Partial<ValidatedRequest> = {}): ValidatedRequest => ({
    tenantId: 'tenant-a',
    sub: 'user-a1',
    unitId: 's-abcdefghijklmnopqrstuvwxyz-conversationA1x0001',
    backend: 'agent',
    runtimeArn: RUNTIME_ARN,
    qualifier: RUNTIME_QUALIFIER,
    prompt: 'hello',
    ...overrides,
  });

  it('passes the request\'s qualifier on every invoke', async () => {
    async function* body() {
      yield Buffer.from('{}');
    }
    mock.on(InvokeAgentRuntimeCommand).callsFake(() => ({ contentType: 'application/json', response: body() }));
    const backend = new AgentCoreRuntimeBackend(new BedrockAgentCoreClient({}));
    await backend.invoke(request());
    await backend.invoke(request({ backend: 'billing', qualifier: 'prod' }));
    expect(mock.commandCalls(InvokeAgentRuntimeCommand).map((c) => c.args[0].input.qualifier)).toEqual([RUNTIME_QUALIFIER, 'prod']);
  });

  it.each([...DEFAULT_SPELLINGS, ''])('refuses qualifier %p without calling the Runtime', async (qualifier) => {
    const backend = new AgentCoreRuntimeBackend(new BedrockAgentCoreClient({}));
    await expect(backend.invoke(request({ qualifier }))).rejects.toThrow(/qualifier must name a Runtime endpoint other than DEFAULT/);
    expect(mock).not.toHaveReceivedCommand(InvokeAgentRuntimeCommand);
  });
});

describe('the Runtime log group resource settles each endpoint\'s group', () => {
  const logs = mockClient(CloudWatchLogsClient);
  const client = new CloudWatchLogsClient({});
  const DEFAULT_GROUP = '/aws/bedrock-agentcore/runtimes/ri_abc-XYZ123-DEFAULT';
  const LIVE_GROUP = '/aws/bedrock-agentcore/runtimes/ri_abc-XYZ123-live';
  const POLICY = JSON.stringify({ Name: 'p', Version: '2021-06-01', Statement: [] });
  const event = (type: RuntimeLogGroupEvent['RequestType'], endpointGroups: string[] = [LIVE_GROUP]): RuntimeLogGroupEvent => ({
    RequestType: type,
    ...(type === 'Delete' ? { PhysicalResourceId: DEFAULT_GROUP } : {}),
    ResponseURL: 'https://example.com/response',
    StackId: 'stack',
    RequestId: 'request',
    LogicalResourceId: 'LogGroup',
    ResourceProperties: { LogGroupName: DEFAULT_GROUP, EndpointLogGroupNames: endpointGroups, RetentionInDays: '30', DataProtectionPolicy: POLICY },
  });
  beforeEach(() => {
    logs.reset();
    logs.on(CreateLogGroupCommand).resolves({});
    logs.on(PutRetentionPolicyCommand).resolves({});
    logs.on(PutDataProtectionPolicyCommand).resolves({});
    logs.on(DeleteLogGroupCommand).resolves({});
  });

  it('Create: both groups get retention and the data protection policy; the physical id stays the DEFAULT group', async () => {
    expect(await handleEvent(event('Create'), client, async () => undefined)).toEqual({ status: 'SUCCESS', physicalResourceId: DEFAULT_GROUP });
    for (const group of [DEFAULT_GROUP, LIVE_GROUP]) {
      expect(logs).toHaveReceivedCommandWith(PutRetentionPolicyCommand, { logGroupName: group, retentionInDays: 30 });
      expect(logs).toHaveReceivedCommandWith(PutDataProtectionPolicyCommand, { logGroupIdentifier: group, policyDocument: POLICY });
    }
  });

  it('Create: an endpoint group outside the Runtime prefix is refused before any call', async () => {
    const outcome = await handleEvent(event('Create', ['/aws/lambda/other']), client, async () => undefined);
    expect(outcome.status).toBe('FAILED');
    expect(logs).not.toHaveReceivedCommand(CreateLogGroupCommand);
  });

  it('Delete: both groups are deleted; one already gone is success', async () => {
    logs.on(DeleteLogGroupCommand, { logGroupName: LIVE_GROUP }).rejects(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
    expect(await handleEvent(event('Delete'), client, async () => undefined)).toEqual({ status: 'SUCCESS', physicalResourceId: DEFAULT_GROUP });
    expect(logs).toHaveReceivedCommandWith(DeleteLogGroupCommand, { logGroupName: DEFAULT_GROUP });
    expect(logs).toHaveReceivedCommandWith(DeleteLogGroupCommand, { logGroupName: LIVE_GROUP });
  });
});
