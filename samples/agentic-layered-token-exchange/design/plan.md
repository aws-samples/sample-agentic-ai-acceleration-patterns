<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Plan: Agentic Layered Token Exchange

What is drawn, and how the build is split. Written before the code; the units
are the build order. This file, `open-questions.md` and
`integration-test.outline.md` are removed or converted in U-6. The terms agent
gateway, tool gateway, agent interceptor and tool interceptor are defined in
specification §1.1.

## 1. Diagrams

Two diagrams, components first (standard §3). Both are draw.io, left to right,
source and embedded SVG committed, with the MIT-0 header as an XML comment, one
sentence of data path under each in the README.

### 1.1 Components diagram

Files: `diagrams/agentic-layered-token-exchange.components.drawio` and
`.drawio.svg`. Plain boxes, no AWS icons. Each box has the name in bold, the
service in grey and one pattern pill.

Request path, one row, left to right:

| Box | Service line | Pill |
|---|---|---|
| Tenant user | client | (none; caller) |
| Agent gateway | AgentCore Gateway | Door for agents |
| Agent interceptor | Lambda | Exchange at the agent boundary, derive the session |
| Agent | AgentCore Runtime | Holds a hop-1 token and its actor token for one call |
| Tool gateway | AgentCore Gateway | Gateway entry for tools |
| Tool interceptor | Lambda | Match the agent, exchange per tool |
| Tool | API Gateway HTTP API, Lambda | Tool-side checks |

Arrow labels, one to three words, in path order: `user token` (user to agent
gateway), `user token` (agent gateway to its interceptor, drawn as a short
two-way link to a box under the gateway), `hop-1, agent token` (agent gateway
to the agent, the link labelled `IAM only`), `hop-1, agent token` (agent to tool
gateway), `one-scope token` (tool gateway to tool). The tool gateway's own
interceptor link is drawn like the agent gateway's. The agent interceptor's
rewritten request carries the hop-1 token, the agent token, a session id and a
user id; the label names the two tokens only.

Shared components on a second row, fed by one bus: Identity provider (Cognito;
pill `Tenant claim on exchange`), Exchange secrets (Secrets Manager; pill
`Secrets outside code`), Audit log (CloudWatch Logs; pill `jti join`). The
vendor's setup path enters from the left of the second row.

Trust-zone frames (dashed): `Agent gateway trust zone` around the agent gateway
and its interceptor, `Agent trust zone` around the agent, `Tool trust zone` around
the tool gateway, its interceptor and the tool.

Data path sentence: a tenant user's token is swapped at the agent gateway's
interceptor for a token with the agent's tool scopes, the interceptor passes
that token and the agent's own actor token to the agent's Runtime in headers
for one call and binds the session to the user, the agent calls the tool
gateway with them, the tool gateway's interceptor verifies the actor token and
swaps the first token for a one-scope token naming the agent, and the tool
checks the client, the tenant, the scope and the agent before answering.

### 1.2 Architecture diagram

Files: `diagrams/agentic-layered-token-exchange.drawio` and `.drawio.svg`. AWS
Architecture Icons, group frames for the account and the Region.

| Lane | Icons |
|---|---|
| Caller (left, outside) | tenant user |
| Account and Region frame | AgentCore Gateway (agent gateway), Lambda (agent interceptor), AgentCore Runtime (agent), AgentCore Gateway (tool gateway), Lambda (tool interceptor), API Gateway HTTP API, Lambda (tools) |
| Identity (below, consumed) | Cognito user pool with the pre token generation Lambda; frame labelled `consumed from tenant-identity` |
| Shared (below) | Secrets Manager, CloudWatch Logs, Systems Manager Parameter Store (one parameter) |

Arrows carry what moves: `access token`, `hop-1 token + agent token`, `hop-1
token + agent token` (agent to tool gateway), `hop-2 token`. The gateway role
and the Runtime's resource policy are drawn as a lock on the link from the
agent gateway to the Runtime. Arrows to Cognito (the two exchanges and the
agents' client-credentials grants) go through one bus line so none crosses
another. Trust boundaries are frames: agent gateway, agent, tool.

Checks before presenting: no arrow crosses a caption, every arrow head has at
least a 30 px straight last segment, boxes sit on a grid, tenant colours are
not used (the diagram has no per-tenant components).

## 2. Build plan

Units run in order U-0, U-1, U-1b, then U-2 and U-3 in parallel, then U-3b,
U-4, U-5, U-6. U-2 and U-3 each run in their own git worktree and branch off
the sample branch, merged back one after the other. U-3 starts in parallel with
U-2. The U-2 smoke deploy (sub-step 2, Q-11) showed the service-principal form
of the interceptor's Lambda permission works for the agent gateway; U-3 names
the gateway role until the owner rules on the tool gateway's form. Each unit is one gated
stage: code, unit tests, `npx projen build` clean, a short summary. U-2 and U-3
each also finish with a smoke deploy and destroy of their own mini stack, timed;
the times go into the integration outline and `architecture.md`. The smoke
deploys run on the real producer deployment in the chosen Region
(open-questions Q-1), not on a stand-in pool, because the stand-in of the first
two spikes tested Cognito behaviour with the trigger code and not the
producer's deploy path. Two parallel smoke deploys use two pools, because the
resource server identifiers `tools` and `agent` are fixed per pool.

| Unit | Content | Needs | Done when |
|---|---|---|---|
| **U-0 Spikes** (done) | Spikes S-1 and S-2 on a throwaway pool in a non-production account that runs the `tenant-identity` trigger code unchanged (the shared fixture is read only), each a script in `scripts/spikes/` with its answer in the spec's §6.3 table. S-1: the trigger on `TokenGeneration_TokenExchange` writes `tenant_id`, and a scope granted to the user is held by the subject token in an exchange. S-2: what a `shared-pool` deployment needs added for the exchange (managed login domain version 2, resource server, clients), and removing it leaves the pool as found. S-3 (the audience of a re-exchange) is answered by the hop test the design rests on and is rechecked by integration step 8, so it is no spike. S-4 is a checkpoint inside U-3. S-5 and S-6 (2026-12-08 and 2026-12-09, SDK-created, not through CDK) tested the agent gateway: a gateway with a Runtime target and a request interceptor, then IAM outbound auth with a resource policy that allowed the gateway role and denied one Admin role the two invoke actions (data plane only, T-34), and per-user sessions. Their answers are in spec §6.3 and the ADRs. | a test account | S-1 yes, S-2, S-5 and S-6 answered; the demo and the integration test run on a pool of their own ([ADR-0003](../adr/0003-consume-a-pool-and-add-the-exchange-resources-to-it.md)) |
| **U-1 Scaffold, seams and identity wiring** (done, commits 9bbc8da and df9f47a) | projen project, the Smithy model for `InvokeAgent` with the `StandardOperationVerb` validator (standard §4.2), construct `LayeredTokenExchange` props and validation, the two resource servers, four client kinds, secrets, the seams (one file per sub-construct under `src/agent-ingress/` and `src/tool-gateway/`, typed props and outputs, stub bodies), the shared helpers `src/shared/types.ts`, `exchange-client.ts`, `audit.ts` and the shared token verifier `src/shared/verify-token.ts` with its tests. §2.1 lists what U-1b changes in these files. | U-0 | build clean (as committed) |
| **U-1b Rework of U-1** | The files in §2.1, nothing else. | U-1, spec | build clean; synth fails with the named prop for each invalid input (including a `tokenCacheCutoffSeconds` of 300 or more; the operator-role check is done in U-2 sub-step 1); `ingressThrottle` is gone from props, validation and tests; the new helpers have unit tests |
| **U-2 Agent gateway, agent interceptor and demo agent** | `src/agent-ingress/` only. **CDK risk first.** Nothing has been deployed through CDK or CloudFormation: S-5 and S-6 used the SDK. The resource types exist in the pinned CDK version (L1 classes for the gateway, the gateway target, the Runtime, the Runtime endpoint and the resource policy), and the CloudFormation reference lists the needed properties, but no template has been deployed. There are two circular references. (a) The gateway role's trust names the gateway ARN, the Runtime's resource policy names the gateway role, and the gateway needs the role to exist. (b) The interceptor's Lambda permission names the gateway (or its role) while the gateway's interceptor configuration names the Lambda ARN; the principal form of that permission is untested. U-2 runs in three ordered sub-steps, so that the stop rule of sub-step 2 is applied to the code the sample ships and not to a hand-made stand-in. **Sub-step 1, the parts the smoke needs:** the agent gateway sub-construct (gateway, gateway role, authorizer, interceptor wiring, one target per agent; the interceptor, its target and its name are inputs), the Runtime props helper (platform version V2 and the header allowlist; the sample's Runtimes and the integration test's test-only Runtimes both come from it), the resource policy builder for statements A, B and, when `sessionOperatorRole` is set, C (R-15), and the shell stack that instantiates them (role, gateway with the authorizer, an interceptor, one Runtime with a placeholder image, the resource policy, one target). The placeholder image is a header-echo and logging image (a few lines, COPY-only): per call it logs the names of the headers it received and the session id, never a token value, and sub-step 2 reads its log to see whether the Runtime was invoked. Its unit tests: a CDK template assertion for both prop states (statement B is a Deny with `NotAction`, `StringNotEquals` on `aws:PrincipalArn` and no `NotPrincipal`; statement C and the operator role's ARN in B exist only when the prop is set) and a synth check that refuses a `sessionOperatorRole` equal to the gateway role. **Sub-step 2, the timed smoke deploy through CDK of that shell, then the failure variants:** the deploy solves both circles in one template (open-questions Q-11). Ways to try (a): an account condition plus a fixed gateway-name pattern in the trust, then a second pass that tightens the trust to the exact ARN. Ways to try (b): the AgentCore service principal with the gateway as source, then the gateway role as principal. **First check after the CDK deploy itself:** the three interceptor-failure variants of spec §5.1 with forged token, session id and user id headers, on the built sub-construct. The shipped interceptor has no failure switch: the thrown-error and timeout variants run on a test-only agent gateway that this smoke and the integration test app create (its interceptor is a test-only function that throws or sleeps past its timeout, its target a test-only Runtime built from the same Runtime props helper as the sample's own), created by the same sub-construct code as the sample's own with the interceptor as the only different input; the smoke compares the two gateways' configurations (everything but name, interceptor and target) before it counts the result as evidence; the oversized-body variant (above the 6 MB synchronous Lambda payload, below the 100 MB Runtime payload; a body near 4.5 MB may already fail, unverified) runs against the sample's own agent gateway, which at this point is the shell stack built from the sub-construct, and also carries the forged headers. No smoke creates the test-only tool gateway: only the integration test app does, in step 17, and its failure case is the harmless one (R-13). Record what the gateway returns and whether the Runtime is called (threat T-30, Q-14). If the gateway forwards the request in any variant, U-2 stops here, before sub-step 3, and the owner decides on the consequence stated in T-30. Further checks of the same smoke, none of which needs sub-step 3 code: the interceptor's input and output property names (`inputConfiguration`), the arm64 image build step in CDK, the target-name rule (Q-10), and the resource policy of R-15 in its default shape: the smoke deploys with `sessionOperatorRole` unset (statement C absent, B naming the gateway role only; the integration test runs with the prop set, so statement C is first exercised in step 19, untested until then). The control-plane action names are read from the Service Authorization Reference and recorded with the date, then statement B refuses each of the eight data-plane actions for the test role and for a throwaway role that holds a broad `bedrock-agentcore` identity policy on the Runtime and its endpoint, so that only the resource policy can refuse, with the same control-plane read control as step 19 (a control-plane read of the Runtime, which statement B leaves open, succeeds for that role, so a wrong role ARN cannot make a refusal look right) (or record "not callable from the SDK in use"), on the Runtime and its endpoint, while a deploy, an update and a teardown still work (Q-12); the gateway call returning 200 is the positive control (integration step 19 repeats these with the prop set, adds the operator role's cases and records that a resource policy write is not refused for the broad operator role, the accepted residual, T-34). **Sub-step 3, the rest of U-2:** the agent gateway as the full sample's, the agent interceptor (R-14, R-16: verify, client, kind, exact path match, tenant, agent-token cache, exchange, allow-list header rewrite, audit line with `session`), the Runtime per agent from the props helper of sub-step 1, with the resource policy (statements A, B and, when `sessionOperatorRole` is set, C), header allowlist and gateway role (R-8, R-15), the demo agent container (linux/arm64, COPY-only build, treats the token headers as opaque), the Runtime role with the platform's own execution permissions listed in the unit, roles. The interceptor event is the `http` shape. Once the request builder and the demo agent exist, a deployed check at the end of this sub-step records what needed them: whether the output can set the path and whether a query string or qualifier passes, whether the body needs a client `content-length` (if so, computed from the decoded body), the header list the agent sees under the allow-list, plain header names (Q-9), and the digest form of the user id header with its length and character limits | U-1b; open-questions Q-1 answered | unit tests for each status and reason in specification §5.1 with a mocked Cognito client: an exchanged token at the agent gateway (`already exchanged`), a token from a client outside `signInClientIds` (`invalid token`), each path variant of R-14 step 2 (case, trailing slash, `..`, percent-encoding, double slash, extra segment, query string, undeclared name), no path in the output (the gateway refuses one, so the client's exactly matched path is kept), an outgoing request that holds only `content-type`, `accept` and the headers the interceptor sets (including a client `WorkloadAccessToken`, `Baggage`, `X-Amz-*` name, duplicate-case keys, and `X-Conversation-Id`, all absent), every conversation id rule (64 characters accepted, 65, space, `/`, empty and repeated refused, absent means `default`), the interceptor always sets a user id header, the session id and user id derivations for fixed inputs including tenant and subject values that contain the field separator and digits (length-prefixing, so no two inputs collide), a missing and an ambiguous tenant claim, an expired token, an agent token with less than the cutoff left (a fresh one is requested), the template assertion and the operator-role synth check of sub-step 1, and that the Runtime role holds no Cognito, Secrets Manager or data permission; smoke deploy and destroy timed, with the time of the Runtime create and the 5 minutes until it is gone |
| **U-3 Tool gateway, tool interceptor and tools** | `src/tool-gateway/` only: AgentCore Gateway with the JWT authorizer, one target per tool with the target fallback client as its outbound credential, the tool interceptor (per-method handling, hop-1 and agent-token verification with the shared verifier, tool map, agent match, cache, exchange, header strip, audit line, JSON-RPC refusals; its Lambda permission names the gateway role through one function (`interceptorInvokePrincipal`) until the owner rules on the AgentCore service principal form that worked for the agent gateway (Q-11 (b)); that switch also sets `sourceArn` and `sourceAccount` and drops the gateway's dependency on the permission, as the agent gateway does), tool Lambdas behind the HTTP API (`DemoToolFunction`, exported for the demo stack of U-5; `ToolApi` writes each tool's scope, audience, tenant claim and tool-ingress client id onto a function that is a `lambda.Function`) with the JWT authorizer and the tool-side checks (client, `act`, tenant, exactly one scope). Checkpoint S-4 with the sample's own interceptors: 30 calls with and without the caches, exchanges counted per call (agent gateway plus tool gateway), and the token endpoint's rate | U-1b | unit tests for every refusal reason, for cache hit, miss and eviction, for a forged agent token with a warm cache, for an expired agent token with a warm cache, for a forged hop-1 token (no valid signature, refused with `invalid token`), for a valid agent token of an undeclared client (the fallback client's token, a sign-in token) in `x-agent-token`, for a hop-1 token sent straight to a tool, and for a hop-2 token, a sign-in token and an agent token presented at the tool gateway (refused at its authorizer; unit tests show the authorizer's configuration, the refusal itself is shown by the integration test and the U-3 smoke); S-4 answered and recorded in the integration outline; smoke deploy and destroy timed |
| **U-3b End-to-end smoke** | After U-2 and U-3 are merged: one deploy of both gateways, both interceptors, one Runtime and one tool on the real producer deployment, then one honest call from a user token through the agent gateway, the Runtime and the tool gateway to the tool, with the two token headers, the token expiry across both doors, header sizes, and the agent's outbound call to the tool gateway with its two tokens (network reachability from the Runtime to the tool gateway; no IAM permission is involved). Timed deploy and destroy. Nothing else is added | U-2, U-3 | one call returns the tool's data; the claims at the tool match integration step 5; header sizes and the agent's outbound call to the tool gateway work; the second hop in the tool interceptor is observed; times recorded |
| **U-4 Audit, observability and operations** | Contributor Insights rules, optional per-tenant EMF, the saved Logs Insights join query, log retention and the log group ownership with a drain at delete (the audit helper exists from U-1). Operations: `docs/runbook.md` with named rows: a Runtime stuck in or slow to leave the deleting state; throttled exchanges; interceptor errors; a client secret that must be rotated (the interceptors cache agent tokens in memory and read secrets per start, so the row names how the execution environments are restarted, and the Cognito side is fixed after checking what Cognito offers for rotating a client secret in place); a session that must be stopped (statement B of R-15 denies every principal but the gateway role the data-plane actions, operators included, so the row uses the `sessionOperatorRole` prop, which statement C denies every invoke action and whose identity policy grants `StopRuntimeSession` and nothing else on the Runtime; the break-glass is to set the prop and deploy, never to add a principal by hand to the invoke path; integration step 19 shows it works); session capacity; the control-plane alarm (a deploy raises it, so the row says how to tell a deploy from another change, and that the integration run raises it too: the alarm is in the construct's template, so the run's deploy, the case 3 write of step 19 and the teardown fire it); and the cost alarm. Alarms: interceptor errors and duration (Lambda metrics); gateway 4xx and 5xx (if the gateways publish them, else a metric filter on the interceptor logs); exchange throttling (a metric filter on the `throttled` audit lines); secret reads by any principal other than the two interceptor roles (an EventBridge rule on the CloudTrail `GetSecretValue` events for the sample's secrets; that management events reach EventBridge in the test account without a trail is *untested*, and if they do not the alarm is a Known limitation); a cost alarm; resource-policy writes and deletes and Runtime and endpoint updates by any principal, with no exclusion, so a deploy raises it and the runbook row says so (an EventBridge rule on the CloudTrail management events `PutResourcePolicy`, `DeleteResourcePolicy`, and the Runtime and endpoint update calls, on the same event route as the secret-read alarm and with the same note: that management events reach EventBridge in the test account without a trail is *untested*, and if they do not the alarm is a Known limitation; the exact event names are read from the Service Authorization Reference in U-2; threat T-34). Not built: an alarm on direct invocations of the two interceptor functions by a principal other than the gateway, because Lambda invocations are data events that a trail must record; it is a Known limitation and a hardening-checklist item (spec §8, threat T-19) | U-2, U-3b | unit test: no token string in any captured line; the query text validated against sample lines; every alarm above exists in the template, or its gap is a written Known limitation; `docs/runbook.md` has every named row and one row other than the stop-a-session row was followed once from a clean shell (the stop-a-session row is followed after U-5, once integration step 19 shows statement C works) |
| **U-5 Demo stack, scripts and integration test** | `src/main.ts` demo stack (the managed login domain on the producer's pool, the construct, the one published parameter), `scripts/demo.sh` with cleanup on exit, `scripts/CONVENTIONS.md`, `test/integ.layered.ts` with the test-only resources of steps 6, 17 and 22 (two test-only Runtimes, the test-only agent gateway with its failing interceptor and third Runtime, the test-only tool gateway with a test-only copy of the tool interceptor; built from the same props helper as the sample's own, with policies written in the integ app, outside the `agents` list, deployed only by the integ app), the driver wrapper `scripts/integ.sh` in phases (outline, "Driver wrapper") and the steps of the outline | U-3b, U-4; open-questions Q-8 and Q-16 answered | `npx projen integ` green in one Region, teardown leaves nothing; `scripts/CONVENTIONS.md` exists, so the references to it in the threat model (M-8) and in this plan resolve before merge |
| **U-6 Docs, diagrams and review** | the two diagrams, README from the template (§3 below), `architecture.md` from the implemented state, `integration-test.md` from the outline, `docs/runbook.md` finished, root `README.md` and `ARCHITECTURE.md` changes, threat model completed (the untested marks closed or kept as stated limits), every working-note or forward phrase rewritten as if always so: spec §6.3 and §8, the spec's "checkpoint S-4" and "not measured" wording, the ADR status lines (Proposed to Accepted) and the ADR text that cites open questions or checkpoints, the threat model intro and "To complete", the outline, this plan; `scripts/spikes/` and the spec text that points to it removed; `plan.md`, `open-questions.md` and the outline removed or converted; ProtoShield and ASH run; the final review and a spec-fidelity review | U-5; open-questions Q-5 answered | definition of done in standard §9 ticked, including the runbook, the alarms and the cost alarm |

Gates. Open-questions Q-1 is answered before U-2 starts, Q-4 and Q-15 before
U-3, Q-8 and Q-16 before U-5, Q-5 before U-6. Q-11, Q-12 and Q-14 are decided
by the U-2 smoke deploy (sub-step 2); the owner is asked only if that smoke needs a
second pass, a fallback, or finds that the gateway forwards a request when its
interceptor fails. Sub-step 2 ran on 2026-12-09 (us-west-2): Q-10, Q-11, Q-12 and
Q-14 are closed, Q-1, Q-4, Q-8, Q-15 and Q-16 carry the owner's answers of that
date (open-questions). Q-6, Q-9 and Q-13 are taken as recommended unless
the owner says otherwise before the unit named in open-questions.

Sub-step 3 ran on 2026-12-09 (us-west-2): one deploy of the full construct
(stack `LteCheckU2`, test app `test/check/u2.app.ts`, scripts in
`scripts/check/`) on the producer's pool, with the check's own login domain
(version 2), scope, tenant and user, all removed afterwards; the pool's
description, clients, resource servers, domain and user count were the same
before and after. Deploy 253 s (the Runtime about 3 minutes), two interceptor
updates 52 s each, destroy 249 s. Results in spec §5.1. Carried from sub-step
2 and still true: a second Runtime endpoint is refused too; statement C is
untested until step 19; the WebSocket and command-shell actions are checked at
the policy level only. The shell stack of sub-steps 1 and 2 keeps the
header-echo placeholder image; the sample's own Runtimes use the demo agent.

The U-3 smoke deploy and the checkpoint S-4 run after the U-2 and U-3 merge, on
one deploy with U-3b: S-4 (30 calls, exchanges counted at both gateways) needs
the agent interceptor, the tool interceptor and a demo caller together, and the
fixed names per pool allow one deploy of the exchange resources. U-3's "done
when" stays unit tests only for the U-3 worker.

### 2.1 What the committed U-1 code must change (U-1b)

Under `samples/agentic-layered-token-exchange/`. The files below are the work of U-1b.

**Does the committed code contain the shared token verifier?** Yes.
`src/shared/verify-token.ts` (class `TokenVerifier`) is in commit 9bbc8da with
`test/shared/verify-token.test.ts`: RS256 only, key by `kid` from the pool's
key set with one rate-limited refresh, fail closed when the key fetch fails,
`iss`, `token_use`, `exp` and `nbf` with bounded skew. It checks nothing about
client, audience, `act` or tenant. Both interceptors import it; its header
comment names "the agent-ingress authorizer (U-2)", which becomes "the agent
interceptor".

Code names. These change: the output `agentIngressUrl` becomes
`agentGatewayUrl`; the refusal reasons listed below; the Smithy route. These
stay: the class `AgentIngress` and the folder `src/agent-ingress/`, the outputs
`agentIngressClientId` and `toolIngressClientId`, the audit hop values
`agent-ingress` and `tool-ingress`, `model/agent-ingress.smithy` and the service
name in it.

| File | Change |
|---|---|
| `src/props.ts` | remove `IngressThrottle`, `LayeredTokenExchangeProps.ingressThrottle`, `ResolvedConfig.ingressThrottle` and `DEFAULT_INGRESS_THROTTLE`; reword the `signInClientIds` and `accessTokenValidity` comments (the gateway's `allowedClients` and the interceptor's client check; a call is bounded by the agent token's life); reword the `tokenCacheCutoffSeconds` comment (it also gates handing on a cached agent token, and must stay below the agent token's 5 minutes); add the optional `sessionOperatorRole` prop (an IAM role, default unset) |
| `src/validation.ts` | remove the `ingressThrottle` block; keep the agent-name check that matches the gateway's target-name rule (Q-10, tested: single hyphens inside, no trailing hyphen); check the tool count against 50 scopes per app client (Cognito quotas page, read 2026-12-09), since the existing check allows 100 and the exchanging clients are allowed every tool scope; require `tokenCacheCutoffSeconds` below the agent token's 5 minutes (300) as well as below `accessTokenValidity`; refuse a `sessionOperatorRole` that is the gateway role (the check is made where the gateway role exists, in the U-2 sub-construct, and tested there) |
| `src/index.ts` | stop exporting `IngressThrottle` |
| `src/layered-token-exchange.ts` | rename the output `agentIngressUrl` to `agentGatewayUrl`; reword the class comment; the wiring order stays (identity, tool side, agent side) but the agent side yields a gateway URL and a Runtime per agent; pass the tool gateway URL to the demo agent as an environment value |
| `src/agent-ingress/agent-ingress.ts` | replace the stub comment and the props: the sub-constructs are an agent gateway, the agent interceptor and the demo agents (new files `agent-gateway.ts`, `agent-interceptor.ts`, `demo-agent.ts`, and the container source folder `agent-runtime/`); the public members are `url` (the gateway), `auditLogGroupNames` and the Runtime ARNs the tests need |
| `src/shared/types.ts` | add the header-name constants (the two custom token headers, the session id and user id headers, `X-Conversation-Id`) and the conversation id pattern; change `INGRESS_REFUSALS` to the table in spec §5.1: remove `not a sign-in token`, `scope not held` and `unknown tool`, add `invalid token`, `already exchanged` and `invalid conversation id`, keep `agent not declared`, `tenant claim missing`, `tenant claim ambiguous`, `exchange refused`, `throttled` and `upstream failure`; add `session` to `AuditLine` and `AUDIT_KEYS`; reword the file comment that names "the agent ingress" as a component |
| `src/shared/session.ts` (new) | the pure session id and user id derivation (R-16: length-prefixed fields, digest user id) and the conversation id check, with unit tests, shared by the interceptor and the integration test |
| `src/shared/exchange-client.ts`, `audit.ts`, `verify-token.ts`, `src/identity/exchange-identity.ts` | comment-only changes: reword the lines that say the agent ingress or the interceptor, and "the agent ingress authorizer" in `verify-token.ts` |
| `src/stub.ts`, `src/tool-gateway/*.ts`, `src/main.ts` | unchanged |
| `model/agent-ingress.smithy`, `model/__global.smithy` | the operation `InvokeAgent` is `POST /{agent}/invocations`; add an `@httpHeader("X-Conversation-Id")` member (pattern `^[A-Za-z0-9_-]{1,64}$`) to the input; remove the API Gateway traits (`@authorizers`, `@authorizer`, `@integration`, `@requestValidator`, `@httpApiKeyAuth`) and their Lambda authorizer wording; the errors keep their codes; reword the stage-throttle wording on `TooManyRequestsError`; the 401 comment changes from the Lambda authorizer to the gateway's own answer. The generated `src/smithy/` output is regenerated, not edited |
| `test/validation.test.ts` | remove the two `ingressThrottle` cases (lines 44 and 45) |
| `test/layered-token-exchange.cdk.test.ts` | rename the `agentIngressUrl` expectation; the five-client and five-secret counts stay; the stub log-group count stays until U-2 and U-3 replace the stubs |
| `.projenrc.ts` | the package description says "agent ingress, tool gateway" and stays true as a code description; the comment above the Lambda client dependency says the agent ingress invokes the demo agent: remove `@aws-sdk/client-lambda` if U-2 does not need it, and say whether the Runtime image build adds a dependency (decided in U-2) |
| `README.md` | unchanged (a placeholder) |

## 3. README plan

The README follows the template. Content that is specific to this sample:

- **How this differs from `agentic-runtime-isolation`.** That sample mints its
  own signed transaction token from an entitlement store and keeps its tools
  behind its own ingress; this sample uses Cognito as the issuer, carries the
  agent in `act` per hop, and keeps grants in Cognito scopes. A deployment
  whose grants do not fit scopes uses the other design. The two share no code.
- **What the cache does.** The tool interceptor's cache helps only repeated
  calls to one tool inside one agent call, because every call gets a new hop-1
  token; the agent interceptor caches the agent's token across calls.
- **Known limitations:** one audience (spec §2.4); no rate limit at the agent
  gateway; session flooding by one user; a user token with seconds left; an
  agent that returns its tokens; the failure mode of the agent gateway's
  interceptor; the control-plane residual (the resource policy closes the data
  plane only; a principal that can write or delete it or update the Runtime or
  its endpoint can reopen the path, T-34, accepted); direct invocation of the
  interceptors (a principal with `lambda:InvokeFunction` obtains tokens through
  them, no alarm is built, T-19, accepted); that the `sessionOperatorRole`
  identity policy requirement (`StopRuntimeSession` and nothing else on the
  Runtime) is documentation only, because the deployer supplies the role and
  the construct neither checks nor warns; the untested items of spec §8; a
  session lasts at most 8 hours and 15 minutes idle by default.
- **Hardening checklist:** keep the list of impersonation clients short,
  restrict the interceptor roles to their secrets by name and alarm on secret
  reads, restrict the resource-policy, Runtime-update and endpoint-update
  actions on the agent Runtimes to the deployment role (the resource policy
  closes the data plane only; any principal that can write or delete it or
  update the Runtime or its endpoint can reopen the path or swap the image, so
  that permission is as sensitive as reading the client secrets, T-34), give the
  session operator role an identity policy of `StopRuntimeSession` and nothing
  else on the Runtime, grant `lambda:InvokeFunction` on the two interceptors to
  the gateways only (and record Lambda data events if invocations must be
  alarmed), a per-tenant limit and a per-user session cap at the agent gateway,
  the agent token is a bearer, no header logging on either gateway, a real agent
  must not trust or return the two token headers, a response scrub.
- **Cost:** the Cognito request price with its date.
- **Prerequisites:** a `tenant-identity` `shared-pool` deployment of the
  sample's own in a Region that supports AgentCore Gateway with interceptors,
  AgentCore Runtime and Cognito token exchange, and what it needs (spec §6.4).

## 4. Tests and timing

Unit tests per unit as listed. The integration test is
`design/integration-test.outline.md`. Deploy and destroy times are design
inputs: a stack that takes 30 minutes to deploy or cannot be destroyed cleanly
is a finding, not a footnote, so every smoke deploy and the full run record
them next to the functional result. Measured so far, SDK-created and not
through CDK (spikes S-5 and S-6, 2026-12-08 and 2026-12-09):

| Item | Measured |
|---|---|
| Deploy of pool, interceptor, image, Runtime, gateway, target | about 235 s, of which the Runtime create is about 185 s |
| Runtime update with a new image | about 185 s each |
| Destroy | about 75 s, including a fixed 60 s pause for late log delivery, then about 5 minutes until the Runtime is gone |

The CDK deploy adds stack create time and the producer deployment; the first
number for the whole run comes from the U-2 smoke and the U-5 integration run.
A Runtime image change between two runs of a test needs a new conversation id,
because a running session keeps its container.

## 5. Scans and reviews

ProtoShield on the sample directory with `cdk.out/` present, and ASH after
synth; findings dispositioned in `threat-model.md`. Review loop with three
reviewers (correctness and tests, security, docs) on the diff only; the human
peer review is named before the pull request opens.

## 6. Root changes in the same pull request

`README.md`: Samples table row, section, Contents entry. `ARCHITECTURE.md`:
concept map entry (the identity and tools layers), parameter namespace
`/application-plane/shared/token-exchange/*`, and the samples it consumes
(`tenant-identity`). `docs/sample-standard.md` §2.2: a record may be named for
its title without a number and cited by link, as in this sample, and the status
list gains `Rejected` (the sample's rejected record uses it). Title everywhere
contains "agentic".
