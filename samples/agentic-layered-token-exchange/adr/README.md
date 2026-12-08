<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Architecture decision records

One file per decision, named for the decision, with no sequence number. A
record cites another by a link to its file. Sorted by date, newest first; same
date, by title.

| Title | Status | Date |
|---|---|---|
| [Accept one token kind at each entrance](./accept-one-token-kind-at-each-entrance.md) | Proposed | 2026-12-08 |
| [Cache exchanged tokens per user, agent and scope](./cache-exchanged-tokens-per-user-agent-and-scope.md) | Proposed | 2026-12-08 |
| [Consume a pool and add the exchange resources to it](./consume-a-pool-and-add-the-exchange-resources-to-it.md) | Proposed | 2026-12-08 |
| [Drive the integration test with integ-runner](./drive-the-integration-test-with-integ-runner.md) | Proposed | 2026-12-08 |
| [Exchange at the agent ingress in an API Gateway Lambda](./exchange-at-the-agent-ingress-in-an-api-gateway-lambda.md) | Proposed | 2026-12-08 |
| [Exchange the token at every isolation boundary](./exchange-the-token-at-every-isolation-boundary.md) | Proposed | 2026-12-08 |
| [Join audit lines on the token identifier](./join-audit-lines-on-the-token-identifier.md) | Proposed | 2026-12-08 |
| [Make per-tenant metrics opt-in](./make-per-tenant-metrics-opt-in.md) | Proposed | 2026-12-08 |
| [Match the agent before exchanging](./match-the-agent-before-exchanging.md) | Proposed | 2026-12-08 |
| [Publish one JSON parameter](./publish-one-json-parameter.md) | Proposed | 2026-12-08 |
| [Re-implement the gateway wiring instead of importing it](./re-implement-the-gateway-wiring-instead-of-importing-it.md) | Proposed | 2026-12-08 |
| [Run the tool-ingress exchange in a gateway interceptor](./run-the-tool-ingress-exchange-in-a-gateway-interceptor.md) | Proposed | 2026-12-08 |
| [Share one audience and give each tool its own scope](./share-one-audience-and-give-each-tool-a-scope.md) | Proposed | 2026-12-08 |
| [Use a deterministic demo agent](./use-a-deterministic-demo-agent.md) | Proposed | 2026-12-08 |
| [Use delegation-only exchanging clients](./use-delegation-only-exchanging-clients.md) | Proposed | 2026-12-08 |
