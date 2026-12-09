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
log groups. The integ app also deploys test-only resources, none of them in the
construct and none in the `agents` list: two test-only Runtimes (steps 22 and
6), one with the demo image and one with an echo build of it, and, for the failure variants of step 17, one
test-only agent gateway (its interceptor is a test-only function that throws or
sleeps past its timeout, and its target is a third test-only Runtime) and one
test-only tool gateway with a test-only copy of the tool interceptor. Each test-only gateway is created by the same sub-construct code as the sample's
own, with the interceptor as the only input that differs (step 17 compares the
configurations). Every test-only Runtime is built by the same Runtime
props helper as the sample's own (platform version V2, the same request header
allowlist), with IAM inbound auth and a resource policy written in the integ app
that allows the test role; none is a target of the sample's own agent gateway.
Only the integ app creates them, with one exception: the U-2 sub-step 2 smoke
deploy also creates a test-only agent gateway of the same kind, built on the
sub-construct of U-2 sub-step 1, so that the failure variants run before U-2
builds on the gateway (plan U-2). No smoke creates the test-only tool gateway:
only this integ app does, for step 17, and its failure case is the harmless one
(R-13). The construct, the demo stack and the sample's own interceptor, Runtimes
and resource policies are unchanged for the test. The test reads the construct's read-only properties (`agentGatewayUrl`,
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
| 10 | missing pieces | control: a call with both tokens works (step 4). No `x-agent-token`: `missing token`; inbound token with no `act`: refused. A hop-1 token that fails the tool interceptor's own verification (signature, `client_id`, `aud`, `act`) is refused with `invalid token`; in a run the gateway authorizer refuses most of these first, so the evidence for that reason is the U-3 unit tests, and this step records which refusal the gateway gives |
| 11 | delegation only | control: an exchange with an actor token works. Each exchanging client refuses an exchange with no actor token |
| 12 | tenant and scope checks | a request for tenant B's report with tenant A's token is 403 at the tool (control: A's own report works); a user without a needed scope is refused at the agent gateway (`exchange refused`); an undeclared agent in the path is refused |
| 13 | header strip | control: the demo agent reports the headers it sends, and `x-agent-token` is among them. `x-agent-token` is absent at the tool |
| 14 | audit join | the saved query joins tool, tool-interceptor and agent-interceptor lines by `jti` back to the user's token; every refusal above has a line; the `agent-ingress` line carries `session` (the hash) and never the conversation id |
| 15 | cache | with reserved concurrency 1 on the tool interceptor, three agent invocations, each making 10 calls to one tool (30 tool calls, one user, agent and scope), make one exchange at the tool interceptor per invocation, because each invocation has its own hop-1 token, so three in all (30 single-call invocations would make 30); with `tokenCacheCutoffSeconds` set to 4 minutes 30 seconds, an entry is evicted after 30 seconds and the next call makes a new exchange; with reserved concurrency 1 on the agent interceptor too, the agent's token is requested once across two calls |
| 16 | token kinds | control: an honest user token at the agent gateway, and an honest hop-1 token at the tool gateway, work. At the agent gateway, a hop-1 token and a hop-2 token are refused (`already exchanged`, or 403 from the gateway authorizer), including one naming another declared agent in the path; a token from a client outside `signInClientIds` is refused; the agent token and the target fallback client's token are refused. At the tool gateway, a hop-2 token, a sign-in token and an agent token are refused at its authorizer; a hop-1 token presented straight to a tool's HTTP API is 403 and the tool writes no output; the target fallback client's token at a tool is 403; the agent token alone, presented straight to a tool, is 403 |
| 17 | interceptor failure | control: an honest call works first. No shipped interceptor has a failure switch. Tool gateway: on the test-only tool gateway, a test-only copy of the tool interceptor is forced to throw, and then to sleep past its timeout; each ends with an error and no tool output. Agent gateway, three variants: (a) thrown error and (b) timeout, both on the test-only agent gateway and its test-only Runtime, called with forged token, session id and user id headers (the four AgentCore names); (c) an oversized body (above the 6 MB synchronous Lambda payload and below the 100 MB Runtime payload, both documented 2026-12-09) against the sample's own agent gateway, which sets no body limit of its own; the body is chosen above 6 MB because the event carries it base64-encoded and a body of about 4.5 MB may already fail (unverified), and variant (c) also carries the forged token, session id and user id headers. Comparison of the gateways: each test-only gateway (agent and tool) is created by the same sub-construct code as the sample's own, with the interceptor as the only input that differs; before the variants run, the step describes both gateways of each pair and compares everything but name, interceptor and target (authorizer, `passRequestHeaders`, interceptor configuration, target type, outbound auth), and the thrown-error and timeout results count as evidence for the sample's own gateway only if the comparison passes. Each variant asserts whether the Runtime is invoked (the Runtime's invocation log and the demo agent's log show no call carrying the forged session id) and records the status the gateway returns, which is *untested* until U-2 sub-step 2 or this step runs. U-2 sub-step 2 ran the variants and the comparison first, on the built sub-construct; this step repeats them in the integration run. If the gateway forwards in any variant, the owner decides (plan U-2 stop rule). `tools/list` and `initialize` work and reach no tool |
| 18 | no secret in logs | control: the scan first runs on a scratch log group that holds a planted canary token and a canary secret and must find both. It then runs on every log group of the stack, both gateways' request logs, the traces and the Runtime logs and must find no token, no client secret, no `x-agent-token` and no custom token header; one request also carries the canary as a client header value and in the body, and the scan must find it nowhere |
| 19 | direct-call denial | control: a call through the gateway returns 200 (the positive control). Each throwaway role of this step (the second role and the operator role) holds an identity policy that allows `bedrock-agentcore:*` on the sample's own Runtime and its endpoint (the ARN and `/*`), so that only the resource policy can refuse; a role with no allow would be refused with the resource policy deleted and would show nothing. The policies are attached after the demo stack deploys (the Runtime ARN does not exist before), the test changes the operator role's attached policy between the documented and the broad one by the cases below, waits or retries for IAM propagation before each case, and detaches and deletes them at the end of `postDeploy` and in the exit trap, before the stack destroy (the roles are created by the integ app, so a destroy that deletes a role fails while a policy the test attached out of band still exists). Control for the second role: with its policy attached, a control-plane read of the Runtime, which statement B leaves open, succeeds; without it a refusal could come from a wrong ARN in the policy. This step runs with `sessionOperatorRole` set; the default shape (prop unset) is deployed and checked in the U-2 sub-step 2 smoke. Then, against the sample's own Runtime (not a test-only one) and against its endpoint ARN: each of the eight data-plane actions of R-15 (`InvokeAgentRuntime`, `InvokeAgentRuntimeForUser`, `InvokeAgentRuntimeCommand`, `InvokeAgentRuntimeWithWebSocketStream`, `InvokeAgentRuntimeCommandShell`, `StopRuntimeSession`, `GetAgentCard`, `GetRuntimeProtectedResourceMetadata`) is called with the test role and with a second throwaway role that is not the gateway role and is not Admin, and must be refused (`InvokeAgentRuntimeForUser` with and without a user id); an action the SDK in use cannot call is recorded as "not callable from the SDK in use". A direct HTTPS call with the hop-1 token as bearer and with the user token as bearer is 403 `Authorization method mismatch`. The integ app creates a throwaway operator role and passes it as `sessionOperatorRole` in the one deploy (no second deploy), so statement C is covered in the same run, in three cases. (1) With the documented identity policy (`StopRuntimeSession` and nothing else on the Runtime) the role can call `StopRuntimeSession` and is refused every invoke action (by the missing allow as well as by statement C, which is why case 2 exists). (2) With the broad identity policy, `StopRuntimeSession` is allowed and each of the other seven data-plane actions is refused by statement C alone, since the identity policy allows them. (3) With the broad identity policy, a control-plane action that statement C leaves to identity policies, a resource policy write, is not refused: this is the accepted residual (T-34), and the case records it so that the documents and the test agree. Case 3 is a no-change write (the role reads the Runtime's resource policy and writes the same document back), so nothing needs restoring; if the write path in use cannot do that, the case is recorded as not run, and the test never changes the policy. The control-plane action names are the ones U-2 reads from the Service Authorization Reference. The step also records that the deploy and an update of this run work under statement B; the teardown is observed in step 25 |
| 20 | spoofed headers | control: an honest call shows the agent the interceptor's two tokens and a session id of 64 characters equal to the length-prefixed hash the test computes, and the visible header names match the list U-2 sub-step 3 recorded under the allow-list (not the S-6 list of §6.3, which copied every client header). Then a call that sends its own values under all four AgentCore header names (and a lower-case copy of two, with JWT-shaped garbage as token): the agent sees the interceptor's tokens and session id, and lands in the same microVM as the honest call. Further cases, each asserted absent or replaced at the agent: client `WorkloadAccessToken`, `Baggage`, `X-Amz-*` names, the unprefixed token header names, an allowed name under two keys that differ only in case, and `X-Conversation-Id` (consumed, never forwarded) |
| 21 | same-session counter | one user, one conversation id: the agent's per-session id is the same and the call counter is 1, 2, 3; a second user of the same tenant with the same conversation id, a user of tenant B, and the same user with another conversation id each get a new per-session id and counter 1 |
| 22 | cross-user session reuse refused | on a test-only Runtime (the demo image, built from the same Runtime props helper as the sample's own Runtimes, IAM inbound, a resource policy written in the integ app that allows the test role), called directly by the test role with two user id values. Control: the first user id creates the session and calls it again, 200, counter 1 and 2. Then the same session with the second user id, and with no user id, is `AccessDeniedException`. The sample's own interceptor, Runtimes and resource policy are not changed for this step. Through the real chain the user id header is not visible at the agent, so the interceptor's "always sets a user id" has its evidence in the U-2 unit test, not here |
| 23 | 150 s stream | control: a short call through the same path works. Then the demo agent streams one event every 5 seconds for 150 seconds through the agent gateway with the request interceptor and IAM outbound auth: 200, first byte within a few seconds, 30 events on schedule, clean end near 147 s |
| 24 | throttle | control: calls below the rate succeed. A burst through the agent gateway above the exchange rate ends with `throttled` or successes and no 5xx other than the documented 502, and the next calls succeed; a second burst direct to the token endpoint above the pool's rate returns `throttled` and recovers. The mapping of a throttled exchange to a 429 through the gateway is *untested* until this step runs. Runs last of the steps in `postDeploy` (after steps 26 and 27), before the teardown of step 25 |
| 25 | teardown | the wrapper destroys the demo stack, every test-only resource (the three test-only Runtimes, the test-only agent gateway and its failing interceptor, the test-only tool gateway and its tool interceptor copy, their images and log groups, the throwaway role) and the producer deployment, and records, in its phases 3 to 5 (the destroy happens after `postDeploy` ends), that the destroy of the Runtimes and their resource policies completed under statement B and, with the operator role set, C (the teardown part of what R-15 needs to show, with the deploy and update of step 19); then the leftover check, which also lists the throwaway identity policies of step 19: no stack, resource server, client, secret, log group, domain, parameter, Runtime, gateway, function or role with the sample's prefix or identifiers, test-only ones included, is left; a Runtime in the deleting state is polled for up to 10 minutes before it counts as left; the demo tenants and users are gone |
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
stack and the test-only resources, then the steps in `postDeploy` in this
execution order: 3 to 23, then 26 and 27, then 24 last, because step 24
exhausts the exchange rate and the pool stays throttled for a while; step 25 is
the teardown that follows; destroy the demo stack and the test-only resources); (4) destroy the producer, after the demo stack, because the
domain, resource servers and clients sit on its pool; (5) the leftover check of
step 25 and the removal of the demo tenants and users, in an exit trap that runs
when an earlier phase fails, so a failed run leaves nothing behind that the
sample created (ADR
[drive-the-integration-test-with-integ-runner](../adr/drive-the-integration-test-with-integ-runner.md)).

## Runtime and cost (estimates)

| Item | Estimate | Basis |
|---|---|---|
| Deploy | 10 to 20 minutes *estimate* | the producer deployment, then two gateways, one Runtime per agent plus the three test-only Runtimes (about 185 s each to ready in S-6, possibly in parallel), two interceptors, the HTTP API, the tools, the domain and its readiness poll; the measured SDK deploy of the agent gateway alone was about 235 s (S-5, S-6, 2026-12-08 and 2026-12-09); the U-2 and U-3 smoke deploys replace this estimate |
| Scenario | 10 minutes *estimate* | steps 3 to 24, 26 and 27 (run in the order of the driver wrapper section); step 15 adds the 30 s eviction wait, step 23 adds 150 s, the 60 s catalogue wait is in step 2; step 24 is 1 minute |
| Destroy | 10 to 15 minutes *estimate* | the demo stack, the test-only resources, the producer deployment, the log group drain for the gateways and the API (a late-delivery wait of about 90 seconds), and about 5 minutes until a Runtime has left the deleting state (S-5, S-6) |
| Cost per run | under one US dollar *estimate* | Lambda, API Gateway, gateway requests, Runtime sessions, Cognito requests in the hundreds, log ingestion |

Measured in the U-2 sub-step 2 smoke (2026-12-09, us-west-2, deployed through CDK):

| Item | Measured |
|---|---|
| Producer `TenantIdentity-shared-pool` deploy | 158 s |
| Shell stack (role, gateway, interceptor, Runtime, target), created | 250 s (a first attempt that failed on the resource policy took 496 s with its rollback) |
| Test-only gateway stacks, two in parallel with each other | 250 s each |
| Shell stack created from scratch with its resource policies in the same deploy (rerun, three gateway stacks in parallel) | 255 s |
| Two resource policies added to a deployed shell | 19 s |
| Update of the Runtime (a description change) under statement B | 202 s |
| Teardown of the four smoke stacks, one after the other | 733 s; the Runtime is gone 196 s after its delete starts |
| Image build for linux/arm64 on the amd64 host | under 1 s (COPY-only, base image cached) |

The session operator role of step 19 is passed in the one deploy, so it adds no deploy time beyond one throwaway role and its policy. The first full run records the measured deploy and destroy times here and in
`architecture.md`; so do the U-2 and U-3 smoke deploys. A Runtime image update
takes about 185 s, and a running session keeps the old container, so a rerun
against a changed image uses new conversation ids.

## Quotas the run draws on

| Resource | Limit | Draw | Handling |
|---|---|---|---|
| Token endpoint and `GetDerivedToken` | about 10 to 14 per second, per pool or per account, not published; observed in an earlier spike run of this sample (date not recorded); the token endpoint's rate is measured in checkpoint S-4 | step 24 deliberately exceeds it; the rest stays under | the limit stays exhausted for a while after a burst, so step 24 runs after steps 26 and 27 and before teardown, in an account window with no other Cognito exchange traffic from other runs or scripts |
| Parameter Store writes | 3 `PutParameter` and 3 `DeleteParameter` transactions per second per account by default (Systems Manager quotas page, read 2026-12-09) | none during the run (stack publishes nothing) | ADR [publish-one-json-parameter](../adr/publish-one-json-parameter.md) |
| API Gateway control plane | low per-account rate | one HTTP API | do not run beside another integration test that deploys API Gateway stacks in the same account and Region |
| AgentCore Gateways | per-account count | two, plus the two test-only gateways of step 17 | check the count in the precheck |
| AgentCore Runtimes | 1,000 agents per account, 50 control plane mutations per second per account (documented, AgentCore quotas page, read 2026-12-09); create time not measured beyond S-6 | one per declared agent plus the three test-only Runtimes | check the count in the precheck; the Runtime creates are slow (about 185 s), so deploy them in parallel only after the U-2 smoke shows the account allows it |
| AgentCore Runtime sessions | 5,000 active session workloads in US East (N. Virginia) and US West (Oregon), 2,500 in other Regions; 25 new sessions per second; 1,000 data plane requests per second (all per account, adjustable; documented, AgentCore quotas page, read 2026-12-09) | a few dozen sessions; step 27 opens 20 | the run stays far below; the precheck reads the account's current values |
| ECR repositories and images | per-account | one repository, one image per agent, and the demo and echo images of the test-only Runtimes | removed by the leftover check |
| Cognito app clients per pool | 1,000 (Cognito quotas page, read 2026-12-09) | 5 to 7 added | none |
| Cognito scopes per resource server and per app client | 100 per resource server, 50 per app client (same page and date) | the declared tools; the exchanging clients are allowed every tool scope | keep the demo's tools well below 50 |
| Managed login domain | one per pool | one, created and removed with the demo stack | none |

## After an interruption

Run `scripts/integ.sh cleanup`. It lists and removes, by the sample's prefix
and identifiers: the demo stack, every test-only resource, the tagged producer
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
