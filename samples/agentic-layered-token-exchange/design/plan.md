<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Plan: Agentic Layered Token Exchange

What is drawn, and how the build is split. Written before the code; the units
are the build order.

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
| Agent | Lambda | Holds a narrowed token only |
| Tool gateway | AgentCore Gateway | Gateway entry for tools |
| Tool-ingress interceptor | Lambda | Match the agent, exchange per tool |
| Tool | API Gateway HTTP API, Lambda | Tool-side checks |

Arrow labels, one to three words: `user token`, `agent token`, `agent token,
header`, `one scope`, `one scope`.

Shared components on a second row, fed by one bus: Identity provider (Cognito;
pill `Tenant claim on exchange`), Exchange secrets (Secrets Manager; pill
`Secrets outside code`), Audit log (CloudWatch Logs; pill `jti join`). The
vendor's setup path enters from the left of the second row.

Trust-zone frames (dashed): `Ingress trust zone` around the agent ingress,
`Agent trust zone` around the agent, `Tool trust zone` around the gateway,
interceptor and tool.

Data path sentence: a tenant user's token is swapped at the agent ingress for
a token with the agent's tool scopes, the agent calls the tool gateway with
it, the interceptor swaps it for a one-scope token naming the agent, and the
tool checks the tenant, the scope and the agent before answering.

### 1.2 Architecture diagram

Files: `diagrams/agentic-layered-token-exchange.drawio` and `.drawio.svg`. AWS
Architecture Icons, group frames for the account and the Region.

| Lane | Icons |
|---|---|
| Caller (left, outside) | tenant user |
| Account and Region frame | API Gateway (agent ingress), Lambda (ingress), Lambda (agent), AgentCore Gateway, Lambda (interceptor), API Gateway HTTP API, Lambda (tools) |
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

Units run in order U-0 to U-6; U-2 and U-3 run in parallel after U-1. Each unit
is one gated stage: code, unit tests, `npx projen build` clean, a short summary.

| Unit | Content | Needs | Done when |
|---|---|---|---|
| **U-0 Spikes** | Two spikes on a throwaway pool in a non-production account that runs the `tenant-identity` trigger code unchanged (the shared fixture is read only), each a script in `scripts/spikes/` with its answer in the spec's §6.3 table. S-1: the trigger on `TokenGeneration_TokenExchange` writes `tenant_id`, and a scope granted to the user is held by the subject token in an exchange. S-2: what a `shared-pool` deployment needs added for the exchange (managed login domain version 2, resource server, clients), and removing it leaves the pool as found. The audience of a re-exchange is a spec §6.3 row checked by the integration test; the exchange count and rate with and without the cache are measured in U-3 with the sample's own interceptor. | a test account | each spike answered yes or no; a no on S-1 triggers the exit in ADR `consume-a-pool-and-add-the-exchange-resources-to-it` |
| **U-1 Scaffold and identity wiring** | projen project from the newest sample, `.projenrc.ts`, Smithy none (no model; the ingress API is two routes, so no API model), construct `LayeredTokenExchange` props and validation, resource server, three client kinds, secrets, managed login domain check, unit tests for validation and the template | U-0 | build clean; synth fails with the named prop for each invalid input |
| **U-2 Agent ingress and demo agent** | API Gateway REST API with a Cognito authorizer, the ingress Lambda (tenant check, scope check, agent map, hop-1 exchange, agent token, audit line), the demo agent Lambda, roles | U-1 | unit tests for each status in specification §5.1 with a mocked Cognito client |
| **U-3 Tool gateway, interceptor and tools** | AgentCore Gateway with the JWT authorizer, one target per tool, the interceptor (tool map, agent match, exchange, cache, header strip, audit line, JSON-RPC refusals), tool Lambdas behind the HTTP API with the JWT authorizer and tool-side checks | U-1 | unit tests for every refusal reason and for cache hit, miss and eviction |
| **U-4 Audit and observability** | structured log helper (`process.stdout.write`), Contributor Insights rules, optional per-tenant EMF, the saved Logs Insights join query, log retention and the log group ownership with a drain at delete | U-2, U-3 | unit test: no token string in any captured line; the query text validated against sample lines |
| **U-5 Demo stack, scripts and integration test** | `src/main.ts` demo stack (consumes the shared pool by its parameters, publishes the one parameter), `scripts/demo.sh` with cleanup on exit, `test/integ.layered.ts` and the steps of the outline | U-2, U-3, U-4 | `npx projen integ` green in one Region, teardown leaves nothing |
| **U-6 Docs, diagrams and review** | the two diagrams, README from the template, `architecture.md` from the implemented state, `integration-test.md`, root `README.md` and `ARCHITECTURE.md` changes, threat model completed, ProtoShield and ASH run, bar-raiser and spec-fidelity reviews | U-5 | definition of done in standard §9 ticked |

U-0 comes first because two of the design's assumptions (S-1, S-2) decide
whether the demo uses the shared pool or its own.

## 3. Scans and reviews

ProtoShield on the sample directory with `cdk.out/` present, and ASH after
synth; findings dispositioned in `threat-model.md`. Review loop with three
reviewers (correctness and tests, security, docs) on the diff only; the human
peer review is named before the pull request opens.

## 4. Root changes in the same pull request

`README.md`: Samples table row, section, Contents entry. `ARCHITECTURE.md`:
concept map entry (the identity and tools layers), parameter namespace
`/application-plane/shared/token-exchange/*`, and the samples it consumes
(`tenant-identity`). Title everywhere contains "agentic".
