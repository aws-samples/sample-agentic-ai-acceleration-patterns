<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Runbook

What to do when an alarm of the sample fires or an operation needs a human. Each row names its signal, how to look, what to change and how to see that it worked. The values below are those of the demo deployment: stack `LayeredTokenExchangeDemo` in `us-west-2`. Use your own stack name and Region.

All commands run from a shell with credentials for the account that holds the stack. They need `jq` and the AWS CLI.

```bash
export AWS_REGION=us-west-2
export STACK_NAME=LayeredTokenExchangeDemo
```

## Alarms and where to see them

The construct creates twelve CloudWatch alarms and exposes them as `LayeredTokenExchange.alarms`. **They have no action.** Until a deployment adds one, an alarm is visible only in the console or through `describe-alarms`. Add an action in the app that uses the construct:

```ts
for (const alarm of tx.alarms) alarm.addAlarmAction(new SnsAction(topic));
```

List the alarms that are firing:

```bash
aws cloudwatch describe-alarms --state-value ALARM --query "MetricAlarms[?contains(AlarmName, '${STACK_NAME}')].[AlarmName,AlarmDescription]" --output text
```

| Alarm (description starts with) | Fires on | Row |
|---|---|---|
| The agent / tool interceptor failed an invocation | Lambda `Errors` of an interceptor, 1 or more in 5 minutes | [Interceptor errors](#interceptor-errors) |
| The agent / tool interceptor took 10 seconds or more | Lambda `Duration` maximum of an interceptor | [Interceptor errors](#interceptor-errors) |
| The agent / tool gateway answered with a 5xx status | gateway `SystemErrors` | [Interceptor errors](#interceptor-errors) |
| The agent / tool gateway answered 10 or more requests with a 4xx status | gateway `UserErrors` (not 429) in 5 minutes | [Interceptor errors](#interceptor-errors) |
| A token exchange was throttled | `Throttled` (metric filter on the audit lines), 1 or more in 5 minutes | [Throttled exchanges](#throttled-exchanges) |
| More than 10000 token exchanges in one hour | `Exchanged` (metric filter), one hour | [Cost alarm](#cost-alarm) |
| A client secret was read by a principal other than the two interceptor roles | CloudTrail `GetSecretValue` through EventBridge | [Control-plane alarm](#control-plane-alarm) |
| The resource policy of a Runtime was written or deleted, or a Runtime or endpoint updated | CloudTrail through EventBridge | [Control-plane alarm](#control-plane-alarm) |

The audit lines are in the log groups named by `auditLogGroupNames` in the published parameter. Read them with:

```bash
aws ssm get-parameter --name /application-plane/shared/token-exchange/layered --query Parameter.Value --output text | jq -r '.auditLogGroupNames[]'
```

In the commands of this runbook, `AGENT_AUDIT_GROUP` is the first name and `TOOL_AUDIT_GROUP` the second. The list is, in order: the agent interceptor's group, the tool interceptor's group and the tool API's group (its HTTP access log, with identifiers only and no audit lines). Two saved Logs Insights queries are in the console under Logs Insights, Queries, named `<stack name>/follow-a-token` and `<stack name>/follow-a-user`. The queries cover the two interceptors' log groups, so they walk a token from the agent ingress to the tool ingress. The tool's own line (hop `tool`) is written by the tool function and is in that function's log group, which is not in the published parameter (the demo stack's `toolLogGroupNames` holds them); run the same query on that group too, or add it to the saved query. Contributor Insights shows the top tenants by exchanges and by refusals.

## Runtime stuck in or slow to leave the deleting state

A Runtime stays in `DELETING` for about 5 minutes after the rest of a destroy is done (specification §7). After that, the sample's cleanup resource waits 90 seconds for late log lines and removes the Runtime's log group ([ADR-0020](../adr/0020-delete-the-runtime-log-groups-with-a-delete-time-custom-resource.md)).

Look at the stack and the Runtime:

```bash
aws cloudformation describe-stack-events --stack-name "$STACK_NAME" --max-items 8 --query "StackEvents[].[Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]" --output text
```

```bash
aws bedrock-agentcore-control list-agent-runtimes --query "agentRuntimes[].[agentRuntimeName,agentRuntimeId,status]" --output text
```

- `DELETING` for less than 15 minutes: wait.
- The stack ends in `DELETE_FAILED` on the cleanup resource (the reason starts with `Log group cleanup failed`): the reason names the error. Fix the cause (usually a permission) and delete the stack again; the cleanup treats a group that is already gone as done.
- The stack ends in `DELETE_FAILED` on the Runtime, or the Runtime stays in `DELETING` for more than 30 minutes: delete the stack again. If it fails twice, open a support case with the Runtime id.

Check that nothing is left (the group name starts with the Runtime's name, shown by the `list-agent-runtimes` call above):

```bash
aws logs describe-log-groups --log-group-name-prefix /aws/bedrock-agentcore/runtimes/ --query "logGroups[].logGroupName" --output text
```

## Throttled exchanges

Signal: the `Throttled` alarm, or `throttled` in the audit lines. A throttled call fails alone with the refusal `throttled`; the client may retry. The pool's token endpoint, not the sample, sets the limit (threat-model T-10).

Which tenant and which hop. The Contributor Insights rule `Refusals` lists tenants and reasons. The same from Logs Insights, over the audit log groups:

```bash
aws logs start-query --log-group-names "$AGENT_AUDIT_GROUP" "$TOOL_AUDIT_GROUP" --start-time "$(( $(date +%s) - 3600 ))" --end-time "$(date +%s)" --query-string 'filter reason = "throttled" | stats count(*) as throttled by hop, tenant | sort throttled desc' --query queryId --output text
```

```bash
aws logs get-query-results --query-id "$QUERY_ID" --query "results[]" --output json
```

`AGENT_AUDIT_GROUP` and `TOOL_AUDIT_GROUP` are the first two names of `auditLogGroupNames` (the `aws ssm get-parameter` command at the top of this runbook); `QUERY_ID` is the id the first call printed.

What to change, in this order:

1. Check the token cache is on (`tokenCache`, default true; [ADR-0002](../adr/0002-cache-exchanged-tokens-per-user-agent-and-scope.md)). With it off, every call is one or more token requests.
2. Ask for a higher request rate for the pool in Service Quotas.
3. A burst from one tenant: the sample sets no per-tenant limit (Known limitation, threat-model T-10). Limit that tenant at the front door of your deployment.

Done when the `Throttled` alarm returns to `OK` and the query above returns no rows for the last hour.

## Interceptor errors

Signal: an interceptor `Errors` or `Duration` alarm, or a gateway 5xx or 4xx alarm. An interceptor that fails ends the call; the gateway does not forward the original request (tested on 2026-12-09, threat-model T-30), so a failure costs availability, not isolation.

Find the functions and their recent errors:

```bash
aws cloudformation list-stack-resources --stack-name "$STACK_NAME" --query "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function' && contains(LogicalResourceId, 'Interceptor')].[LogicalResourceId,PhysicalResourceId]" --output text
```

```bash
aws logs filter-log-events --log-group-name "$AUDIT_GROUP" --start-time "$(( ($(date +%s) - 900) * 1000 ))" --filter-pattern '{ $.decision = "refused" }' --query "events[].message" --output text
```

`AUDIT_GROUP` is one of the first two `auditLogGroupNames` values. Read the `reason` of each line:

| Reason | Meaning | Change |
|---|---|---|
| `exchange refused` | the token endpoint refused the exchange | check the client in the pool and that the secret holds the client's current secret ([client secret rotation](#client-secret-rotation)) |
| `upstream failure`, `internal error` | the token endpoint or Secrets Manager did not answer, or a secret could not be read | check the pool's status and the interceptor role's `GetSecretValue` on its secrets |
| `throttled` | the pool limited the request | [Throttled exchanges](#throttled-exchanges) |
| `invalid token` and the other refusals of specification §5 | a caller sent a bad token | usually a client problem; many in a row are an attack signal, so compare with the 4xx alarm |

A function error that is not a refusal (a timeout, a crash) is in the function's own log group; the function names are in the first call above.

Done when the alarm returns to `OK` and one call through the gateway answers.

## Client secret rotation

The interceptors read each client secret from Secrets Manager once per execution environment and keep it in memory. A rotated secret is therefore picked up only when the environments restart. The secrets are the four kinds named in specification §4. Cognito can hold two active secrets on one app client (`AddUserPoolClientSecret`, `DeleteUserPoolClientSecret`; Cognito API reference, read 2026-12-09), so a rotation need not break calls:

1. Add a second secret to the app client in the pool. The old secret keeps working.
2. Write the new `client_id` and `client_secret` into the sample's Secrets Manager secret (one JSON document, specification §4).
3. Restart the interceptors' execution environments (below).
4. Make one call through the gateway and read its audit line (`decision` `exchanged`).
5. Delete the old secret from the app client.

Restart the execution environments of an interceptor by changing one of its environment variables; the function's next call starts a new environment and reads the secret again:

```bash
aws lambda update-function-configuration --function-name "$FUNCTION_NAME" --environment "$(aws lambda get-function-configuration --function-name "$FUNCTION_NAME" --query Environment --output json | jq -c '.Variables.SECRET_ROTATED_AT = "'"$(date +%s)"'"')"
```

`FUNCTION_NAME` is an interceptor from the list under [Interceptor errors](#interceptor-errors); do both interceptors. The next `cdk deploy` removes the variable and restarts the environments once more, which is harmless. The agents' own tokens live up to 5 minutes in the interceptor's memory; a restart drops them.

Note that `cdk deploy` creates the app client with its first secret. A deploy that replaces the client replaces the secret as well.

## Stop a session

Resource policy statement B denies every principal but the gateway role the data-plane actions, operators included. The stop-a-session path is the `sessionOperatorRole` prop: statement C of the policy denies that role every invoke action, and the role's own identity policy grants `bedrock-agentcore:StopRuntimeSession` and nothing else on the Runtime. The break-glass is to set the prop and deploy; never add a principal by hand to the invoke path.

Find the session. The audit line of the agent interceptor carries the session id it derived (a digest, never the conversation id):

```bash
aws logs filter-log-events --log-group-name "$AGENT_AUDIT_GROUP" --filter-pattern '{ $.user = "'"$USER_SUB"'" }' --query "events[].message" --output text
```

Assume the operator role, then stop the session:

```bash
aws bedrock-agentcore stop-runtime-session --agent-runtime-arn "$RUNTIME_ARN" --runtime-session-id "$SESSION_ID"
```

`USER_SUB` is the user's `sub`; `RUNTIME_ARN` is the agent's Runtime ARN (`runtimeArns` of the agent ingress, or the Runtime's console page); `SESSION_ID` is the `session` field of the line. The session ends within seconds; the next call from that user with the same conversation id starts a new one. Done when `stop-runtime-session` returns without error.

This row has not been followed from a clean shell yet; the integration test (step 19) shows that statement C lets the role stop a session and nothing else.

## Session capacity

The conversation id is the client's, so one user can open as many sessions as it has unique ids. Account limits (AgentCore quotas page, read 2026-12-09): 25 new sessions per second, 5,000 active sessions per account in US East (N. Virginia) and US West (Oregon) and 2,500 in other Regions, 15 minutes idle timeout, 8 hours maximum duration. The sample sets no per-user cap (Known limitation, threat-model T-32).

There is no alarm for it. If new calls fail with a capacity refusal from the gateway (the 4xx and 5xx alarms may fire), find the users that opened the most sessions in the last hour:

```bash
aws logs start-query --log-group-names "$AGENT_AUDIT_GROUP" --start-time "$(( $(date +%s) - 3600 ))" --end-time "$(date +%s)" --query-string 'filter hop = "agent-ingress" and decision = "exchanged" | stats count_distinct(session) as sessions by tenant, user | sort sessions desc | limit 20' --query queryId --output text
```

Then read the result with `get-query-results` as under [Throttled exchanges](#throttled-exchanges). To free capacity, stop the sessions of the user at the top ([Stop a session](#stop-a-session)), and put a per-user cap at the front door of your deployment. Done when new calls succeed again.

## Control-plane alarm

Two EventBridge rules watch CloudTrail management events and feed two alarms:

- **Resource-policy and Runtime changes.** Event source `bedrock-agentcore.amazonaws.com`, events `UpdateAgentRuntime`, `UpdateAgentRuntimeEndpoint`, `PutResourcePolicy` and `DeleteResourcePolicy` (Service Authorization Reference for Amazon Bedrock AgentCore, read 2026-12-09). **No principal is excluded and no Runtime is selected, so a deploy of this sample raises it, and so does any other Runtime in the account.** A resource-policy write or a Runtime update can reopen the data path or swap the image (threat-model T-34).
- **Secret reads.** Event source `secretsmanager.amazonaws.com`, event `GetSecretValue` on a secret whose name starts like the sample's client secrets, by any principal other than the two interceptor roles (threat-model T-8, T-19).

The integration run raises the first alarm too: its deploy, the case-3 write of step 19 and the teardown each make one of those calls.

How to tell a deploy from another change. Find who made the call, from where and when:

```bash
aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventSource,AttributeValue=bedrock-agentcore.amazonaws.com --max-results 50 --query "Events[?EventName=='PutResourcePolicy' || EventName=='DeleteResourcePolicy' || EventName=='UpdateAgentRuntime' || EventName=='UpdateAgentRuntimeEndpoint'].[EventTime,EventName,Username]" --output text
```

A deploy shows the CloudFormation execution role (or the role your pipeline uses) and falls inside a stack update in `describe-stack-events`. Anything else, such as a person's role or a time with no stack update, is a change to check at once: read the Runtime's current resource policy and compare it with the sample's three statements (specification R-15).

```bash
aws bedrock-agentcore-control get-resource-policy --resource-arn "$RUNTIME_ARN" --query policy --output text
```

For a secret read, `lookup-events` with `AttributeKey=EventName,AttributeValue=GetSecretValue` names the caller. A read by anyone but the two interceptor roles means the client secret may be known: rotate it ([Client secret rotation](#client-secret-rotation)).

Known limitation, tested on 2026-12-09 in a test account in `us-west-2` that had no trail of its own ([ADR-0021](../adr/0021-raise-operations-alarms-from-metrics-and-event-rules-without-actions.md)):

- **The write events reach EventBridge.** A `PutResourcePolicy` call made by hand raised the control-plane alarm in the same five-minute period. That alarm needs no trail.
- **The read event did not.** A `GetSecretValue` call on one of the stack's secrets is in CloudTrail event history (`lookup-events` shows it), but the secret-read rule did not match it in the 20 minutes after, so the secret-read alarm did not fire there. The rule had the default state, and EventBridge delivers read-only management events only to a rule in the state `ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS`. The rule now has that state and also matches a caller that is not a role session (an IAM user, the root user, a federated user); this has not been run live yet. To confirm it, make one `get-secret-value` call from a principal other than the two interceptor roles and watch the alarm. If it still does not fire, create a trail that logs read and write management events in the Region and test again. Until it is confirmed, rely on `lookup-events` for `GetSecretValue`.

## Cost alarm

Every `exchanged` audit line is one token request that the user pool is billed for (specification §7). The `ExchangeCost` alarm fires when more than 10000 exchanges happen in one hour. The number is a starting point in `src/observability/observability.ts` (`EXCHANGES_PER_HOUR_ALARM`); set your own from your expected traffic and the pool's request price.

Which tenant is responsible:

```bash
aws logs start-query --log-group-names "$AGENT_AUDIT_GROUP" "$TOOL_AUDIT_GROUP" --start-time "$(( $(date +%s) - 3600 ))" --end-time "$(date +%s)" --query-string 'filter decision = "exchanged" | stats count(*) as exchanges by tenant | sort exchanges desc | limit 20' --query queryId --output text
```

Read the result with `get-query-results`. Cache hits are not counted (they write `cached`), so a low hit rate raises the cost: check `tokenCache` first. Fixed costs (gateways, secrets, log retention) are not in this alarm. With `perTenantMetrics` on, the same counts are metrics per tenant and hop, at a cost that grows with the tenants (ADR-0007).
