<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Integration test outline: Agentic Layered Token Exchange

The outline `integration-test.md` (standard §5.3) is written from once the
test exists. Figures marked *estimate* are not measured.

## Shape

One test file, `test/integ.layered.ts`, run by integ-runner (ADR
`drive-the-integration-test-with-integ-runner`), one Region from
`AWS_REGION`, `--force`, snapshot gitignored. The test is the reference for one
composition: the construct on a consumed `tenant-identity` shared pool.

## Reuse of the shared pool

The `tenant-identity` `shared-pool` deployment and its multi-tenant sibling are
a long-lived fixture in the test account. The test:

- checks the fixture's parameters exist before deploying and stops with the
  deploy command if not; it never deploys or destroys the fixture;
- adds only what the construct adds (resource server, three client kinds,
  secrets) and, when the pool has no managed login domain, one domain it records
  and removes;
- creates its own demo tenants `A` and `B` and two users through the
  fixture's `/platform/*` API, with the scope catalogue entries it needs, and
  deletes them at the end;
- leaves vendor scopes it registered in place only when another run could reuse
  them, otherwise removes them.

## Stack the run deploys

One stack of its own: the demo stack (R-7 to R-12 of the specification). It
publishes nothing during the test (ADR `publish-one-json-parameter`); the driver
reads stack outputs.

## Steps

| # | Step | Checks |
|---|---|---|
| 1 | precheck | fixture parameters present; pool on the Essentials or Plus plan; a managed login domain version 2 present or added |
| 2 | deploy | the stack deploys; the interceptor, ingress and tools are reachable |
| 3 | sign in | two users (tenant A and tenant B) get access tokens that hold the tool scopes and one `tenant_id` |
| 4 | happy path | tenant A's user calls `reports_read` through the agent; the tool answers with A's data |
| 5 | token shape at the tool | the tool's logged claims: `aud` `tools`, one scope, `sub` the user, `tenant_id` A, `act.client_id` the agent, `client_id` the tool-ingress client |
| 6 | user token stays out | the agent's received payload holds no token with the user's `jti`; the hop-1 token's `jti` differs from the user's |
| 7 | scope narrowing | an agent declared for `reports.read` only cannot obtain `billing.read`: the hop-1 token holds one scope; a call to `billing_read` is refused with `exchange refused` |
| 8 | audience fixed | a direct exchange of the hop-1 token for another audience fails; the same exchange omitting `Scopes` fails; an exchange to the same audience with fewer scopes works |
| 9 | agent replay | a hop-1 token issued to agent 1 with agent 2's token is refused with `agent mismatch` and no tool call is logged; the same exchange sent straight to Cognito is issued (the control) |
| 10 | missing pieces | no `x-agent-token`: `missing token`; inbound token with no `act`: refused |
| 11 | delegation only | each exchanging client refuses an exchange with no actor token |
| 12 | tenant and scope checks | a request for tenant B's report with tenant A's token is 403 at the tool; a user without a needed scope is 403 at the ingress; an undeclared agent is 403 |
| 13 | header strip | `x-agent-token` is absent at the tool |
| 14 | audit join | the saved query joins tool, tool-ingress and agent-ingress lines by `jti` back to the user's token; every refusal above has a line |
| 15 | cache | 30 calls by one user, agent and scope: one exchange at the tool ingress per environment; an eviction after the entry's cutoff makes a new exchange |
| 16 | throttle | a burst above the pool's rate returns `throttled` for some calls, no 5xx from the ingress, and the next calls succeed |
| 17 | no secret in logs | no log group of the stack holds a token or a client secret |
| 18 | teardown | `cdk destroy`; no stack, resource server, client, secret, log group or parameter with the sample's prefix is left; the shared pool holds only what it held before the run; the demo tenants and users are gone |

## Runtime and cost (estimates)

| Item | Estimate | Basis |
|---|---|---|
| Deploy | 6 to 10 minutes *estimate* | one REST API, one HTTP API, one AgentCore Gateway with targets and an interceptor, five Lambda functions; the gateway's targets deploy one at a time |
| Scenario | 3 minutes *estimate* | steps 3 to 17; step 16 is 30 seconds |
| Destroy | 3 to 6 minutes *estimate* | log group drain for the gateway and the APIs (a late-delivery wait of about 90 seconds) |
| Cost per run | under one US dollar *estimate* | Lambda, API Gateway, gateway requests, Cognito requests in the hundreds, log ingestion |

The first full run records the measured deploy and destroy times here and in
`architecture.md`.

## Quotas the run draws on

| Resource | Limit | Draw | Handling |
|---|---|---|---|
| `GetDerivedToken` and the token endpoint | about 10 to 14 per second, per pool or per account, not published | step 16 deliberately exceeds it; the rest stays under | run no other test against the same pool during step 16; step 16 recovers within the run |
| Parameter Store writes | 3 per second per account | none during the run (stack publishes nothing) | ADR `publish-one-json-parameter` |
| API Gateway control plane | low per-account rate | one REST API, one HTTP API | do not run beside another integration test that deploys API Gateway stacks in the same account and Region |
| AgentCore Gateways | per-account count | one | check the count in the precheck |
| Cognito app clients per pool | 1,000 | 4 to 6 added | none |
| Cognito scopes per resource server | 100 | the declared tools | none |
| Managed login domain | one per pool | zero or one | recorded and removed only when added |

## After an interruption

List and remove, by the sample's prefix: the stack, the resource server and
clients on the consumed pool, the secrets, the log groups; the demo tenants and
users created through `/platform/*`; a managed login domain only if the run
log says it added it. Never touch the shared pool's stacks.

## Test-only shortcuts

The test signs users in through the fixture's test-aid token route
(`IssueToken`), which a deployment would replace with its own sign-in. The test
reads claims out of tokens it holds to assert their shape; the sample's
components never log them.
