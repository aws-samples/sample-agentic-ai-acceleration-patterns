<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Integration test outline: Agentic Layered Token Exchange

The outline becomes `integration-test.md` (standard §5.3) in U-6, once the test
exists. Figures marked *estimate* are not measured. Figures from the agent-door
spikes (S-5, S-6) were measured with the AWS SDK, not with CDK.

## Shape

One test file, `test/integ.layered.ts`, run by integ-runner (ADR
[drive-the-integration-test-with-integ-runner](../adr/drive-the-integration-test-with-integ-runner.md))
through the driver wrapper `scripts/integ.sh`, one Region from `AWS_REGION`,
`--force`, snapshot gitignored. The test is the reference for one composition:
the construct on a `tenant-identity` `shared-pool` deployment of its own.

Every deny case runs its positive control first: the same call, made honestly,
succeeds, so a refusal is the check and not a broken set-up. A deny step that
has no passing control in the same run is a failed step.

## The identity deployment

The test deploys `tenant-identity` topology `shared-pool` through its documented
deploy path, in the run's Region, and destroys it at the end. It does not reuse
a long-lived fixture and adds nothing to one:

- the run's deployment carries a CloudFormation stack tag (the run id and
  `owner=layered-token-exchange`); the precheck and `cleanup` treat only tagged
  stacks as owned. The precheck stops, naming the Region choice, when the Region
  holds an untagged `tenant-identity` deployment, and `cleanup` removes a tagged
  leftover;
- the Region is reserved for this sample's own pool in the test account, so no
  other sample's integration run starts there (a run of another sample adopts a
  pool whose parameters exist, and its teardown would delete this one); the
  precheck also compares the Region with a short list of Regions known to
  support AgentCore Gateway with interceptors, AgentCore Runtime and Cognito
  token exchange, and stops with that list otherwise (open-questions Q-1);
- the demo stack adds the managed login domain version 2 to the pool and
  removes it with the stack; the construct adds the resource servers `tools`
  and `agent`, the four client kinds and the secrets;
- after the domain is created the test polls, with a probe exchange and retry
  (up to 3 minutes), until the token endpoint answers, before step 3;
- the test creates demo tenants `A` and `B` and two users per tenant through the
  deployment's `/platform/*` API, registers the tool scopes in its scope
  catalogue and waits for the catalogue cache (60 s) to refresh, and deletes
  the tenants and users at the end.

## Stack the run deploys

The producer deployment and one stack of its own: the demo stack (R-2 to R-16
of the specification): two gateways, two interceptor Lambdas, one Runtime per
agent with its resource policy and the gateway role, the tools and their HTTP
API, the secrets and the log groups. The test reads the construct's read-only
properties (`agentGatewayUrl`, `toolGatewayUrl`, the client ids,
`auditLogGroupNames`) from the integ app, not stack outputs. The stack publishes
nothing during the test (ADR [publish-one-json-parameter](../adr/publish-one-json-parameter.md)).

## Steps

| # | Step | Checks |
|---|---|---|
| 1 | precheck | no untagged identity deployment in the Region; the Region is on the supported list; account quotas (§Quotas) fit; the build host can produce the arm64 image |
| 2 | deploy | the producer deployment, then the demo stack with the domain; readiness poll passes; both interceptors, the Runtimes and the tools are reachable; each Runtime reports platform version V2 and its image is linux/arm64 |
| 3 | sign in | two users per tenant (tenant A and tenant B) get access tokens that hold the tool scopes and one `tenant_id` |
| 4 | happy path | tenant A's user calls `POST <agent gateway url>/<agent>/invocations` with a `reports_read` call; the tool answers with A's data |
| 5 | token shape at the tool | the tool's logged claims: `aud` `tools`, one scope, `sub` the user, `tenant_id` A, `act.client_id` the agent, `client_id` the tool-ingress client |
| 6 | user token stays out | the agent decodes every header value shaped like a JWT: only the hop-1 token and the agent token, none with the user's `jti` or the sign-in client's id; no `Authorization` header reaches the agent; the hop-1 token's `jti` differs from the user's; the agent client holds no tool scope; the agent role holds no Secrets Manager permission |
| 7 | scope narrowing | an agent declared for `reports.read` only cannot obtain `billing.read`: the hop-1 token holds one scope; a call to `billing_read` is refused with `exchange refused` |
| 8 | audience fixed | a direct exchange of the hop-1 token for the audience `other` fails, where `other` is a throwaway resource server the test registers on its pool with one scope the user holds; the same exchange with `Scopes` omitted and `Audiences` `other` fails, because the copied scopes belong to `tools` (the behaviour of specification §6.3, asserted as stated there); an exchange to the same audience with fewer scopes works |
| 9 | agent replay and forgery | a hop-1 token issued to agent 1 with agent 2's token is refused with `agent mismatch` and no tool call is logged; the same exchange sent straight to Cognito is issued (the control); a forged unsigned agent token with agent 1's `client_id` is refused with `invalid agent token` after the legitimate call has warmed the cache for that user, agent and scope; an expired agent token is refused with a warm cache; a valid token from a client that is not a declared agent (the target fallback client, a sign-in client) in `x-agent-token` is refused with `invalid agent token` |
| 10 | missing pieces | no `x-agent-token`: `missing token`; inbound token with no `act`: refused |
| 11 | delegation only | each exchanging client refuses an exchange with no actor token |
| 12 | tenant and scope checks | a request for tenant B's report with tenant A's token is 403 at the tool; a user without a needed scope is refused at the agent door (`exchange refused`); an undeclared agent in the path is refused |
| 13 | header strip | `x-agent-token` is absent at the tool |
| 14 | audit join | the saved query joins tool, tool-ingress and agent-ingress lines by `jti` back to the user's token; every refusal above has a line |
| 15 | cache | with reserved concurrency 1 on the tool-ingress interceptor, 30 calls by one user, agent and scope make one exchange at the tool ingress; with `tokenCacheCutoffSeconds` set to 4 minutes 30 seconds, an entry is evicted after 30 seconds and the next call makes a new exchange; with reserved concurrency 1 on the agent-ingress interceptor too, the agent's token is requested once across two calls |
| 16 | token kinds | at the agent door, a hop-1 token and a hop-2 token are refused (`already exchanged`, or 403 from the gateway authorizer), including one naming another declared agent in the path; a token from a client outside `signInClientIds` is refused; at the tool gateway, a hop-2 token, a sign-in token and an agent token are refused at its authorizer; a hop-1 token presented straight to a tool's HTTP API is 403 and the tool writes no output; the target fallback client's token at a tool is 403; the agent token alone, presented straight to a tool, is 403 |
| 17 | interceptor failure | each interceptor forced to throw, and then forced past its timeout: each ends with an error and no tool output (at the agent gateway no Runtime call); `tools/list` and `initialize` work and reach no tool |
| 18 | no secret in logs | no log group of the stack, no request log of either gateway, no trace and no Runtime log holds a token, a client secret, the `x-agent-token` header or the two custom token headers |
| 19 | direct-call denial | positive control: a call through the gateway returns 200. Then, against the Runtime: `InvokeAgentRuntime` with the test role, with and without a user id, is `AccessDeniedException`; the same with an IAM role that is not the gateway role (a second throwaway role); a direct HTTPS call with the hop-1 token as bearer and with the user token as bearer is 403 `Authorization method mismatch`. `StopRuntimeSession` and `GetAgentCard` are called with the test role and the result is recorded: the decision on T-27 follows from it (open-questions Q-12) |
| 20 | spoofed headers | positive control: an honest call shows the agent the interceptor's two tokens and a session id of 64 characters equal to the hash the test computes. Then a call that sends its own values under all four AgentCore header names (and a lower-case copy of two, with JWT-shaped garbage as token): the agent sees the interceptor's tokens and session id, and lands in the same microVM as the honest call |
| 21 | same-session counter | one user, one conversation id: the agent's per-session id is the same and the call counter is 1, 2, 3; a second user of the same tenant with the same conversation id, a user of tenant B, and the same user with another conversation id each get a new per-session id and counter 1 |
| 22 | cross-user session reuse refused | positive control: the same user reuses its session id and gets 200. Then the call is made with the same session id and another user id (through a test-only switch in the interceptor, set by the integ app only, never by the construct's defaults) and is refused with 403 `Access denied.`; reverting the switch returns 200 |
| 23 | 150 s stream | positive control: a short call through the same path works. Then the demo agent streams one event every 5 seconds for 150 seconds through the agent gateway with the request interceptor and IAM outbound auth: 200, first byte within a few seconds, 30 events on schedule, clean end near 147 s |
| 24 | throttle | a burst through the agent door above the exchange rate ends with `throttled` or successes and no 5xx other than the documented 502, and the next calls succeed; a second burst direct to the token endpoint above the pool's rate returns `throttled` and recovers. The mapping of a throttled exchange to a 429 through the gateway is *untested* until this step runs. Runs last before teardown |
| 25 | teardown | the wrapper destroys the demo stack and the producer deployment, then the leftover check: no stack, resource server, client, secret, log group, domain, parameter, Runtime, gateway or role with the sample's prefix or identifiers is left; a Runtime in the deleting state is polled for up to 10 minutes before it counts as left; the demo tenants and users are gone |

## Driver wrapper

integ-runner runs assertions in `postDeploy` and destroys afterwards, so a check
that runs after the destroy cannot sit inside it, and the producer has to exist
before integ-runner starts, because the integ app reads the pool at synth.
`scripts/integ.sh` runs in phases: (1) precheck (step 1); (2) deploy the
tagged producer and wait until it is ready; (3) integ-runner (deploy the demo
stack, steps 3 to 24 in `postDeploy`, destroy the demo stack); (4) destroy the
producer, after the demo stack, because the domain, resource servers and
clients sit on its pool; (5) the leftover check of step 25 and the removal of
the demo tenants and users, in an exit trap that runs when an earlier phase
fails, so a failed run leaves nothing behind that the sample created (ADR
[drive-the-integration-test-with-integ-runner](../adr/drive-the-integration-test-with-integ-runner.md)).

## Runtime and cost (estimates)

| Item | Estimate | Basis |
|---|---|---|
| Deploy | 10 to 20 minutes *estimate* | the producer deployment, then two gateways, one Runtime per agent (about 185 s each to ready in S-6, possibly in parallel), two interceptors, the HTTP API, the tools, the domain and its readiness poll; measured SDK deploy of the agent door alone was about 235 s; the U-2 and U-3 smoke deploys replace this estimate |
| Scenario | 10 minutes *estimate* | steps 3 to 24; step 15 adds the 30 s eviction wait, step 23 adds 150 s, the 60 s catalogue wait is in step 2; step 24 is 1 minute |
| Destroy | 10 to 15 minutes *estimate* | the demo stack, the producer deployment, the log group drain for the gateways and the API (a late-delivery wait of about 90 seconds), and about 5 minutes until a Runtime has left the deleting state (S-5, S-6) |
| Cost per run | under one US dollar *estimate* | Lambda, API Gateway, gateway requests, Runtime sessions, Cognito requests in the hundreds, log ingestion |

The first full run records the measured deploy and destroy times here and in
`architecture.md`; so do the U-2 and U-3 smoke deploys. A Runtime image update
takes about 185 s, and a running session keeps the old container, so a rerun
against a changed image uses new conversation ids.

## Quotas the run draws on

| Resource | Limit | Draw | Handling |
|---|---|---|---|
| Token endpoint and `GetDerivedToken` | about 10 to 14 per second, per pool or per account, not published; the token endpoint's rate is measured in checkpoint S-4 | step 24 deliberately exceeds it; the rest stays under | the limit stays exhausted for a while after a burst, so step 24 runs last before teardown, in an account window with no other Cognito exchange traffic from other runs or scripts |
| Parameter Store writes | 3 per second per account | none during the run (stack publishes nothing) | ADR [publish-one-json-parameter](../adr/publish-one-json-parameter.md) |
| API Gateway control plane | low per-account rate | one HTTP API | do not run beside another integration test that deploys API Gateway stacks in the same account and Region |
| AgentCore Gateways | per-account count | two | check the count in the precheck |
| AgentCore Runtimes | per-account count, create rate not measured | one per declared agent | check the count in the precheck; the Runtime creates are slow (about 185 s), so deploy them in parallel only after the U-2 smoke shows the account allows it |
| ECR repositories and images | per-account | one repository, one image per agent | removed by the leftover check |
| Cognito app clients per pool | 1,000 | 5 to 7 added | none |
| Cognito scopes per resource server | 100 | the declared tools | none |
| Managed login domain | one per pool | one, created and removed with the demo stack | none |

## After an interruption

Run `scripts/integ.sh cleanup`. It lists and removes, by the sample's prefix
and identifiers: the demo stack, the tagged producer deployment, the resource
servers and clients, the secrets, the log groups, the Runtimes, the gateways and
the managed login domain; and the demo tenants and users created through
`/platform/*`. It never touches a `tenant-identity` deployment that carries no
tag of this sample.

## Test-only shortcuts

The test signs users in through the producer's test-aid token route
(`IssueToken`), which a deployment would replace with its own sign-in; that the
route exists on a default deploy of the producer is not checked yet. The test
reads claims out of tokens it holds to assert their shape; the sample's
components never log them. The session-pinning switch of step 22 is an
environment value that the integ app sets on the agent-ingress interceptor; the
demo stack and the construct's defaults never set it, and how the integ app
reaches the function is decided in U-5. The demo agent has a streaming call and
a per-session counter that exist for the tests (steps 21 and 23).
