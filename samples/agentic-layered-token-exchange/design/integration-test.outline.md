<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Integration test outline: Agentic Layered Token Exchange

The outline becomes `integration-test.md` (standard §5.3) in U-6, once the test
exists. Figures marked *estimate* are not measured.

## Shape

One test file, `test/integ.layered.ts`, run by integ-runner (ADR
[drive-the-integration-test-with-integ-runner](../adr/drive-the-integration-test-with-integ-runner.md))
through the driver wrapper `scripts/integ.sh`, one Region from `AWS_REGION`,
`--force`, snapshot gitignored. The test is the reference for one composition:
the construct on a `tenant-identity` `shared-pool` deployment of its own.

## The identity deployment

The test deploys `tenant-identity` topology `shared-pool` through its documented
deploy path, in the run's Region, and destroys it at the end. It does not reuse
a long-lived fixture and adds nothing to one:

- the precheck stops, naming the Region choice, when the Region already holds a
  `tenant-identity` deployment that the run did not create;
- the demo stack adds the managed login domain version 2 to the pool and
  removes it with the stack; the construct adds the resource servers `tools`
  and `agent`, the four client kinds and the secrets;
- after the domain is created the test polls, with a probe exchange and retry
  (up to 3 minutes), until the token endpoint answers, before step 3;
- the test creates demo tenants `A` and `B` and two users through the
  deployment's `/platform/*` API, registers the tool scopes in its scope
  catalogue and waits for the catalogue cache (60 s) to refresh, and deletes
  the tenants and users at the end.

## Stack the run deploys

The producer deployment and one stack of its own: the demo stack (R-7 to R-13 of
the specification). The test reads the construct's read-only properties
(`agentIngressUrl`, `toolGatewayUrl`, the client ids, `auditLogGroupNames`) from
the integ app, not stack outputs. The stack publishes nothing during the test
(ADR [publish-one-json-parameter](../adr/publish-one-json-parameter.md)).

## Steps

| # | Step | Checks |
|---|---|---|
| 1 | precheck | no foreign identity deployment in the Region; account quotas (§Quotas) fit |
| 2 | deploy | the producer deployment, then the demo stack with the domain; readiness poll passes; the interceptor, ingress and tools are reachable |
| 3 | sign in | two users (tenant A and tenant B) get access tokens that hold the tool scopes and one `tenant_id` |
| 4 | happy path | tenant A's user calls `reports_read` through the agent; the tool answers with A's data |
| 5 | token shape at the tool | the tool's logged claims: `aud` `tools`, one scope, `sub` the user, `tenant_id` A, `act.client_id` the agent, `client_id` the tool-ingress client |
| 6 | user token stays out | the agent's received payload holds no token with the user's `jti`; the hop-1 token's `jti` differs from the user's; the agent client holds no tool scope |
| 7 | scope narrowing | an agent declared for `reports.read` only cannot obtain `billing.read`: the hop-1 token holds one scope; a call to `billing_read` is refused with `exchange refused` |
| 8 | audience fixed | a direct exchange of the hop-1 token for the audience `other` fails, where `other` is a throwaway resource server the test registers on its pool with one scope the user holds; the same exchange to `tools` omitting `Scopes` with `Audiences` set fails; an exchange to the same audience with fewer scopes works |
| 9 | agent replay and forgery | a hop-1 token issued to agent 1 with agent 2's token is refused with `agent mismatch` and no tool call is logged; the same exchange sent straight to Cognito is issued (the control); a forged unsigned agent token with agent 1's `client_id` is refused with `invalid agent token` after the legitimate call has warmed the cache for that user, agent and scope |
| 10 | missing pieces | no `x-agent-token`: `missing token`; inbound token with no `act`: refused |
| 11 | delegation only | each exchanging client refuses an exchange with no actor token |
| 12 | tenant and scope checks | a request for tenant B's report with tenant A's token is 403 at the tool; a user without a needed scope is 403 at the ingress; an undeclared agent is 403 |
| 13 | header strip | `x-agent-token` is absent at the tool |
| 14 | audit join | the saved query joins tool, tool-ingress and agent-ingress lines by `jti` back to the user's token; every refusal above has a line |
| 15 | cache | with reserved concurrency 1 on the interceptor, 30 calls by one user, agent and scope make one exchange at the tool ingress; with `tokenCacheCutoffSeconds` set to 4 minutes 30 seconds, an entry is evicted after 30 seconds and the next call makes a new exchange; across two invocations the agent ingress requests the agent's token once |
| 16 | token kinds | a hop-1 token and a hop-2 token presented at the agent ingress are refused (403), including one naming another declared agent in the path; a token from a client outside `signInClientIds` is refused; a hop-1 token presented straight to a tool's HTTP API is 403 and the tool writes no output; the target fallback client's token at a tool is 403 |
| 17 | interceptor failure | the interceptor forced to throw, and then forced past its timeout: each ends with an error and no tool output; `tools/list` and `initialize` work and reach no tool |
| 18 | no secret in logs | no log group of the stack, no gateway request log and no trace holds a token, a client secret or the `x-agent-token` header |
| 19 | throttle | a burst above the stage throttle returns 429 at the ingress, no 5xx, and the next calls succeed; a second burst direct to the token endpoint above the pool's rate returns `throttled` and recovers. Runs last before teardown |
| 20 | teardown | the wrapper runs `cdk destroy` of the demo stack and the producer deployment, then the leftover check: no stack, resource server, client, secret, log group, domain or parameter with the sample's prefix is left; the demo tenants and users are gone |

## Driver wrapper

integ-runner runs assertions in `postDeploy` and destroys afterwards, so a check
that runs after the destroy cannot sit inside it. `scripts/integ.sh` runs
integ-runner, then the leftover check of step 20, and removes the demo tenants
and users from an exit trap, so a failed run leaves nothing behind that the
sample created (ADR
[drive-the-integration-test-with-integ-runner](../adr/drive-the-integration-test-with-integ-runner.md)).

## Runtime and cost (estimates)

| Item | Estimate | Basis |
|---|---|---|
| Deploy | 8 to 15 minutes *estimate* | the producer deployment, then one REST API with an authorizer, one HTTP API, one AgentCore Gateway with targets and an interceptor, seven Lambda functions, the domain and its readiness poll; measured gateway readiness of 21 to 23 s is a lower bound; the U-2 and U-3 smoke deploys replace this estimate |
| Scenario | 8 minutes *estimate* | steps 3 to 19; step 15 adds the 30 s eviction wait and the 60 s catalogue wait is in step 2; step 19 is 1 minute |
| Destroy | 5 to 10 minutes *estimate* | the demo stack, the producer deployment, and the log group drain for the gateway and the APIs (a late-delivery wait of about 90 seconds); measured gateway teardown of 14 to 15 s is a lower bound |
| Cost per run | under one US dollar *estimate* | Lambda, API Gateway, gateway requests, Cognito requests in the hundreds, log ingestion |

The first full run records the measured deploy and destroy times here and in
`architecture.md`; so do the U-2 and U-3 smoke deploys.

## Quotas the run draws on

| Resource | Limit | Draw | Handling |
|---|---|---|---|
| Token endpoint and `GetDerivedToken` | about 10 to 14 per second, per pool or per account, not published; measured for the token endpoint in checkpoint S-4 | step 19 deliberately exceeds it; the rest stays under | the limit stays exhausted for a while after a burst, so step 19 runs last before teardown, in an account window with no other Cognito exchange traffic from other runs or scripts |
| Parameter Store writes | 3 per second per account | none during the run (stack publishes nothing) | ADR [publish-one-json-parameter](../adr/publish-one-json-parameter.md) |
| API Gateway control plane | low per-account rate | one REST API, one HTTP API | do not run beside another integration test that deploys API Gateway stacks in the same account and Region |
| AgentCore Gateways | per-account count | one | check the count in the precheck |
| Cognito app clients per pool | 1,000 | 5 to 7 added | none |
| Cognito scopes per resource server | 100 | the declared tools | none |
| Managed login domain | one per pool | one, created and removed with the demo stack | none |

## After an interruption

Run `scripts/integ.sh cleanup`. It lists and removes, by the sample's prefix:
the demo stack, the producer deployment the run created, the resource servers
and clients, the secrets, the log groups and the managed login domain; and the
demo tenants and users created through `/platform/*`. It never touches a
`tenant-identity` deployment it did not create.

## Test-only shortcuts

The test signs users in through the producer's test-aid token route
(`IssueToken`), which a deployment would replace with its own sign-in. The test
reads claims out of tokens it holds to assert their shape; the sample's
components never log them.
