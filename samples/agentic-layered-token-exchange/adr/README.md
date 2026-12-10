<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Architecture decision records

One file per decision, `NNNN-short-kebab-title.md`, numbered from 0001 and never
reused. A record cites another as `ADR-NNNN` with a link to its file.

| Number | Title | Status | Date |
|---|---|---|---|
| [0001](./0001-accept-one-token-kind-at-each-entrance.md) | Accept one token kind at each entrance | Proposed | 2026-12-08 |
| [0002](./0002-cache-exchanged-tokens-per-user-agent-and-scope.md) | Cache exchanged tokens per user, agent and scope | Proposed | 2026-12-08 |
| [0003](./0003-consume-a-pool-and-add-the-exchange-resources-to-it.md) | Consume a pool and add the exchange resources to it | Proposed | 2026-12-08 |
| [0004](./0004-drive-the-integration-test-with-integ-runner.md) | Drive the integration test with integ-runner | Superseded by [0022](./0022-drive-the-integration-test-with-the-cdk-cli.md) | 2026-12-08 |
| [0005](./0005-exchange-the-token-at-every-isolation-boundary.md) | Exchange the token at every isolation boundary | Proposed | 2026-12-08 |
| [0006](./0006-join-audit-lines-on-the-token-identifier.md) | Join audit lines on the token identifier | Proposed | 2026-12-08 |
| [0007](./0007-make-per-tenant-metrics-opt-in.md) | Make per-tenant metrics opt-in | Proposed | 2026-12-08 |
| [0008](./0008-match-the-agent-before-exchanging.md) | Match the agent before exchanging | Proposed | 2026-12-08 |
| [0009](./0009-publish-one-json-parameter.md) | Publish one JSON parameter | Proposed | 2026-12-08 |
| [0010](./0010-re-implement-the-gateway-wiring-instead-of-importing-it.md) | Re-implement the gateway wiring instead of importing it | Proposed | 2026-12-08 |
| [0011](./0011-run-the-tool-ingress-exchange-in-a-gateway-interceptor.md) | Run the tool-ingress exchange in a gateway interceptor | Proposed | 2026-12-08 |
| [0012](./0012-share-one-audience-and-give-each-tool-a-scope.md) | Share one audience and give each tool its own scope | Proposed | 2026-12-08 |
| [0013](./0013-use-a-deterministic-demo-agent.md) | Use a deterministic demo agent | Proposed | 2026-12-08 |
| [0014](./0014-use-delegation-only-exchanging-clients.md) | Use delegation-only exchanging clients | Proposed | 2026-12-08 |
| [0015](./0015-derive-the-runtime-session-and-user-id-in-the-interceptor.md) | Derive the Runtime session and user id in the interceptor | Proposed | 2026-12-09 |
| [0016](./0016-exchange-at-the-agent-ingress-in-an-api-gateway-lambda.md) | Exchange at the agent ingress in an API Gateway Lambda | Rejected | 2026-12-09 |
| [0017](./0017-pass-the-exchanged-token-and-the-agent-token-in-custom-headers.md) | Pass the exchanged token and the agent token in custom headers | Proposed | 2026-12-09 |
| [0018](./0018-put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor.md) | Put the agent door on an AgentCore Gateway with a request interceptor | Proposed | 2026-12-09 |
| [0019](./0019-use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy.md) | Use IAM inbound auth on the Runtime with a gateway-only policy | Proposed | 2026-12-09 |
| [0020](./0020-delete-the-runtime-log-groups-with-a-delete-time-custom-resource.md) | Delete the Runtime log groups with a delete-time custom resource | Proposed | 2026-12-09 |
| [0021](./0021-raise-operations-alarms-from-metrics-and-event-rules-without-actions.md) | Raise operations alarms from metrics and event rules, without actions | Proposed | 2026-12-09 |
| [0022](./0022-drive-the-integration-test-with-the-cdk-cli.md) | Drive the integration test with the CDK CLI | Proposed | 2026-12-10 |
