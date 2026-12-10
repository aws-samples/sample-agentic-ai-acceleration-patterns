// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { LayeredTokenExchange } from '../../src';
import { CONTROL_PLANE_EVENT_NAMES, FOLLOW_TOKEN_QUERY, FOLLOW_USER_QUERY } from '../../src/observability/observability';
import { LayeredTokenExchangeProps } from '../../src/props';
import { writeAuditLine } from '../../src/shared/audit';
import { AUDIT_KEYS } from '../../src/shared/types';
import { makeStack } from '../helpers';

function synth(extra: Partial<LayeredTokenExchangeProps> = {}): { stack: Stack; template: Template; tx: LayeredTokenExchange } {
  const { stack, props } = makeStack();
  const tx = new LayeredTokenExchange(stack, 'Tx', { ...props, ...extra });
  return { stack, template: Template.fromStack(stack), tx };
}

describe('Observability', () => {
  it('creates the Contributor Insights rules on both audit log groups', () => {
    const { template } = synth();
    const rules = Object.values(template.findResources('AWS::CloudWatch::InsightRule')) as { Properties: { RuleBody: unknown } }[];
    expect(rules).toHaveLength(2);
    const bodies = rules.map((r) => JSON.stringify(r.Properties.RuleBody).replace(/\\/g, ''));
    expect(bodies.some((b) => b.includes('"Keys":["$.tenant"]') && b.includes('exchanged'))).toBe(true);
    expect(bodies.some((b) => b.includes('"Keys":["$.tenant","$.reason"]') && b.includes('refused'))).toBe(true);
    // Each rule names the two audit log groups, each as a reference to the group.
    for (const body of bodies) expect((body.match(/"Ref":/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('has an alarm for interceptor errors and duration, throttling, cost, secret reads and the control plane', () => {
    const { template, tx } = synth();
    expect(tx.alarms).toHaveLength(12);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 12);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'SystemErrors', Namespace: 'AWS/Bedrock-AgentCore' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'UserErrors', Namespace: 'AWS/Bedrock-AgentCore', Threshold: 10 });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'Errors', Namespace: 'AWS/Lambda' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'Duration', Namespace: 'AWS/Lambda', Threshold: 10000 });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'Throttled', Namespace: 'LayeredTokenExchange' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'Exchanged', Namespace: 'LayeredTokenExchange', Period: 3600 });
    template.resourceCountIs('AWS::Events::Rule', 2);
    template.resourceCountIs('AWS::Logs::MetricFilter', 6);
  });

  it('writes no alarm action', () => {
    const { template } = synth();
    for (const alarm of Object.values(template.findResources('AWS::CloudWatch::Alarm')) as { Properties: Record<string, unknown> }[]) {
      expect(alarm.Properties.AlarmActions).toBeUndefined();
    }
  });

  it('watches secret reads by any principal other than the two interceptor roles', () => {
    const { template } = synth();
    const rules = Object.values(template.findResources('AWS::Events::Rule')) as { Properties: { EventPattern: { detail: Record<string, any> } } }[];
    const rule = rules.find((r) => r.Properties.EventPattern.detail.eventSource?.[0] === 'secretsmanager.amazonaws.com')!;
    expect(rule.Properties.EventPattern.detail.eventName).toEqual(['GetSecretValue']);
    const branches = rule.Properties.EventPattern.detail.$or as Record<string, any>[];
    expect(branches).toHaveLength(2);
    expect(branches[0].userIdentity.sessionContext.sessionIssuer.arn[0]['anything-but']).toHaveLength(2);
    expect(branches[1].userIdentity.type).toEqual([{ 'anything-but': ['AssumedRole'] }]);
    // Read-only events reach a rule only in this state (ADR-0021).
    const stateOf = (r: unknown): unknown => (r as { Properties: { State?: string } }).Properties.State;
    expect(stateOf(rule)).toBe('ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS');
    const control = rules.find((r) => r.Properties.EventPattern.detail.eventSource?.[0] === 'bedrock-agentcore.amazonaws.com')!;
    expect(stateOf(control)).toBe('ENABLED');
    // One shared prefix of the secrets' names, as a name and as an ARN (one wildcard per secret is too complex for EventBridge).
    const ids = rule.Properties.EventPattern.detail.requestParameters.secretId as Record<string, string>[];
    expect(ids).toHaveLength(2);
    expect(ids[0].prefix).toMatch(/^TxIdentity/);
    expect(ids[1].wildcard).toBe(`arn:*:secret:${ids[0].prefix}*`);
  });

  it('watches resource-policy writes and Runtime and endpoint updates with no principal excluded', () => {
    const { template } = synth();
    const rules = Object.values(template.findResources('AWS::Events::Rule')) as { Properties: { EventPattern: { detail: Record<string, unknown> } } }[];
    const control = rules.find((r) => r.Properties.EventPattern.detail.eventSource?.toString() === 'bedrock-agentcore.amazonaws.com');
    expect(control?.Properties.EventPattern.detail.eventName).toEqual([...CONTROL_PLANE_EVENT_NAMES]);
    expect(control?.Properties.EventPattern.detail.userIdentity).toBeUndefined();
  });

  it('saves the two Logs Insights queries with their parameters on the audit log groups', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::Logs::QueryDefinition', 2);
    const queries = Object.values(template.findResources('AWS::Logs::QueryDefinition')) as { Properties: { LogGroupNames: unknown[] } }[];
    for (const query of queries) expect(query.Properties.LogGroupNames).toHaveLength(2);
    template.hasResourceProperties('AWS::Logs::QueryDefinition', { QueryString: FOLLOW_TOKEN_QUERY, Parameters: [Match.objectLike({ Name: 'jti' })] });
    template.hasResourceProperties('AWS::Logs::QueryDefinition', { QueryString: FOLLOW_USER_QUERY, Parameters: [Match.objectLike({ Name: 'user' })] });
  });

  it('uses only audit line keys in the saved queries, and the follow filter joins the hops of a call on the token identifier (sample lines; the saved query reads the two interceptor log groups only)', () => {
    for (const query of [FOLLOW_TOKEN_QUERY, FOLLOW_USER_QUERY]) {
      const fieldList = /^fields (.+)$/m.exec(query)![1].split(',').map((f) => f.trim()).filter((f) => f !== '@timestamp');
      for (const field of fieldList) expect(AUDIT_KEYS as readonly string[]).toContain(field);
      for (const used of query.match(/(?<=filter )\w+|(?<=or )\w+(?= =)/g) ?? []) expect(AUDIT_KEYS as readonly string[]).toContain(used);
    }
    // Sample lines of one call, written by the real helper; the saved filter, applied by hand, returns the neighbours of each identifier.
    const lines: Record<string, string>[] = [];
    const write = (line: Parameters<typeof writeAuditLine>[0]): void => {
      writeAuditLine(line, (t) => lines.push(JSON.parse(t) as Record<string, string>), false);
    };
    write({ hop: 'agent-ingress', decision: 'exchanged', user: 'u1', tenant: 'ta', agent: 'ag', jti_in: 'user-jti', jti_out: 'hop1-jti' });
    write({ hop: 'tool-ingress', decision: 'exchanged', user: 'u1', tenant: 'ta', agent: 'ag', jti_in: 'hop1-jti', jti_out: 'hop2-jti' });
    write({ hop: 'tool', decision: 'allowed', user: 'u1', tenant: 'ta', agent: 'ag', jti_in: 'hop2-jti' });
    write({ hop: 'tool', decision: 'allowed', user: 'u2', tenant: 'tb', agent: 'ag', jti_in: 'other-jti' });
    const follow = (jti: string) => lines.filter((l) => l.jti_in === jti || l.jti_out === jti).map((l) => l.hop);
    expect(FOLLOW_TOKEN_QUERY).toContain("filter jti_in = '{{jti}}' or jti_out = '{{jti}}'");
    expect(follow('user-jti')).toEqual(['agent-ingress']);
    expect(follow('hop1-jti')).toEqual(['agent-ingress', 'tool-ingress']);
    expect(follow('hop2-jti')).toEqual(['tool-ingress', 'tool']);
    expect(FOLLOW_USER_QUERY).toContain("filter user = '{{user}}'");
    expect(lines.filter((l) => l.user === 'u1')).toHaveLength(3);
  });
});

describe('perTenantMetrics (ADR-0007)', () => {
  const envOf = (template: Template, value: string): number =>
    Object.values(template.findResources('AWS::Lambda::Function')).filter((f) => JSON.stringify(f).includes(`"PER_TENANT_METRICS":"${value}"`)).length;

  it('is off by default: no warning and the interceptors are told so', () => {
    const { stack, template } = synth();
    expect(Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('perTenantMetrics'))).toHaveLength(0);
    expect(JSON.stringify(template.toJSON())).not.toContain('PER_TENANT_METRICS');
    expect(envOf(template, 'true')).toBe(0);
  });

  it('warns about the cost at synth and turns the interceptors\' metric lines on', () => {
    const { stack, template } = synth({ perTenantMetrics: true });
    const warnings = Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('perTenantMetrics'));
    expect(warnings).toHaveLength(1);
    expect(envOf(template, 'true')).toBe(2);
  });

  it('creates no per-tenant metric resource with the prop off or on: the metrics are log lines', () => {
    for (const perTenantMetrics of [false, true]) {
      const { template } = synth({ perTenantMetrics });
      for (const filter of Object.values(template.findResources('AWS::Logs::MetricFilter')) as { Properties: { MetricTransformations: { Dimensions?: unknown }[] } }[]) {
        expect(filter.Properties.MetricTransformations[0].Dimensions).toBeUndefined();
      }
    }
  });
});
