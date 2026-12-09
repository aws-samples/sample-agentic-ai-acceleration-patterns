<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Plan: Agentic Layered Token Exchange

What is drawn, and how the build is split. Written before the code; the units
are the build order. This file, `open-questions.md` and
`integration-test.outline.md` are removed or converted in U-6.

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
| Agent-ingress interceptor | Lambda | Exchange at the agent boundary, derive the session |
| Agent | AgentCore Runtime | Holds a hop-1 token and its actor token for one call |
| Tool gateway | AgentCore Gateway | Gateway entry for tools |
| Tool-ingress interceptor | Lambda | Match the agent, exchange per tool |
| Tool | API Gateway HTTP API, Lambda | Tool-side checks |

Arrow labels, one to three words, in path order: `user token` (user to agent
gateway), `user token` (gateway to its interceptor, drawn as a short two-way
link to a box under the gateway), `hop-1, agent token` (gateway to the agent,
the link labelled `IAM only`), `hop-1, agent token` (agent to tool gateway),
`one-scope token` (tool gateway to tool). The tool gateway's own interceptor
link is drawn like the agent gateway's. The agent-ingress interceptor's
rewritten request carries the hop-1 token, the agent token, a session id and a
user id; the label names the two tokens only.

Shared components on a second row, fed by one bus: Identity provider (Cognito;
pill `Tenant claim on exchange`), Exchange secrets (Secrets Manager; pill
`Secrets outside code`), Audit log (CloudWatch Logs; pill `jti join`). The
vendor's setup path enters from the left of the second row.

Trust-zone frames (dashed): `Ingress trust zone` around the agent gateway and
its interceptor, `Agent trust zone` around the agent, `Tool trust zone` around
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
| Account and Region frame | AgentCore Gateway (agent door), Lambda (agent-ingress interceptor), AgentCore Runtime (agent), AgentCore Gateway (tools), Lambda (tool-ingress interceptor), API Gateway HTTP API, Lambda (tools) |
| Identity (below, consumed) | Cognito user pool with the pre token generation Lambda; frame labelled `consumed from tenant-identity` |
| Shared (below) | Secrets Manager, CloudWatch Logs, Systems Manager Parameter Store (one parameter) |

Arrows carry what moves: `access token`, `hop-1 token + agent token`, `hop-1
token + agent token` (agent to tool gateway), `hop-2 token`. The gateway role
and the Runtime's resource policy are drawn as a lock on the link from the
agent gateway to the Runtime. Arrows to Cognito (the two exchanges and the
agents' client-credentials grants) go through one bus line so none crosses
another. Trust boundaries are frames: ingress, agent, tool.

Checks before presenting: no arrow crosses a caption, every arrow head has at
least a 30 px straight last segment, boxes sit on a grid, tenant colours are
not used (the diagram has no per-tenant components).

## 2. Build plan

Units run in order U-0 to U-6; U-2 and U-3 run in parallel after U-1b, each in
its own git worktree and branch off the sample branch, merged back one after
the other. Each unit is one gated stage: code, unit tests, `npx projen build`
clean, a short summary. U-2 and U-3 each also finish with a smoke deploy and
destroy of their own mini stack, timed; the times go into the integration
outline and `architecture.md`. The smoke deploys run on the real producer
deployment in the chosen Region (open-questions Q-1), not on a stand-in pool,
because the stand-in of the first two spikes tested Cognito behaviour with the
trigger code and not the producer's deploy path. Two parallel smoke deploys
use two pools, because the resource server identifiers `tools` and `agent` are
fixed per pool.

| Unit | Content | Needs | Done when |
|---|---|---|---|
| **U-0 Spikes** (done) | Spikes S-1 and S-2 on a throwaway pool in a non-production account that runs the `tenant-identity` trigger code unchanged (the shared fixture is read only), each a script in `scripts/spikes/` with its answer in the spec's §6.3 table. S-1: the trigger on `TokenGeneration_TokenExchange` writes `tenant_id`, and a scope granted to the user is held by the subject token in an exchange. S-2: what a `shared-pool` deployment needs added for the exchange (managed login domain version 2, resource server, clients), and removing it leaves the pool as found. S-3 (the audience of a re-exchange) is answered by the hop test the design rests on and is rechecked by integration step 8, so it is no spike. S-4 is a checkpoint inside U-3. S-5 and S-6 (2026-12-08 and 2026-12-09, SDK-created, not through CDK) tested the agent door: a gateway with a Runtime target and a request interceptor, then IAM outbound auth with a gateway-only resource policy and per-user sessions. Their answers are in spec §6.3 and the ADRs. | a test account | S-1 yes, S-2, S-5 and S-6 answered; the demo and the integration test run on a pool of their own (ADR [consume-a-pool-and-add-the-exchange-resources-to-it](../adr/consume-a-pool-and-add-the-exchange-resources-to-it.md)) |
| **U-1 Scaffold, seams and identity wiring** (done, commits 9bbc8da and df9f47a) | projen project, the Smithy model for `InvokeAgent` with the `StandardOperationVerb` validator (standard §4.2), construct `LayeredTokenExchange` props and validation, the two resource servers, four client kinds, secrets, the seams (one file per sub-construct under `src/agent-ingress/` and `src/tool-gateway/`, typed props and outputs, stub bodies), the shared helpers `src/shared/types.ts`, `exchange-client.ts`, `audit.ts` and the shared token verifier `src/shared/verify-token.ts` with its tests. Built for the API Gateway ingress; section 2.1 lists what changes. | U-0 | build clean (as committed) |
| **U-1b Rework of U-1** | The files in section 2.1, nothing else. | U-1, spec | build clean; synth fails with the named prop for each invalid input; `ingressThrottle` is gone from props, validation and tests; the new helpers have unit tests |
| **U-2 Agent gateway, agent-ingress interceptor and demo agent** | `src/agent-ingress/` only. **CDK risk first.** Nothing has been deployed through CDK or CloudFormation: S-5 and S-6 used the SDK. The resource types exist in the pinned CDK version (L1 classes for the gateway, the gateway target, the Runtime, the Runtime endpoint and the resource policy), and the CloudFormation reference lists the needed properties, but no template has been deployed. The known trap is a circular reference: the gateway role's trust names the gateway ARN, the Runtime's resource policy names the gateway role, and the gateway needs the role to exist. The first task of U-2 is a timed smoke deploy of the shell alone (role, gateway with the authorizer, one Runtime with a placeholder image, resource policy, one target), solving the circle in one template (open-questions Q-11); the two ways to try are an account condition plus a fixed gateway-name pattern in the trust, and a second pass that tightens the trust to the exact ARN. The same smoke checks the interceptor's input and output property names (`inputConfiguration`), the arm64 image build step in CDK, the target-name rule (Q-10), plain header names (Q-9), and `StopRuntimeSession`, `GetAgentCard` and the endpoint policy against the deny policy (Q-12). Then: the agent gateway, the agent-ingress interceptor (R-14, R-16: verify, kind, tenant, agent, agent-token cache, exchange, header rewrite, audit line), the Runtime per agent with the resource policy, header allowlist and gateway role (R-8, R-15), the demo agent container (linux/arm64, COPY-only build), roles. The interceptor event is the `http` shape. | U-1b; open-questions Q-1 (Region) and Q-11 | unit tests for each status in specification §5.1 with a mocked Cognito client: an exchanged token at the agent door (`already exchanged`), a token from a client outside `signInClientIds`, an undeclared agent, a client-sent session id, user id and token headers (all dropped), the same names in other letter case, a missing tenant claim, an expired token, the session id derivation for fixed inputs, an agent token with less than the cutoff left (a fresh one is requested); smoke deploy and destroy timed, with the time of the Runtime create and the 5 minutes until it is gone |
| **U-3 Tool gateway, interceptor and tools** | `src/tool-gateway/` only: AgentCore Gateway with the JWT authorizer, one target per tool with the target fallback client as its outbound credential, the tool-ingress interceptor (per-method handling, agent-token verification, tool map, agent match, cache, exchange, header strip, audit line, JSON-RPC refusals; its Lambda permission allows the tool gateway only), tool Lambdas behind the HTTP API with the JWT authorizer and the tool-side checks (client, `act`, tenant, exactly one scope). Checkpoint S-4 with the sample's own interceptors: 30 calls with and without the caches, exchanges counted per call (agent ingress plus tool ingress), and the token endpoint's rate | U-1b | unit tests for every refusal reason, for cache hit, miss and eviction, for a forged agent token with a warm cache, for an expired agent token with a warm cache, for a valid agent token of an undeclared client (the fallback client's token, a sign-in token) in `x-agent-token`, for a hop-1 token sent straight to a tool, and for a hop-2 token, a sign-in token and an agent token presented at the tool gateway (all refused at its authorizer); S-4 answered and recorded in the integration outline; smoke deploy and destroy timed |
| **U-4 Audit and observability** | Contributor Insights rules, optional per-tenant EMF, the saved Logs Insights join query, log retention and the log group ownership with a drain at delete (the audit helper exists from U-1), the alarm on `GetSecretValue` by any principal other than the two interceptor roles (threat T-19) and the runbook rows for it, a cost alarm | U-2, U-3 | unit test: no token string in any captured line; the query text validated against sample lines; the alarm and the runbook rows exist in the template and in `docs` |
| **U-5 Demo stack, scripts and integration test** | `src/main.ts` demo stack (the managed login domain on the producer's pool, the construct, the one published parameter), `scripts/demo.sh` with cleanup on exit, `test/integ.layered.ts`, the driver wrapper `scripts/integ.sh` in phases (outline, "Driver wrapper") and the steps of the outline | U-2, U-3, U-4 | `npx projen integ` green in one Region, teardown leaves nothing |
| **U-6 Docs, diagrams and review** | the two diagrams, README from the template (§3 below), `architecture.md` from the implemented state, `integration-test.md` from the outline, root `README.md` and `ARCHITECTURE.md` changes, threat model completed (T-24 and T-27 closed or kept as stated limits), every working-note or forward phrase rewritten as if always so: spec §6.3 and §8, the spec's "checkpoint S-4" and "not measured" wording, the ADR status lines (Proposed to Accepted) and the ADR text that cites open questions or checkpoints, the threat model intro and "To complete", the outline, this plan; `scripts/spikes/` and the spec text that points to it removed; `plan.md`, `open-questions.md` and the outline removed or converted; ProtoShield and ASH run; bar-raiser and spec-fidelity reviews | U-5 | definition of done in standard §9 ticked |

Open-questions Q-1 (Region) and Q-11 (the circle) are answered before U-2
starts, Q-5 before U-6. Q-3, Q-6, Q-7, Q-9 and Q-10 are taken as recommended
unless the owner says otherwise before the named unit.

### 2.1 What the committed U-1 code must change (U-1b)

Under `samples/agentic-layered-token-exchange/`. Nothing in this list is edited
by this change; the files below are the work of U-1b.

**Does the committed code contain the shared token verifier?** Yes.
`src/shared/verify-token.ts` (class `TokenVerifier`) is in commit 9bbc8da with
`test/shared/verify-token.test.ts`: RS256 only, key by `kid` from the pool's
key set with one rate-limited refresh, fail closed when the key fetch fails,
`iss`, `token_use`, `exp` and `nbf` with bounded skew. It checks nothing about
client, audience, `act` or tenant. The agent-ingress interceptor (U-2) and the
tool-ingress interceptor (U-3) import it; its header comment names "the
agent-ingress authorizer (U-2)", which becomes "interceptor".

| File | Change |
|---|---|
| `src/props.ts` | remove `IngressThrottle`, `LayeredTokenExchangeProps.ingressThrottle`, `ResolvedConfig.ingressThrottle` and `DEFAULT_INGRESS_THROTTLE`; reword the `signInClientIds` and `accessTokenValidity` comments (the gateway's `allowedClients`; a call is bounded by the agent token's life); reword the `tokenCacheCutoffSeconds` comment (it also gates handing on a cached agent token) |
| `src/validation.ts` | remove the `ingressThrottle` block; add a check that an agent name is a valid target name once Q-10 is answered |
| `src/index.ts` | stop exporting `IngressThrottle` |
| `src/layered-token-exchange.ts` | rename the output `agentIngressUrl` to `agentGatewayUrl`; reword the class comment; the wiring order stays (identity, tool side, agent side) but the agent side now yields a gateway URL and a Runtime per agent; pass the tool gateway URL to the demo agent as an environment value |
| `src/agent-ingress/agent-ingress.ts` | replace the stub comment and the props: the sub-constructs become an agent gateway, the agent-ingress interceptor and the demo agents (new files `agent-gateway.ts`, `agent-interceptor.ts`, `demo-agent.ts`, and the container source folder `agent-runtime/`); the public members become `url` (gateway), `auditLogGroupNames` and the Runtime ARNs the tests need |
| `src/shared/types.ts` | add the header names (the two custom token headers, the session id and user id headers, `X-Conversation-Id`) as constants; replace the `INGRESS_REFUSALS` entries that were the authorizer's (`not a sign-in token`) with `already exchanged`, and keep the others; reword the file comment that names "the agent ingress" as a component |
| `src/shared/session.ts` (new) | the pure session id and user id derivation (R-16) with unit tests, shared by the interceptor and the integration test |
| `src/shared/exchange-client.ts` | no change in substance; reword the comment that says the agent ingress and the interceptor use the exchange |
| `src/shared/audit.ts`, `src/shared/verify-token.ts` | no change in substance (comment only, as above) |
| `src/identity/exchange-identity.ts` | no change in substance; the agent-ingress and agent clients are read by the interceptor now, which only the grants in U-2 reflect. Reword the comments that say "agent ingress" where they mean the Lambda |
| `src/stub.ts`, `src/tool-gateway/*.ts`, `src/main.ts` | unchanged |
| `model/agent-ingress.smithy`, `model/__global.smithy` | the operation `InvokeAgent` is `POST /{agent}/invocations`; remove the API Gateway traits (`@authorizers`, `@authorizer`, `@integration`, `@requestValidator`, `@httpApiKeyAuth`) and their Lambda authorizer wording; the errors keep their codes; reword the stage-throttle wording on `TooManyRequestsError`; the 401 comment changes from the Lambda authorizer to the gateway's own answer. The generated `src/smithy/` output is regenerated, not edited |
| `test/validation.test.ts` | remove the two `ingressThrottle` cases (lines 44 and 45) |
| `test/layered-token-exchange.cdk.test.ts` | rename the `agentIngressUrl` expectation; the five-client and five-secret counts stay; the stub log-group count stays until U-2 and U-3 replace the stubs |
| `.projenrc.ts` | the package description says "agent ingress, tool gateway" and stays true; the comment above the Lambda client dependency says the agent ingress invokes the demo agent: remove `@aws-sdk/client-lambda` if U-2 does not need it, and say whether the Runtime image build adds a dependency (decided in U-2) |
| `README.md` | unchanged (a placeholder) |

## 3. README plan

The README follows the template. Content that is specific to this sample:

- **How this differs from `agentic-runtime-isolation`.** That sample mints its
  own signed transaction token from an entitlement store and keeps its tools
  behind its own ingress; this sample uses Cognito as the issuer, carries the
  agent in `act` per hop, and keeps grants in Cognito scopes. A deployment
  whose grants do not fit scopes uses the other design. The two share no code.
- **What the cache does.** The tool-ingress cache helps only repeated calls to
  one tool inside one agent call, because every call gets a new hop-1 token;
  the agent-ingress interceptor caches the agent's token across calls.
- **Known limitations:** one audience (spec §2.4); no door-level rate limit;
  the deny policy covers the two invoke actions only, so `StopRuntimeSession`
  and `GetAgentCard` are open until tested (threat T-27); a session lasts at
  most 8 hours and 15 minutes idle.
- **Hardening checklist:** keep the list of impersonation clients short,
  restrict the interceptor roles to their secrets by name and alarm on secret
  reads, a per-tenant limit at the door, the agent token is a bearer, no header
  logging on either gateway.
- **Cost:** the Cognito request price with its date.
- **Prerequisites:** a `tenant-identity` `shared-pool` deployment of the
  sample's own in a Region that supports AgentCore Gateway with interceptors,
  AgentCore Runtime and Cognito token exchange, and what it needs (spec §6.4).

## 4. Tests and timing

Unit tests per unit as listed. The integration test is
`design/integration-test.outline.md`. Deploy and destroy times are design
inputs: a stack that takes 30 minutes to deploy or cannot be destroyed cleanly
is a finding, not a footnote, so every smoke deploy and the full run record
them next to the functional result. Measured so
far, SDK-created and not through CDK (spikes S-5 and S-6, 2026-12-08 and
2026-12-09):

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
(`tenant-identity`). `docs/sample-standard.md` §2.2 and the ADR index rules: a
record may be named for its title without a number and cited by link, as in
this sample. Title everywhere contains "agentic".
