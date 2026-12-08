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
| Agent ingress | API Gateway, Lambda | Exchange at the agent boundary |
| Agent | Lambda | Holds a hop-1 token and its actor token |
| Tool gateway | AgentCore Gateway | Gateway entry for tools |
| Tool-ingress interceptor | Lambda | Match the agent, exchange per tool |
| Tool | API Gateway HTTP API, Lambda | Tool-side checks |

Arrow labels, one to three words, in path order: `user token`, `hop-1, agent
token`, `hop-1, agent token`, `hop-1, agent token`, `one-scope token`. The
three arrows between the ingress and the interceptor carry the same pair
because each component forwards both tokens unchanged; the last arrow carries
the interceptor's output.

Shared components on a second row, fed by one bus: Identity provider (Cognito;
pill `Tenant claim on exchange`), Exchange secrets (Secrets Manager; pill
`Secrets outside code`), Audit log (CloudWatch Logs; pill `jti join`). The
vendor's setup path enters from the left of the second row.

Trust-zone frames (dashed): `Ingress trust zone` around the agent ingress,
`Agent trust zone` around the agent, `Tool trust zone` around the gateway,
interceptor and tool.

Data path sentence: a tenant user's token is swapped at the agent ingress for
a token with the agent's tool scopes, the agent calls the tool gateway with
it and its own actor token, the interceptor verifies the actor token and swaps
the first token for a one-scope token naming the agent, and the tool checks the
client, the tenant, the scope and the agent before answering.

### 1.2 Architecture diagram

Files: `diagrams/agentic-layered-token-exchange.drawio` and `.drawio.svg`. AWS
Architecture Icons, group frames for the account and the Region.

| Lane | Icons |
|---|---|
| Caller (left, outside) | tenant user |
| Account and Region frame | API Gateway (agent ingress), Lambda (authorizer), Lambda (ingress), Lambda (agent), AgentCore Gateway, Lambda (interceptor), API Gateway HTTP API, Lambda (tools) |
| Identity (below, consumed) | Cognito user pool with the pre token generation Lambda; frame labelled `consumed from tenant-identity` |
| Shared (below) | Secrets Manager, CloudWatch Logs, Systems Manager Parameter Store (one parameter) |

Arrows carry what moves: `access token`, `hop-1 token`, `hop-1 token + agent
token`, `hop-2 token`. Arrows to Cognito (the two exchanges and the agents'
client-credentials grants) go through one bus line so none crosses another.
Trust boundaries are frames: ingress, agent, tool.

Checks before presenting: no arrow crosses a caption, every arrow head has at
least a 30 px straight last segment, boxes sit on a grid, tenant colours are
not used (the diagram has no per-tenant components).

## 2. Build plan

Units run in order U-0 to U-6; U-2 and U-3 run in parallel after U-1, each in
its own git worktree and branch off the sample branch, merged back one after
the other. Each unit is one gated stage: code, unit tests, `npx projen build`
clean, a short summary. U-2 and U-3 each also finish with a smoke deploy and
destroy of their own mini stack on a throwaway pool (`scripts/spikes/throwaway.py`),
timed; the times go into the integration outline and `architecture.md`.

| Unit | Content | Needs | Done when |
|---|---|---|---|
| **U-0 Spikes** (done) | Two spikes on a throwaway pool in a non-production account that runs the `tenant-identity` trigger code unchanged (the shared fixture is read only), each a script in `scripts/spikes/` with its answer in the spec's §6.3 table. S-1: the trigger on `TokenGeneration_TokenExchange` writes `tenant_id`, and a scope granted to the user is held by the subject token in an exchange. S-2: what a `shared-pool` deployment needs added for the exchange (managed login domain version 2, resource server, clients), and removing it leaves the pool as found. S-3 (the audience of a re-exchange) is answered by the hop test the design rests on and is rechecked by integration step 8, so it is no spike. S-4 is a checkpoint inside U-3. | a test account | S-1 yes, S-2 answered; the demo and the integration test run on a pool of their own (ADR [consume-a-pool-and-add-the-exchange-resources-to-it](../adr/consume-a-pool-and-add-the-exchange-resources-to-it.md)) |
| **U-1 Scaffold, seams and identity wiring** | projen project from the newest sample (the sample's own `.gitignore` carries `__pycache__/`), `.projenrc.ts`, the Smithy model for the one operation `InvokeAgent` with the `StandardOperationVerb` validator (standard §4.2), construct `LayeredTokenExchange` props and validation, the two resource servers, four client kinds, secrets, managed login domain check. The seams the parallel units fill: one file per sub-construct under `src/agent-ingress/` and `src/tool-gateway/`, each with typed props and outputs and a stub body, the construct that wires them, the shared types (claims, refusal reasons, audit-line shape) in `src/shared/types.ts`, the Cognito exchange client in `src/shared/exchange-client.ts` (token-endpoint exchange and client-credentials request, Basic auth, throttle mapping) and the audit and log helper in `src/shared/audit.ts` (`process.stdout.write`, identifiers only). Unit tests for validation, the template, the exchange client and the audit helper | U-0 | build clean; synth fails with the named prop for each invalid input; the stub sub-constructs synth |
| **U-2 Agent ingress and demo agent** | `src/agent-ingress/` only: the Lambda authorizer (signature, `iss`, `exp`, `token_use`, sign-in client, no `act`, no `aud`), the ingress Lambda (tenant check, scope check, agent map, hop-1 exchange, agent-token cache, audit line), the stage throttle, the Smithy-generated handler wiring, the demo agent Lambda, roles | U-1; the owner's answer to open question Q-2 (who fetches the agent token) | unit tests for each status in specification §5.1 with a mocked Cognito client, including an exchanged token at the ingress and a token from a client outside `signInClientIds`; smoke deploy and destroy timed |
| **U-3 Tool gateway, interceptor and tools** | `src/tool-gateway/` only: AgentCore Gateway with the JWT authorizer, one target per tool with the target fallback client as its outbound credential, the interceptor (per-method handling, agent-token verification, tool map, agent match, cache, exchange, header strip, audit line, JSON-RPC refusals), tool Lambdas behind the HTTP API with the JWT authorizer and the tool-side checks (client, `act`, tenant, exactly one scope). Checkpoint S-4 with the sample's own interceptor and ingress: 30 calls with and without the caches, exchanges counted per invocation (ingress plus interceptor), and the token endpoint's rate, which sets the default of `ingressThrottle` | U-1 | unit tests for every refusal reason, for cache hit, miss and eviction, for a forged agent token with a warm cache, and for a hop-1 token sent straight to a tool; S-4 answered and recorded in the integration outline; smoke deploy and destroy timed |
| **U-4 Audit and observability** | Contributor Insights rules, optional per-tenant EMF, the saved Logs Insights join query, log retention and the log group ownership with a drain at delete (the audit helper exists from U-1) | U-2, U-3 | unit test: no token string in any captured line; the query text validated against sample lines |
| **U-5 Demo stack, scripts and integration test** | `src/main.ts` demo stack (the managed login domain on the producer's pool, the construct, the one published parameter), `scripts/demo.sh` with cleanup on exit, `test/integ.layered.ts`, the driver wrapper `scripts/integ.sh` and the steps of the outline | U-2, U-3, U-4 | `npx projen integ` green in one Region, teardown leaves nothing |
| **U-6 Docs, diagrams and review** | the two diagrams, README from the template (§3 below), `architecture.md` from the implemented state, `integration-test.md` from the outline, root `README.md` and `ARCHITECTURE.md` changes, threat model completed, spec §6.3 and §8 rewritten as if always so, `plan.md`, `open-questions.md` and the outline removed or converted, ProtoShield and ASH run, bar-raiser and spec-fidelity reviews | U-5 | definition of done in standard §9 ticked |

U-0 comes first because its two assumptions (S-1, S-2) decide how the demo
gets its pool. The owner answers Q-2 before U-2 starts, Q-1 before U-5 and
Q-5 before U-6.

## 3. README plan

The README follows the template. Content that is specific to this sample:

- **How this differs from `agentic-runtime-isolation`.** That sample mints its
  own signed transaction token from an entitlement store and keeps its tools
  behind its own ingress; this sample uses Cognito as the issuer, carries the
  agent in `act` per hop, and keeps grants in Cognito scopes. A deployment
  whose grants do not fit scopes uses the other design. The two share no code.
- **What the cache does.** The interceptor's cache helps only repeated calls to
  one tool inside one invocation, because every invocation gets a new hop-1
  token; the ingress caches the agent's token across invocations.
- **Known limitation: one audience.** Tools share the audience `tools` and
  differ by scope (spec §2.4).
- **Hardening checklist:** keep the list of impersonation clients short,
  restrict the ingress role to the secrets by name and alarm on secret reads,
  a per-tenant limit at the ingress, and the agent token is a bearer.
- **Cost:** the Cognito request price with its date.
- **Prerequisites:** a `tenant-identity` `shared-pool` deployment of the
  sample's own and what it needs (spec §6.4).

## 4. Scans and reviews

ProtoShield on the sample directory with `cdk.out/` present, and ASH after
synth; findings dispositioned in `threat-model.md`. Review loop with three
reviewers (correctness and tests, security, docs) on the diff only; the human
peer review is named before the pull request opens.

## 5. Root changes in the same pull request

`README.md`: Samples table row, section, Contents entry. `ARCHITECTURE.md`:
concept map entry (the identity and tools layers), parameter namespace
`/application-plane/shared/token-exchange/*`, and the samples it consumes
(`tenant-identity`). `docs/sample-standard.md` §2.2 and the ADR index rules: a
record may be named for its title without a number and cited by link, as in
this sample. Title everywhere contains "agentic".
