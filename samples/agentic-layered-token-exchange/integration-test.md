<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Integration test: Agentic Layered Token Exchange

## What it is

The test deploys the construct and its test-only resources into a
non-production test account, signs in demo users, runs 27 numbered steps
against the live gateways, Runtimes and tools, and removes everything it
created.

- Driver: [`scripts/integ.sh`](scripts/integ.sh), started by `npx projen integ`
  ([ADR-0022](adr/0022-drive-the-integration-test-with-the-cdk-cli.md)).
- Integ app: [`test/integ.layered.ts`](test/integ.layered.ts), which deploys the demo
  stack and the test-only stacks.
- Steps: [`test/integ/run.ts`](test/integ/run.ts) and the files beside it.

The test is the reference implementation of one composition: the
`LayeredTokenExchange` construct on the pool of a `tenant-identity`
`shared-pool` deployment of its own. The demo stack in
[`src/demo-stack.ts`](src/demo-stack.ts) is the same wiring.

Every deny step runs a positive control first: the same call, made honestly,
succeeds. A refusal without a passing control in the same run does not count.

## How to run it

Account: a non-production test account, bootstrapped for CDK, that holds no real
data. The driver stops unless the caller's account equals
`INTEG_EXPECTED_ACCOUNT`.

Tools: bash, AWS CLI v2, curl 7.75 or later, jq, Node.js, npx and a running
Docker (the arm64 images are built on the host). The `tenant-identity` sample
must be installed (`npm ci` in `samples/tenant-identity`), because the run
deploys it.

Region: one Region per run, from `AWS_REGION`. The run was shown to work in
`us-west-2` only, and the driver refuses any other Region unless
`INTEG_ALLOW_UNLISTED_REGION=1`. Use a Region in which no other sample's
integration run uses a `tenant-identity` deployment: another run that adopts the
pool through its published parameters would delete it at teardown.

```bash
cd samples/agentic-layered-token-exchange
npm ci
export AWS_PROFILE=<test account profile>
export AWS_REGION=us-west-2
export INTEG_EXPECTED_ACCOUNT=<test account id>
npx projen integ
```

| Variable | Default | Meaning |
|---|---|---|
| `AWS_REGION` | none, required | The one Region of the run. |
| `INTEG_EXPECTED_ACCOUNT` | none, required | The run stops unless the caller's account equals it. |
| `INTEG_USE_EXISTING_PRODUCER` | unset | `1` consumes an untagged `TenantIdentity-shared-pool` that is already deployed and never destroys it. Without it the run stops when it finds one. |
| `INTEG_ALLOW_UNLISTED_REGION` | unset | `1` runs in a Region that is not on the list of Regions the run was shown to work in. |
| `INTEG_STACK_PREFIX` | `TenantIdentity` | Stack prefix of the producer deployment. |
| `INTEG_RUN_ID` | the start time | Resumes or cleans up a named run. |

A run keeps its files in `.integ/<run id>/` (mode 0700, ignored by git): the
step table (`summary.tsv`), the timings (`times.txt`), the pool before and after
(`pool-before.json`, `pool-after.json`) and the leftover list (`leftovers.txt`).
No file holds a token or a secret ([`scripts/CONVENTIONS.md`](scripts/CONVENTIONS.md)).

## What it stands up

The driver runs in phases. Phases 6 to 8 run from an exit trap when an earlier
phase fails.

| Phase | What happens |
|---|---|
| 1 Precheck | Account and Region guard, no stack of an earlier run, no untagged producer deployment, no other deployment of the sample on the pool, Docker running, counts of gateways and Runtimes. |
| 2 Producer | Deploys `TenantIdentity-shared-pool`, tagged `owner=layered-token-exchange`, or consumes the untagged one when `INTEG_USE_EXISTING_PRODUCER=1`. |
| 3 Setup | Registers the tool scopes and onboards tenants A and B with two users each, through the producer's `/platform/*` API. |
| 4 Deploy | Deploys the integ app's stacks, timed (below). |
| 5 Scenario | Runs the steps of the table below. |
| 6 Destroy | Destroys the stacks, timed. |
| 7 Offboard | Removes the demo tenants and scopes, and the producer when this run deployed it. |
| 8 Leftovers | Names every leftover. The exit status says whether there is one. |

The integ app deploys six stacks:

| Stack | Content |
|---|---|
| `LteIntegRoles` | Three throwaway roles for steps 19 and 22: the test role, a second role and the session operator role. They carry no policy at deploy. Step 19 attaches its identity policies and removes them before the destroy. |
| `LteIntegDemo` | The demo stack: the managed login domain, the construct, two demo agents (`analyst`, `auditor`) and two demo tools (`reports_read`, `billing_read`). The construct runs with `sessionOperatorRole` set and `tokenCacheCutoffSeconds` of 270. |
| `LteIntegTestOnly` | The test-only tool gateway with a copy of the tool interceptor (step 17), and the scratch log group of step 18. |
| `LteIntegThrow`, `LteIntegSleep` | Test-only agent gateways whose interceptor throws or sleeps past its timeout, each with a test-only Runtime (step 17). |
| `LteIntegRuntime` | A test-only Runtime for the direct-call step 22. |

Each test-only gateway is built by the same sub-construct code as the sample's
own, with the interceptor as the only input that differs. Step 17 compares the
two configurations before it counts a result. No test-only resource is a target
of the sample's own gateways.

The test reuses nothing long-lived and adds nothing to a shared fixture. The
`tenant-identity` deployment it uses is its own and is destroyed at the end
([ADR-0003](adr/0003-consume-a-pool-and-add-the-exchange-resources-to-it.md)).
After the destroy, the driver compares the pool with its snapshot from before
the run.

## Steps

The steps run in this order: 2 to 12, 16, 13, 17, 19 to 23, 15, 26, 27, 14, 18,
then 24. Step 24 runs last because it is the step most likely to throttle the
token endpoint, which leaves the pool throttled for a while. Step 1 is phase 1 and step 25 is
phases 6 to 8 of the driver. Step numbers are stable and the specification and
the threat model cite them.

| # | Step | What it checks |
|---|---|---|
| 1 | Precheck | Account, Region, no foreign producer, no stack of an earlier run, Docker. |
| 2 | Deploy | Readiness poll on the token endpoint. Every Runtime is READY with IAM inbound auth (the platform version is recorded in the evidence). The agent gateway has no protocol type and the tool gateway speaks MCP. |
| 3 | Sign in | Each of four users holds exactly its tool scopes and one `tenant_id`. |
| 4 | Happy path | Tenant A and tenant B each call the analyst agent and get their own report. |
| 5 | Token shape at the tool | `aud` is `tools`, one scope, `sub` is the user, `tenant_id` is A, `act.client_id` is the agent, `client_id` is the tool-ingress client, and the `jti` differs from the user's. |
| 6 | User token stays out | The agent's response holds no JWT-shaped value, the agent client holds no tool scope, and the agent role holds no Secrets Manager or Cognito permission. |
| 7 | Scope narrowing | The analyst cannot obtain `billing.read`. The hop-1 token holds one scope and a call to `billing_read` is refused with `exchange refused`. |
| 8 | Audience fixed | A direct exchange of the hop-1 token for another audience fails, with and without `Scopes`. |
| 9 | Agent replay and forgery | A hop-1 token with another agent's token is refused with `agent mismatch`. A forged, a fallback-client and a sign-in token in `x-agent-token` are refused with `invalid agent token`. The same replay sent straight to Cognito is issued, which shows that the interceptor is the barrier. |
| 10 | Missing pieces | No `x-agent-token` gives `missing token`. A token without `act` is refused. |
| 11 | Delegation only | Both exchanging clients refuse an exchange with no actor token. |
| 12 | Tenant and scope checks | Tenant A's token gets none of tenant B's data. A user without the billing scope is refused at the agent gateway. An undeclared agent is refused. |
| 13 | Header strip | Not run, see Known items. Whether a client-sent `x-agent-token` is dropped at the tool gateway is not shown (threat model T-12). |
| 14 | Audit join | The audit lines join on `jti` from the tool back to the user's token. Refusals are logged at the agent ingress and the tool ingress. The `agent-ingress` line carries the session hash and never the conversation id. |
| 15 | Cache | Thirty tool calls make one to three exchanges at the tool interceptor (one per execution environment) and the rest are served from the cache. A cached entry is dropped 30 seconds after issue (the integ app's 270 second cutoff on a 300 second token); after a 40 second wait the next call makes a new exchange. The check shows that eviction happens, not that it happens at 30 seconds. |
| 16 | Token kinds | Hop-1, hop-2, agent, fallback-client and sign-in tokens are each refused at the entrances that do not take them, and a hop-1 token sent straight to a tool's HTTP API is 403. |
| 17 | Interceptor failure | Thrown error, timeout and oversized body at the agent gateway, and thrown error and timeout at the tool gateway. No variant reaches the Runtime or a tool. `initialize` and `tools/list` work. |
| 18 | No secret in logs | A scan of every log group of the stack and the Runtimes' log groups finds no token and no client secret, after a control that finds a planted canary. |
| 19 | Direct-call denial | The run's own role and a second throwaway role are refused every data-plane action that the AWS CLI can call, against the sample's own Runtime. The documented operator policy can call `StopRuntimeSession` only. Statement C alone refuses the broad operator role. A resource policy write is not refused (the accepted residual, T-34). A direct HTTPS call with a hop-1 or user token is 403. |
| 20 | Spoofed headers | The agent sees each custom token header once and none of the other client header names the step sends. The spoofed call lands in the same session as the honest call and shows the agent the same header names. Values are not compared, and the forged values are JWT-shaped (T-26, T-35). |
| 21 | Same-session counter | The session counter is 1, 2, 3 for one user and conversation. Another user, another tenant and another conversation id each start at 1. |
| 22 | Cross-user session reuse | On a test-only Runtime, the same session with another user id, or with none, is `AccessDeniedException`. |
| 23 | 150 second stream | 30 events arrive on schedule through the gateway with the request interceptor and IAM outbound auth. |
| 24 | Throttle | A burst of 60 calls through the agent gateway gets no 5xx other than 502 (the specification's answer when Cognito or the agent fails; a throttle maps to 429). A burst of 200 requests at the token endpoint gets 200s or throttles and never a 5xx, and the next calls succeed. |
| 25 | Teardown | Destroy of the stacks and the producer, offboarding, and the leftover check. |
| 26 | Path variants | Case, dot segments, encoded characters, extra segments and an undeclared name are refused or delivered to the analyst only. No variant reaches the auditor's Runtime. |
| 27 | Conversation id and session burst | Valid ids work and the absent header means `default`. A 65-character id, a space, a slash and an empty value are refused with `invalid conversation id`. Twenty new ids in sequence all get 200. |

## Runtime and cost

Last green run:

| Item | Value |
|---|---|
| Date | 2026-12-10 |
| Region | `us-west-2` |
| Commit | `f69f057`, the tree of this sample; only documentation changed after it |
| Steps | 194 checks passed, 8 skipped, 0 failed |
| Deploy of the integ stacks (phase 4) | 893 s |
| Scenario (phase 5) | 1277 s |
| Destroy of the integ stacks (phase 6) | 1132 s |
| Pool | identical to its snapshot from before the run |
| Leftovers | none; the teardown was clean |

The run used `INTEG_USE_EXISTING_PRODUCER=1`, because the pool in the test
account was already deployed and untagged. The eight skipped checks are listed
in the step table of the run (steps 6, 9, 13, 15, 19 (three) and 24): each
names the reason, such as a call the AWS CLI cannot make or a case that a unit
test covers. The run covered the audit and operations changes (the Runtime log group cleanup,
[ADR-0020](adr/0020-delete-the-runtime-log-groups-with-a-delete-time-custom-resource.md))
and the changed interceptors, driver and steps. It did not confirm the
secret-read alarm of
[ADR-0021](adr/0021-raise-operations-alarms-from-metrics-and-event-rules-without-actions.md);
that one stays open (see [docs/runbook.md](docs/runbook.md)).

The producer deployment, the tenant onboarding and the 60 s wait for the
scope catalogue are not in the two timings. Step 23 takes 150 s and step 15
waits 40 s. Cost per run was not metered. The resources that charge are
Lambda, API Gateway, AgentCore Gateway and Runtime usage, Cognito requests
(hundreds) and log ingestion. Check the current prices on the AWS pricing
pages and estimate with the [AWS Pricing Calculator](https://calculator.aws/).

A Runtime stays in the deleting state for about 5 minutes after the rest of a
destroy.

The same run is the verification status in [architecture.md](architecture.md#status).

## Known items of the last run

Eight checks were skipped (six rows: the step 19 row holds three checks), each with its reason in `summary.tsv`:

| Step | Skipped check | Reason |
|---|---|---|
| 6 | The agent never sees a JWT with the user's `jti` (echo build control) | The test-only echo build of the agent is not built. Step 20 covers the header shapes. |
| 9 | An expired agent token with a warm cache is refused | A signed, expired token cannot be minted. A unit test of the tool interceptor covers it. |
| 13 | `x-agent-token` is absent at the tool | The demo tool and the demo agent report no header list. The tool interceptor's unit test shows that it leaves `x-agent-token` out of the headers it returns, and step 18 finds no `x-agent-token` in any log. Whether the gateway drops a client-sent copy is not tested: this is a gap, not a verified strip (T-12). |
| 15 | The agent's token is requested once across two calls | A client-credentials request writes no audit line, so the count cannot be read from the logs. |
| 19 | `InvokeAgentRuntimeWithWebSocketStream`, `InvokeAgentRuntimeCommandShell`, `GetRuntimeProtectedResourceMetadata` are refused | The AWS CLI has no command for them. The unit tests cover the policy statements. |
| 24 | A throttled exchange maps to a 429 through the gateway | The burst through the gateway reuses cached hop-1 tokens and never exceeds the exchange rate. A burst of 200 requests direct to the token endpoint was not throttled either. |

The teardown leaves log groups that the stacks do not own, and the leftover
check names them:

- The platform creates a log group for each Runtime under
  `/aws/bedrock-agentcore/runtimes/`, outside the stack. The construct deletes
  the log groups of its own Runtimes at destroy (ADR-0020), and the driver fails
  the run when a log group of the two demo agents survives. The last run left
  three, one for each test-only Runtime, listed as `known-runtime-log-group`.
  The test-only Runtimes are not part of the construct, so their log groups
  stay, stay named `known-runtime-log-group`, and are deleted by hand.
- Two log groups of an earlier run of the same test were in the account before
  the run started, named as `earlier-run-log-group` and not counted against the
  run: the interceptor log groups of the test-only gateways `LteIntegSleep` and
  `LteIntegThrow` (`/aws/lambda/LteIntegSleep-Interceptor...` and
  `/aws/lambda/LteIntegThrow-Interceptor...`).

No stack, resource server, client, secret, parameter, Runtime, gateway, function
or role of the sample was left, and the pool equalled its snapshot from before
the run.

## After an interruption

Run `scripts/integ.sh cleanup` with the same `AWS_REGION` and
`INTEG_EXPECTED_ACCOUNT` (add the run id as an argument to name a run other than
the last). It removes, by the sample's prefix and identifiers: the integ stacks,
the throwaway identity policies of step 19, the demo tenants and scopes, and the
tagged producer deployment. It never touches a `tenant-identity` deployment
that carries no tag of this sample.

Then check by hand, in the Region of the run:

- CloudFormation stacks that start with `LteInteg`, and `TenantIdentity-shared-pool`
  when the run deployed it.
- Log groups under `/aws/bedrock-agentcore/runtimes/` and `/aws/lambda/LteInteg`.
- AgentCore Runtimes in the `DELETING` state. They leave within about 5 minutes.

## Test-only shortcuts

- The test signs users in through the producer's test-aid token route
  (`IssueToken`). A deployment replaces it with its own sign-in.
- The test reads claims out of tokens it holds to assert their shape. The
  sample's components never log them.
- The demo agent has a streaming call, a per-session counter and a header report
  that exist for the steps 13, 21 and 23. A real agent does not need them.
- The integ app sets `sessionOperatorRole` and a `tokenCacheCutoffSeconds` of
  270 to exercise statement C and the eviction without a long wait. A
  deployment sets the role from its own operations design and leaves the cutoff
  at its default of 60.
- The test-only gateways, Runtimes and the tool interceptor copy exist only in
  the integ app. The sample's own interceptors have no failure switch.
