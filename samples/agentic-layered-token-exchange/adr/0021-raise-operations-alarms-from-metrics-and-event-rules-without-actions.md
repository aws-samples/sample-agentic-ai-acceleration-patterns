<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0021: Raise operations alarms from metrics and event rules, without actions

- Status: Proposed
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
The sample needs alarms for interceptor errors and duration, gateway 4xx and 5xx, throttled exchanges, cost, secret reads by other principals, and control-plane changes on the Runtime ([threat-model](../threat-model.md) T-8, T-10, T-19, T-34). Lambda publishes its own metrics. The AgentCore gateways publish `UserErrors` and `SystemErrors` to the `AWS/Bedrock-AgentCore` namespace; `list-metrics` on 2026-12-09 showed that each gateway has a rolled-up series under the dimensions `Resource` (the gateway ARN), `Operation` (`InvokeGateway`) and `Protocol` (`HTTP` for the agent gateway, `MCP` for the tool gateway). CloudTrail records secret reads and control-plane calls as management events, and EventBridge can match them.

Decision drivers: no per-tenant metric by default (ADR-0007); an alarm for each named risk; no choice made for the deployment that it did not ask for (a topic, an address); alarms that a test can show exist.

## Options considered
### Option 1: Alarms with an SNS topic and an address prop
Pros: notifications work at once. Cons: a new prop and a topic with a key and a policy; the address is the deployment's decision, not the sample's.
### Option 2: Alarms with no action, exposed as `alarms`
Pros: nothing is chosen for the deployment; one line adds an action. Cons: an alarm nobody wired is visible only in the console.
### Option 3: One CloudWatch Logs metric filter per event
Pros: no EventBridge. Cons: CloudTrail logs to a log group only with a trail, which the sample does not create.

## Decision
Option 2, with metrics for what publishes them and EventBridge rules for CloudTrail events. Lambda `Errors` and `Duration` per interceptor, gateway `SystemErrors` and `UserErrors` per gateway, and metric filters on the audit lines for `throttled` and for `exchanged` (the cost alarm, 10,000 per hour as a starting value). Two EventBridge rules feed one alarm each through the rule's `TriggeredRules` metric: `GetSecretValue` on a secret whose name starts like the sample's, by any principal other than the two interceptor roles; and `UpdateAgentRuntime`, `UpdateAgentRuntimeEndpoint`, `PutResourcePolicy` and `DeleteResourcePolicy` from `bedrock-agentcore.amazonaws.com` by any principal, with no Runtime selected. The event names come from the Service Authorization Reference for Amazon Bedrock AgentCore, read 2026-12-09. One EventBridge pattern with one wildcard per secret was refused as too complex on 2026-12-09, so the secret rule matches one shared name prefix (the first 24 characters of the secrets' logical ids).

## Consequences
The runbook says how to add an action and how to tell a deploy from another change: the control-plane alarm fires on every deploy and on any Runtime in the account. Not built: an alarm on direct invocation of the two interceptors, because that is a Lambda data event that needs a trail (specification §8, T-19), a Known limitation. The secret-read rule can match another secret in the account that starts with the same prefix. Tested on 2026-12-09 in a test account in `us-west-2` with no trail of its own: a `PutResourcePolicy` call raised the control-plane alarm within the same five-minute period, so write management events reach EventBridge without a trail. A `GetSecretValue` call on one of the stack's secrets did not match the secret-read rule in the 20 minutes after it, although CloudTrail event history shows it. The cause found afterwards: EventBridge delivers read-only management events (Get, List, Describe) only to a rule in the state `ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS`, and the rule had the default `ENABLED`. The rule now has that state, and a second branch that also matches any caller whose identity type is not an assumed role (an IAM user, the root user, a federated user), because a pattern that excludes only role ARNs does not match a caller with no role session. Neither change has been run live yet, and no integration step reads a secret as another principal; one manual `get-secret-value` call from another principal confirms the alarm (runbook). Until then the secret-read alarm is built but untested live, and the runbook says so. A unit test checks that every alarm exists and none has an action; the saved-query and rule shapes are checked there too.
