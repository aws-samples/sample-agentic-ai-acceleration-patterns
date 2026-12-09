<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Integration test outline: Agentic Layered Token Exchange

The outline becomes `integration-test.md` (standard §5.3) in U-6, once the test
exists. Figures marked *estimate* are not measured. Figures from the agent
gateway spikes (S-5, S-6) were measured with the AWS SDK, not with CDK.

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

The producer deployment and the demo stack (R-2 to R-16 of the specification):
two gateways, two interceptor Lambdas, one Runtime per agent with its resource
policy and the gateway role, the tools and their HTTP API, the secrets and the
log groups. The integ app also deploys two test-only Runtimes (steps 22 and
6), each with IAM inbound auth and a resource policy that allows the test role:
one with the demo image (step 22) and one with an echo build of it (step 6).
Only the integ app deploys them; the construct, the demo stack and the
sample's own interceptor, Runtimes and resource policies are unchanged for the
test. The test reads the construct's read-only properties (`agentGatewayUrl`,
`toolGatewayUrl`, the client ids, `auditLogGroupNames`) from the integ app, not stack outputs. The
stack publishes nothing during the test (ADR
[publish-one-json-parameter](../adr/publish-one-json-parameter.md)).

## Steps

| # | Step | Checks |
|---|---|---|
| 1 | precheck | no untagged identity deployment in the Region; the Region is on the supported list; account quotas (§Quotas) fit; the build host can produce the arm64 image |
| 2 | deploy | the producer deployment, then the demo stack with the domain; readiness poll passes; both interceptors, the Runtimes and the tools are reachable; each Runtime reports platform version V2 and its image is linux/arm64; the agent gateway was created with no protocol type |
| 3 | sign in | two users per tenant (tenant A and tenant B) get access tokens that hold the tool scopes and one `tenant_id` |
| 4 | happy path | tenant A's user calls `POST <agent gateway url>/<agent>/invocations` with a `reports_read` call; the tool answers with A's data; the interceptors' logs show the `http` event shape at the agent gateway and the `mcp` shape at the tool gateway |
| 5 | token shape at the tool | the tool's logged claims: `aud` `tools`, one scope, `sub` the user, `tenant_id` A, `act.client_id` the agent, `client_id` the tool-ingress client |
| 6 | user token stays out | the agent decodes every header value shaped like a JWT: only the hop-1 token and the agent token, none with the user's `jti` or the sign-in client's id; no `Authorization` header reaches the agent; the hop-1 token's `jti` differs from the user's; the agent client holds no tool scope; the agent role holds no Secrets Manager or Cognito permission; the agent's response holds no JWT-shaped value (control: a test build of the agent that echoes its headers does return them, so the scan of the response can fail) |
| 7 | scope narrowing | an agent declared for `reports.read` only cannot obtain `billing.read`: the hop-1 token holds one scope (control: `reports_read` works); a call to `billing_read` is refused with `exchange refused` |
| 8 | audience fixed | control: an exchange to the same audience with fewer scopes works. A direct exchange of the hop-1 token for the audience `other` fails, where `other` is a throwaway resource server the test registers on its pool with one scope the user holds; the same exchange with `Scopes` omitted and `Audiences` `other` fails, because the copied scopes belong to `tools` (the behaviour of specification §6.3, asserted as stated there) |
| 9 | agent replay and forgery | control: a hop-1 token with its own agent's token works. A hop-1 token issued to agent 1 with agent 2's token is refused with `agent mismatch` and no tool call is logged; the same exchange sent straight to Cognito is issued (the control that shows the interceptor is the barrier); a forged unsigned agent token with agent 1's `client_id` is refused with `invalid agent token` after the legitimate call has warmed the cache for that user, agent and scope; an expired agent token is refused with a warm cache; a valid token from a client that is not a declared agent (the target fallback client, a sign-in client) in `x-agent-token` is refused with `invalid agent token` |
| 10 | missing pieces | control: a call with both tokens works (step 4). No `x-agent-token`: `missing token`; inbound token with no `act`: refused |
| 11 | delegation only | control: an exchange with an actor token works. Each exchanging client refuses an exchange with no actor token |
| 12 | tenant and scope checks | a request for tenant B's report with tenant A's token is 403 at the tool (control: A's own report works); a user without a needed scope is refused at the agent gateway (`exchange refused`); an undeclared agent in the path is refused |
| 13 | header strip | control: the demo agent reports the headers it sends, and `x-agent-token` is among them. `x-agent-token` is absent at the tool |
| 14 | audit join | the saved query joins tool, tool-interceptor and agent-interceptor lines by `jti` back to the user's token; every refusal above has a line; the `agent-ingress` line carries `session` (the hash) and never the conversation id |
| 15 | cache | with reserved concurrency 1 on the tool interceptor, three agent invocations, each making 10 calls to one tool (30 tool calls, one user, agent and scope), make one exchange at the tool interceptor per invocation, because each invocation has its own hop-1 token, so three in all (30 single-call invocations would make 30); with `tokenCacheCutoffSeconds` set to 4 minutes 30 seconds, an entry is evicted after 30 seconds and the next call makes a new exchange; with reserved concurrency 1 on the agent interceptor too, the agent's token is requested once across two calls |
| 16 | token kinds | control: an honest user token at the agent gateway, and an honest hop-1 token at the tool gateway, work. At the agent gateway, a hop-1 token and a hop-2 token are refused (`already exchanged`, or 403 from the gateway authorizer), including one naming another declared agent in the path; a token from a client outside `signInClientIds` is refused; the agent token and the target fallback client's token are refused. At the tool gateway, a hop-2 token, a sign-in token and an agent token are refused at its authorizer; a hop-1 token presented straight to a tool's HTTP API is 403 and the tool writes no output; the target fallback client's token at a tool is 403; the agent token alone, presented straight to a tool, is 403 |
| 17 | interceptor failure | control: an honest call works first. Each interceptor forced to throw, and then forced past its timeout: each ends with an error and no tool output; at the agent gateway the test also sends forged token, session id and user id headers (the four AgentCore names) while the interceptor is forced to fail, and asserts the Runtime is not invoked (the Runtime's invocation log and the demo agent's log show no call carrying the forged session id); what status the gateway returns is recorded. `tools/list` and `initialize` work and reach no tool |
| 18 | no secret in logs | control: the scan first runs on a scratch log group that holds a planted canary token and a canary secret and must find both. It then runs on every log group of the stack, both gateways' request logs, the traces and the Runtime logs and must find no token, no client secret, no `x-agent-token` and no custom token header; one request also carries the canary as a client header value and in the body, and the scan must find it nowhere |
| 19 | direct-call denial | control: a call through the gateway returns 200. Then, against the Runtime: `InvokeAgentRuntime` with the test role, with and without a user id, is `AccessDeniedException`; the same with an IAM role that is not the gateway role and is not Admin (a second throwaway role); the same against the Runtime's endpoint ARN; a direct HTTPS call with the hop-1 token as bearer and with the user token as bearer is 403 `Authorization method mismatch`. `StopRuntimeSession` and `GetAgentCard` are called with the test role and with the throwaway role: each must be refused, and the result is recorded (all-actions deny of R-15). The step also records that CloudFormation and the platform still work after the deny (the deploy and the teardown of this run) |
| 20 | spoofed headers | control: an honest call shows the agent the interceptor's two tokens and a session id of 64 characters equal to the hash the test computes, and the visible header names match the list in §6.3. Then a call that sends its own values under all four AgentCore header names (and a lower-case copy of two, with JWT-shaped garbage as token): the agent sees the interceptor's tokens and session id, and lands in the same microVM as the honest call. Further cases, each asserted absent or replaced at the agent: client `WorkloadAccessToken`, `Baggage`, `X-Amz-*` names, the unprefixed token header names, an allowed name under two keys that differ only in case, and `X-Conversation-Id` (consumed, never forwarded) |
| 21 | same-session counter | one user, one conversation id: the agent's per-session id is the same and the call counter is 1, 2, 3; a second user of the same tenant with the same conversation id, a user of tenant B, and the same user with another conversation id each get a new per-session id and counter 1 |
| 22 | cross-user session reuse refused | on a test-only Runtime (the demo image, IAM inbound, resource policy that allows the test role), called directly by the test role with two user id values. Control: the first user id creates the session and calls it again, 200, counter 1 and 2. Then the same session with the second user id, and with no user id, is `AccessDeniedException`. The sample's own interceptor, Runtimes and resource policy are not changed for this step. Through the real chain the user id header is not visible at the agent, so the interceptor's "always sets a user id" has its evidence in the U-2 unit test, not here |
| 23 | 150 s stream | control: a short call through the same path works. Then the demo agent streams one event every 5 seconds for 150 seconds through the agent gateway with the request interceptor and IAM outbound auth: 200, first byte within a few seconds, 30 events on schedule, clean end near 147 s |
| 24 | throttle | control: calls below the rate succeed. A burst through the agent gateway above the exchange rate ends with `throttled` or successes and no 5xx other than the documented 502, and the next calls succeed; a second burst direct to the token endpoint above the pool's rate returns `throttled` and recovers. The mapping of a throttled exchange to a 429 through the gateway is *untested* until this step runs. Runs last before teardown |
| 25 | teardown | the wrapper destroys the demo stack, the test-only Runtimes and the producer deployment, then the leftover check: no stack, resource server, client, secret, log group, domain, parameter, Runtime, gateway or role with the sample's prefix or identifiers is left; a Runtime in the deleting state is polled for up to 10 minutes before it counts as left; the demo tenants and users are gone |
| 26 | path variants | control: the clean path `/<agent>/invocations` returns 200 and the agent reports its own name. Then, each sent by a user who may call agent A, with a path that names agent A in another form: another case (`/Analyst/invocations`), a trailing slash, a `..` segment toward another agent, a percent-encoded dot or slash, a double slash, an extra segment, a query string (`?qualifier=x`), and an undeclared name. Each is refused (`agent not declared`, or a gateway 4xx before the interceptor) with no Runtime invocation, or is delivered to the matching agent only; no variant reaches another agent's Runtime. The step records whether a query string or a qualifier reaches the Runtime when it is left in, and whether the interceptor's output can set the path |
| 27 | conversation id and session burst | control: `X-Conversation-Id` of 64 valid characters works and the header absent means `default`. Refused with `invalid conversation id`: 65 characters, a space, a `/`, an empty value and a repeated header. Then one user opens 20 unique conversation ids in sequence and the step records the result (status, latency of new sessions, any throttle, the Runtime's session metric); it does not try to reach the account-level limits, which are shared |

Step numbers are stable: new steps are appended, and the specification, plan,
threat model and open questions cite them.

## Driver wrapper

integ-runner runs assertions in `postDeploy` and destroys afterwards, so a check
that runs after the destroy cannot sit inside it, and the producer has to exist
before integ-runner starts, because the integ app reads the pool at synth.
`scripts/integ.sh` runs in phases: (1) precheck (step 1); (2) deploy the
tagged producer and wait until it is ready; (3) integ-runner (deploy the demo
stack and the test-only Runtimes, steps 3 to 24, 26 and 27 in `postDeploy`,
destroy both); (4) destroy the producer, after the demo stack, because the
domain, resource servers and clients sit on its pool; (5) the leftover check of
step 25 and the removal of the demo tenants and users, in an exit trap that runs
when an earlier phase fails, so a failed run leaves nothing behind that the
sample created (ADR
[drive-the-integration-test-with-integ-runner](../adr/drive-the-integration-test-with-integ-runner.md)).

## Runtime and cost (estimates)

| Item | Estimate | Basis |
|---|---|---|
| Deploy | 10 to 20 minutes *estimate* | the producer deployment, then two gateways, one Runtime per agent plus the two test-only Runtimes (about 185 s each to ready in S-6, possibly in parallel), two interceptors, the HTTP API, the tools, the domain and its readiness poll; the measured SDK deploy of the agent gateway alone was about 235 s (S-5, S-6, 2026-12-08 and 2026-12-09); the U-2 and U-3 smoke deploys replace this estimate |
| Scenario | 10 minutes *estimate* | steps 3 to 24, 26 and 27; step 15 adds the 30 s eviction wait, step 23 adds 150 s, the 60 s catalogue wait is in step 2; step 24 is 1 minute |
| Destroy | 10 to 15 minutes *estimate* | the demo stack, the test-only Runtimes, the producer deployment, the log group drain for the gateways and the API (a late-delivery wait of about 90 seconds), and about 5 minutes until a Runtime has left the deleting state (S-5, S-6) |
| Cost per run | under one US dollar *estimate* | Lambda, API Gateway, gateway requests, Runtime sessions, Cognito requests in the hundreds, log ingestion |

The first full run records the measured deploy and destroy times here and in
`architecture.md`; so do the U-2 and U-3 smoke deploys. A Runtime image update
takes about 185 s, and a running session keeps the old container, so a rerun
against a changed image uses new conversation ids.

## Quotas the run draws on

| Resource | Limit | Draw | Handling |
|---|---|---|---|
| Token endpoint and `GetDerivedToken` | about 10 to 14 per second, per pool or per account, not published; observed in an earlier spike run of this sample (date not recorded); the token endpoint's rate is measured in checkpoint S-4 | step 24 deliberately exceeds it; the rest stays under | the limit stays exhausted for a while after a burst, so step 24 runs last before teardown, in an account window with no other Cognito exchange traffic from other runs or scripts |
| Parameter Store writes | 3 per second per account (documented limit, not re-read for this change) | none during the run (stack publishes nothing) | ADR [publish-one-json-parameter](../adr/publish-one-json-parameter.md) |
| API Gateway control plane | low per-account rate | one HTTP API | do not run beside another integration test that deploys API Gateway stacks in the same account and Region |
| AgentCore Gateways | per-account count | two | check the count in the precheck |
| AgentCore Runtimes | 1,000 agents per account, 50 control plane mutations per second per account (documented, AgentCore quotas page, read 2026-12-09); create time not measured beyond S-6 | one per declared agent plus the two test-only Runtimes | check the count in the precheck; the Runtime creates are slow (about 185 s), so deploy them in parallel only after the U-2 smoke shows the account allows it |
| AgentCore Runtime sessions | 5,000 active session workloads in US East (N. Virginia) and US West (Oregon), 2,500 in other Regions; 25 new sessions per second; 1,000 data plane requests per second (all per account, adjustable; documented, AgentCore quotas page, read 2026-12-09) | a few dozen sessions; step 27 opens 20 | the run stays far below; the precheck reads the account's current values |
| ECR repositories and images | per-account | one repository, one image per agent | removed by the leftover check |
| Cognito app clients per pool | 1,000 (documented Cognito limit, not re-read for this change) | 5 to 7 added | none |
| Cognito scopes per resource server | 100 (same) | the declared tools | none |
| Managed login domain | one per pool | one, created and removed with the demo stack | none |

## After an interruption

Run `scripts/integ.sh cleanup`. It lists and removes, by the sample's prefix
and identifiers: the demo stack, the test-only Runtimes, the tagged producer
deployment, the resource servers and clients, the secrets, the log groups, the
Runtimes, the gateways and the managed login domain; and the demo tenants and
users created through `/platform/*`. It never touches a `tenant-identity`
deployment that carries no tag of this sample.

## Test-only shortcuts

The test signs users in through the producer's test-aid token route
(`IssueToken`), which a deployment would replace with its own sign-in; that the
route exists on a default deploy of the producer is not checked yet. The test
reads claims out of tokens it holds to assert their shape; the sample's
components never log them. The demo agent has a streaming call, a per-session
counter and a header report that exist for the tests (steps 13, 21 and 23); the
echo build of step 6 runs only on a test-only Runtime, never on the sample's
own Runtimes.
