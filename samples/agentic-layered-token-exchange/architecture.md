<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Architecture: Agentic Layered Token Exchange

This document describes the implemented state. The reasons for each choice are
in [adr/](adr/README.md), the specification is
[design/agentic-layered-token-exchange.spec.md](design/agentic-layered-token-exchange.spec.md),
and the threats are in [threat-model.md](threat-model.md). Records are cited
inline as `(ADR-NNNN)`.

## Status

| Item | State |
|---|---|
| Construct and demo stack | Implemented. |
| Unit tests and build | Green on the merged tree: `npx projen build` passes with 28 test suites and 608 tests, and `tsc` on the tests is clean. |
| Integration test | Verified by a live run on 2026-12-10 in `us-west-2`, commit `3609f58`: 194 checks passed, 8 skipped, 0 failed. Deploy 713 s, scenario 1192 s, destroy 1128 s. The pool equalled its snapshot after the run. Later commits removed an unused stub module, renamed the deployed check stack and reworded comments, messages and acknowledgement reasons, and the integration test has not run on them. |
| Not confirmed live | The secret-read alarm (ADR-0021). The run did not make a read from another principal and watch the alarm. |
| Region | `us-west-2` only. No other Region is shown to support AgentCore Gateway with interceptors, AgentCore Runtime and Cognito token exchange together. |

What the run covered, and the eight skipped checks, are in
[integration-test.md](integration-test.md).

## Purpose

A tenant user calls an agent, and the agent calls tools. The sample answers
three questions at every call from the token the receiver holds: which tenant,
which caller (the user, or an agent acting for the user, and which agent), and
what it may do here. It does so with OAuth 2.0 token exchange (RFC 8693) on
Amazon Cognito, applied at two boundaries (ADR-0005):

| Boundary | Receives | Issues | Holder afterwards |
|---|---|---|---|
| Agent gateway | the user's access token | hop-1 token: audience `tools`, the agent's declared scopes, the agent in `act` | the agent, for one call |
| Tool gateway | the hop-1 token and the agent's own token | hop-2 token: audience `tools`, exactly one scope, the agent in `act` | the tool |

The agent never holds the user's token. A tool never holds more than one scope.
The audience is fixed after the first exchange, so every tool shares the audience
`tools` and differs by scope (ADR-0012).

## Diagrams

![Components](diagrams/agentic-layered-token-exchange.components.drawio.svg)

![AWS architecture](diagrams/agentic-layered-token-exchange.drawio.svg)

Sources: [components](diagrams/agentic-layered-token-exchange.components.drawio),
[AWS architecture](diagrams/agentic-layered-token-exchange.drawio).

## Actors and identity

| Caller | Credential | Checked by |
|---|---|---|
| Tenant user to the agent gateway | pool access token | gateway authorizer (client), then the agent interceptor (signature, client, token kind, path, tenant) |
| Agent interceptor to Cognito | agent-ingress client secret, agent client secret | Cognito token endpoint |
| Agent gateway to the Runtime | the gateway role's SigV4 credentials, with a session id and a user id | the Runtime's resource policy, then session pinning |
| Any other caller to the Runtime | an IAM role or a bearer token | resource policy (explicit deny, data plane only) |
| Agent to the tool gateway | hop-1 token, `x-agent-token` | gateway JWT authorizer, then the tool interceptor |
| Tool interceptor to Cognito | tool-ingress client secret | Cognito token endpoint |
| Tool gateway to a tool | hop-2 token | HTTP API JWT authorizer, then the tool |

The tenant is a claim (`tenant_id`), written by the pool's pre token generation
trigger at sign-in and on every exchange. Every receiver refuses a token with no
tenant or with more than one.

## Components

| Component | Runs on | Job | Records |
|---|---|---|---|
| User pool (consumed) | Cognito, with managed login version 2 | Issues user tokens and runs the exchange. The construct adds resource servers `tools` and `agent` and the app clients. | ADR-0003 |
| Exchanging clients | Cognito app clients | `agent-ingress` and `tool-ingress`: delegation-only, so no exchange can omit the actor. | ADR-0014 |
| Agent clients | Cognito app clients | One per agent. Client credentials with scope `agent/invoke` only. The token is the actor token. | ADR-0005 |
| Target fallback client | Cognito app client | The tool gateway's outbound credential until the tool interceptor replaces it. Its token holds no tool scope. | ADR-0011 |
| Agent gateway | AgentCore Gateway, no protocol type, custom JWT authorizer | The door for agents. One Runtime target per declared agent. | ADR-0018 |
| Agent interceptor | Lambda, request interceptor | Verifies the user token, matches the path exactly, exchanges, derives the session and user ids, builds the outgoing request from an allow-list. | ADR-0008, ADR-0015, ADR-0017 |
| Agent (demo) | AgentCore Runtime, container, IAM inbound auth | Holds hop-1 and agent tokens for one call, holds no secret, makes no model call. | ADR-0013, ADR-0019 |
| Runtime resource policy | Runtime and endpoint | Statement A allows the gateway role. Statement B denies every other principal every data-plane action. Statement C, with `sessionOperatorRole` set, denies the operator role every action on the Runtime except `StopRuntimeSession` and the control-plane list. | ADR-0019 |
| Tool gateway | AgentCore Gateway (MCP), custom JWT authorizer | The door for tools. One target per tool. | ADR-0011 |
| Tool interceptor | Lambda, request interceptor | Verifies both tokens, matches the agent, exchanges per tool call, strips `x-agent-token`. | ADR-0008, ADR-0002 |
| Tools (demo) | API Gateway HTTP API with JWT authorizer, Lambda | Check client, `act`, tenant and exactly one scope. Hold synthetic data for tenants A and B. | ADR-0012 |
| Exchange secrets | Secrets Manager | Four kinds of client secret, each read only by the role that needs it. | threat T-19 |
| Audit log | CloudWatch Logs | One structured line per hop, joined on `jti`. | ADR-0006 |
| Observability | CloudWatch alarms, Contributor Insights, saved queries, EventBridge rules | Twelve alarms without actions, top-tenant views, a join query. | ADR-0007, ADR-0021 |
| Log group cleanup | Lambda-backed custom resource | Deletes the Runtimes' platform log groups after a delay at destroy. | ADR-0020 |

Two gateways exist because a Runtime target cannot sit on a gateway that has a
protocol type, and the tool gateway speaks MCP.

Trust zones. The agent gateway zone (identity provider, agent gateway, agent
interceptor, secrets) holds the user's token and every exchanging client secret.
The agent zone (the agent) holds a hop-1 token and its actor token for one call.
The tool zone (tool gateway, tool interceptor, tools) holds one-scope tokens. The
tool interceptor sits on the boundary: it receives the agent's tokens and holds
the tool-ingress secret.

## Data model

The sample owns no table.

| Item | Where | Content |
|---|---|---|
| Agent map and settings | interceptor environment | Agent name to client id, secret ARN and declared scopes. Issuer, keys and token endpoint URLs, audience, tenant claim name, cache cutoff. |
| Agent-token cache | agent interceptor memory | One entry per declared agent, dropped `tokenCacheCutoffSeconds` before `exp`. Shared by all users of one execution environment. |
| Token cache | tool interceptor memory | Key `(inbound jti, agent client id, scope)`, at most 256 entries, oldest evicted first, never kept past the hop-1 token's `exp` (ADR-0002). |
| Client secrets | Secrets Manager | One JSON value each, removed with the stack. |
| Session state | the Runtime's microVM | The demo agent's per-session id and call counter. |
| Synthetic data | tool Lambda code | Reports and billing lines for tenants `A` and `B`. |

Both caches live in one Lambda execution environment, so a cold start or a
second concurrent environment makes its own requests.

## Workflows

### Call through the agent

1. The user signs in and calls `POST <agent gateway url>/<agent>/invocations`
   with the access token as bearer and, optionally, `X-Conversation-Id`.
2. The gateway's authorizer admits tokens from the sign-in clients only.
3. The agent interceptor matches the path exactly against a declared agent,
   verifies the token, refuses a token that already carries `act` or `aud`, and
   checks the tenant. It gets the agent's token (cache or client credentials)
   and exchanges the user's token for a hop-1 token. It writes one audit line.
4. The interceptor builds the outgoing request from scratch. It forwards only
   `content-type` and `accept`, sets the hop-1 token and the agent token in two
   custom headers, and sets the session id and user id. The user's token is not
   passed on.
5. The gateway calls the Runtime with the gateway role. The platform runs the
   call in the microVM of that session and refuses a different user id on it.
6. The agent calls the tool gateway with the hop-1 token as bearer and its own
   token in `x-agent-token`.
7. The tool interceptor verifies both tokens, compares the agent token's
   `client_id` with `act.client_id`, reads its cache or exchanges the hop-1 token
   for a token with that tool's one scope, removes `x-agent-token`, and writes
   one audit line.
8. The tool runs its own checks, answers and writes one audit line.

### Session id and user id

The interceptor derives both from verified values only. The session id is the
SHA-256 of the length-prefixed tenant, user `sub`, agent client id and
conversation id. The user id is the SHA-256 of the length-prefixed tenant and
`sub`. A client sets neither (ADR-0015). One user and conversation always reach
the same microVM, and no other user's call reaches it.

### Deploy and teardown

The demo stack adds the managed login domain to the consumed pool, deploys the
construct and publishes one parameter, `/application-plane/shared/token-exchange/layered`
(ADR-0009). The destroy removes the domain and everything else the stack created
and leaves the pool as found. The Runtime leaves the deleting state about 5
minutes after the rest is gone. The cleanup resource then removes the Runtimes'
log groups.

## Audit and observability

`tenant` is a field in every audit line, read from the verified claim. A line
carries identifiers only, never a token or a secret. Lines join on `jti` from the
tool back to the user's sign-in token (ADR-0006). The agent-ingress line carries
the session hash and never the conversation id.

| Signal | Where |
|---|---|
| Audit lines | One log group per component, retention set |
| Top tenants by exchanges and refusals | Contributor Insights rules on the audit lines |
| Join and per-user queries | Saved Logs Insights queries `<stack name>/follow-a-token` and `<stack name>/follow-a-user` |
| Per-tenant metrics | Off by default, opt in with `perTenantMetrics` (ADR-0007). Per-tenant custom metrics grow with the number of tenants and cost accordingly. |
| Alarms | Twelve, none with an action (ADR-0021). The runbook lists them. |

Alarms and operations: [docs/runbook.md](docs/runbook.md).

## Cost attribution

Cognito token exchange and client-credentials requests are billed to the pool,
not to a tenant. The sample counts exchanges per tenant (the `tenant` field of
every `exchanged` line). The attribution is: a tenant's exchanges, with cache
hits not counted, times the pool's per-request price for your Region and plan
(see the Amazon Cognito pricing page). The remainder that no tenant owns is the
agents' client-credentials requests, which the agent interceptor makes for the
agent and logs per tenant too, and the fixed costs (gateways, secrets, log
retention), which a vendor apportions by its own rule, for example equally. The
sample's own resources carry no `TenantId` tag because none belongs to one
tenant.

## Deploy and destroy times

| Item | Measured |
|---|---|
| Deploy of the integ stacks (demo stack, three test-only gateways and Runtimes) | 713 s |
| Destroy of the same stacks | 1128 s |
| Runtime create | about 3 minutes |
| Runtime gone after its delete starts | about 5 minutes |

Measured on 2026-12-10 in `us-west-2`, in a non-production test account.

## Known gaps in this document

- The control-plane alarm fired on a hand-made `PutResourcePolicy` call without
  a trail. The secret-read alarm did not fire on a read; its rule state and
  pattern were fixed afterwards and the live run of `3609f58` did not test it
  (ADR-0021).
- Client values under `WorkloadAccessToken` and `Baggage`, and a client-sent
  `x-agent-token` at the tool gateway, are not shown to be replaced or dropped
  (threat model T-26, T-12).
- Integration step 20 sends JWT-shaped forged values under the custom token
  headers and the agent logs shapes only, so the step does not show that a
  client value is replaced. One deployed check with non-JWT forged values did
  (threat model T-35).
- The tool gateway role's policy allows the two workload-token actions on every
  workload identity in the account's default directory, and no test shows
  whether the service also checks the credential provider (threat model T-24).
