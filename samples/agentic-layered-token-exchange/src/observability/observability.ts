// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Annotations, Duration, Names, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import { IFunction } from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { ResolvedConfig } from '../props';
import { METRIC_NAMESPACE } from '../shared/audit';

/**
 * Exchanges per hour above which the cost alarm fires. Every `exchanged` line
 * is one Cognito token request that the pool is billed for (spec §7). The value
 * is a starting point: a deployment sets its own from its expected traffic and
 * the pool's per-request price.
 * shortcut: a fixed threshold, not a prop; promote it to a prop when a
 * deployment needs a different one.
 */
export const EXCHANGES_PER_HOUR_ALARM = 10_000;

/** CloudFormation keeps the first characters of a logical id in a generated secret name (27 were seen on 2026-12-09). */
export const SECRET_PREFIX_LENGTH = 24;

function commonPrefix(values: readonly string[]): string {
  let prefix = values[0] ?? '';
  for (const value of values) while (!value.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return prefix;
}

/** 4xx answers (other than 429) from one gateway in five minutes at or above which its alarm fires. */
export const GATEWAY_4XX_ALARM = 10;

/** Lambda duration, in milliseconds, above which an interceptor alarm fires (the function timeout is 15 seconds). */
export const INTERCEPTOR_DURATION_ALARM_MS = 10_000;

/**
 * The CloudTrail management events the control-plane alarm watches. Read from
 * the Service Authorization Reference for Amazon Bedrock AgentCore on
 * 2026-12-09: `UpdateAgentRuntime` and `UpdateAgentRuntimeEndpoint` are the
 * calls that change a Runtime or its endpoint; `PutResourcePolicy` and
 * `DeleteResourcePolicy` change the resource policy of spec R-15. The event
 * source is `bedrock-agentcore.amazonaws.com`.
 */
export const CONTROL_PLANE_EVENT_NAMES: readonly string[] = [
  'UpdateAgentRuntime',
  'UpdateAgentRuntimeEndpoint',
  'PutResourcePolicy',
  'DeleteResourcePolicy',
];

/** The saved queries' text, exported so a test can check it against the audit line keys. */
export const FOLLOW_TOKEN_QUERY = [
  'fields @timestamp, hop, decision, reason, user, tenant, agent, scope, jti_in, jti_out',
  '| filter jti_in = \'{{jti}}\' or jti_out = \'{{jti}}\'',
  '| sort @timestamp asc',
].join('\n');

export const FOLLOW_USER_QUERY = [
  'fields @timestamp, hop, decision, reason, tenant, agent, scope, session, jti_in, jti_out',
  '| filter user = \'{{user}}\'',
  '| sort @timestamp asc',
  '| limit 200',
].join('\n');

export interface ObservabilityProps {
  readonly config: ResolvedConfig;
  /** The agent interceptor and the tool interceptor, with the log groups their audit lines go to. */
  readonly interceptors: readonly { readonly name: string; readonly function: IFunction; readonly logGroup: logs.ILogGroup }[];
  /** Every log group that holds audit lines (the interceptors' groups). */
  readonly auditLogGroups: readonly logs.ILogGroup[];
  /**
   * The two gateways: name, ARN and the `Protocol` dimension their metrics
   * carry (the agent gateway publishes `HTTP`, the tool gateway `MCP`; read
   * with `list-metrics` on 2026-12-09).
   */
  readonly gateways: readonly { readonly name: string; readonly arn: string; readonly protocol: 'HTTP' | 'MCP' }[];
  /**
   * Logical ids of the secrets that hold client credentials. CloudFormation
   * names each secret from the start of its logical id, so the rule matches
   * the longest start they share (at most {@link SECRET_PREFIX_LENGTH}
   * characters). EventBridge refuses a pattern with one wildcard per secret
   * ("Rule is too complex", seen on 2026-12-09), so one prefix is used.
   */
  readonly secretLogicalIds: readonly string[];
  /** ARNs of the roles that may read those secrets: the two interceptor roles. */
  readonly secretReaderRoleArns: readonly string[];
}

/**
 * Audit and operations (spec §7): Contributor Insights rules, metric
 * filters, alarms, the saved Logs Insights queries and the opt-in per-tenant
 * metrics. Every alarm has no action: the construct exposes them as `alarms`,
 * and the deployment adds its own action (the runbook says how).
 */
export class Observability extends Construct {
  /** Every alarm of the construct, for the consumer to attach an action to. */
  public readonly alarms: readonly cloudwatch.Alarm[];

  public constructor(scope: Construct, constructId: string, props: ObservabilityProps) {
    super(scope, constructId);
    const alarms: cloudwatch.Alarm[] = [];
    const groupNames = props.auditLogGroups.map((g) => g.logGroupName);

    // Contributor Insights: the top tenants by exchanges and by refusals,
    // keyed on the verified `tenant` field (ADR-0007). Billed per rule and
    // matched event, not per tenant.
    const rule = (name: string, keys: string[], decision: string): void => {
      new cloudwatch.CfnInsightRule(this, name, {
        ruleName: `${Names.uniqueResourceName(this, { maxLength: 80, separator: '-', allowedSpecialCharacters: '-' })}-${name}`,
        ruleState: 'ENABLED',
        ruleBody: JSON.stringify({
          Schema: { Name: 'CloudWatchLogRule', Version: 1 },
          LogGroupNames: groupNames,
          LogFormat: 'JSON',
          Contribution: { Keys: keys, Filters: [{ Match: '$.decision', In: [decision] }] },
          AggregateOn: 'Count',
        }),
      });
    };
    rule('Exchanges', ['$.tenant'], 'exchanged');
    rule('Refusals', ['$.tenant', '$.reason'], 'refused');

    // Metric filters on the audit lines: no tenant dimension, so a fixed number of metrics.
    const counter = (id: string, metricName: string, pattern: logs.IFilterPattern): void => {
      props.auditLogGroups.forEach((group, index) => {
        new logs.MetricFilter(this, `${id}-${index}`, {
          logGroup: group,
          metricNamespace: METRIC_NAMESPACE,
          metricName,
          filterPattern: pattern,
          metricValue: '1',
        });
      });
    };
    counter('Exchanged', 'Exchanged', logs.FilterPattern.stringValue('$.decision', '=', 'exchanged'));
    counter('Refused', 'Refused', logs.FilterPattern.stringValue('$.decision', '=', 'refused'));
    counter('Throttled', 'Throttled', logs.FilterPattern.stringValue('$.reason', '=', 'throttled'));
    const metric = (metricName: string, period: Duration): cloudwatch.Metric =>
      new cloudwatch.Metric({ namespace: METRIC_NAMESPACE, metricName, statistic: 'Sum', period });

    const alarm = (id: string, description: string, m: cloudwatch.IMetric, threshold: number): cloudwatch.Alarm => {
      const a = new cloudwatch.Alarm(this, id, {
        alarmDescription: description,
        metric: m,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarms.push(a);
      return a;
    };

    for (const interceptor of props.interceptors) {
      alarm(`Errors-${interceptor.name}`, `The ${interceptor.name} interceptor failed an invocation (runbook: interceptor errors).`,
        interceptor.function.metricErrors({ period: Duration.minutes(5), statistic: 'Sum' }), 1);
      alarm(`Duration-${interceptor.name}`, `The ${interceptor.name} interceptor took ${INTERCEPTOR_DURATION_ALARM_MS / 1000} seconds or more (runbook: interceptor errors).`,
        interceptor.function.metricDuration({ period: Duration.minutes(5), statistic: 'Maximum' }), INTERCEPTOR_DURATION_ALARM_MS);
    }
    // The gateways publish their own metrics to AWS/Bedrock-AgentCore, rolled up per gateway
    // under the dimensions Resource (the gateway ARN), Operation and Protocol.
    for (const gateway of props.gateways) {
      const gatewayMetric = (metricName: 'UserErrors' | 'SystemErrors'): cloudwatch.Metric => new cloudwatch.Metric({
        namespace: 'AWS/Bedrock-AgentCore',
        metricName,
        dimensionsMap: { Resource: gateway.arn, Operation: 'InvokeGateway', Protocol: gateway.protocol },
        statistic: 'Sum',
        period: Duration.minutes(5),
      });
      alarm(`Gateway5xx-${gateway.name}`, `The ${gateway.name} gateway answered with a 5xx status (runbook: interceptor errors).`, gatewayMetric('SystemErrors'), 1);
      alarm(`Gateway4xx-${gateway.name}`, `The ${gateway.name} gateway answered ${GATEWAY_4XX_ALARM} or more requests with a 4xx status other than 429 in 5 minutes (runbook: interceptor errors).`,
        gatewayMetric('UserErrors'), GATEWAY_4XX_ALARM);
    }
    alarm('Throttled', 'A token exchange was throttled by the pool (runbook: throttled exchanges).', metric('Throttled', Duration.minutes(5)), 1);
    alarm('ExchangeCost', `More than ${EXCHANGES_PER_HOUR_ALARM} token exchanges in one hour: each is billed to the pool (runbook: cost alarm).`,
      metric('Exchanged', Duration.hours(1)), EXCHANGES_PER_HOUR_ALARM);

    // EventBridge rules on CloudTrail management events, each with an alarm on
    // the rule's own TriggeredRules metric.
    // readEvents: EventBridge delivers read-only management events (Get, List,
    // Describe) only to a rule in this state, and only when a trail records
    // them (ADR-0021).
    const eventAlarm = (id: string, description: string, pattern: events.EventPattern, readEvents = false): void => {
      const r = new events.Rule(this, `${id}Rule`, { description, eventPattern: pattern });
      if (readEvents) {
        (r.node.defaultChild as events.CfnRule).state = 'ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS';
      }
      alarm(id, description, new cloudwatch.Metric({
        namespace: 'AWS/Events', metricName: 'TriggeredRules', dimensionsMap: { RuleName: r.ruleName }, statistic: 'Sum', period: Duration.minutes(5),
      }), 1);
    };
    const secretPrefix = commonPrefix(props.secretLogicalIds).slice(0, SECRET_PREFIX_LENGTH);
    eventAlarm('SecretRead',
      'A client secret of the sample was read by a principal other than the two interceptor roles (runbook: control-plane alarm, threat-model T-8, T-19).',
      {
        detailType: ['AWS API Call via CloudTrail'],
        detail: {
          eventSource: ['secretsmanager.amazonaws.com'],
          eventName: ['GetSecretValue'],
          // A caller names a secret by its name or by its ARN.
          requestParameters: { secretId: [{ prefix: secretPrefix }, { wildcard: `arn:*:secret:${secretPrefix}*` }] },
          // Two branches: a role session other than the interceptor roles, or
          // a caller that is not a role session at all (an IAM user, the root
          // user, a federated user). anything-but alone does not match when
          // sessionIssuer is absent, and userIdentity.type is always present.
          $or: [
            { userIdentity: { sessionContext: { sessionIssuer: { arn: [{ 'anything-but': props.secretReaderRoleArns }] } } } },
            { userIdentity: { type: [{ 'anything-but': ['AssumedRole'] }] } },
          ],
        },
      }, true);
    eventAlarm('ControlPlane',
      'The resource policy of an agent Runtime was written or deleted, or a Runtime or its endpoint was updated, by any principal; a deploy raises it too (runbook: control-plane alarm, threat-model T-34).',
      {
        detailType: ['AWS API Call via CloudTrail'],
        detail: { eventSource: ['bedrock-agentcore.amazonaws.com'], eventName: [...CONTROL_PLANE_EVENT_NAMES] },
      });

    // Saved queries: follow one token identifier, or one user's calls (ADR-0006).
    const queries: [string, string, string, { name: string; description: string }[]][] = [
      ['FollowToken', 'follow-a-token', FOLLOW_TOKEN_QUERY, [{ name: 'jti', description: 'A token identifier (jti_in or jti_out of any line); repeat with the next identifier to walk the chain' }]],
      ['FollowUser', 'follow-a-user', FOLLOW_USER_QUERY, [{ name: 'user', description: 'The user (the sub claim of the sign-in token)' }]],
    ];
    for (const [id, name, queryString, parameters] of queries) {
      new logs.CfnQueryDefinition(this, id, {
        name: `${Stack.of(this).stackName}/${name}`,
        queryString,
        queryLanguage: 'CWLI',
        logGroupNames: groupNames,
        parameters,
      });
    }

    if (props.config.perTenantMetrics) {
      Annotations.of(this).addWarning(
        'perTenantMetrics is on: each interceptor writes CloudWatch metrics (Exchanges, Refusals) with the tenant as a dimension, so the number of custom metrics grows with the tenants: tenants x 2 hops x 2 metrics. Custom metrics are billed per metric per month; check the CloudWatch pricing page for the current price. With the prop off, the Contributor Insights rules give the top tenants at no per-tenant metric (ADR-0007).',
      );
    }

    this.alarms = alarms;
  }
}
