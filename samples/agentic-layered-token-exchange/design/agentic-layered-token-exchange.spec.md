<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Specification: Agentic Layered Token Exchange

A multi-tenant agentic application on one Amazon Cognito user pool. A tenant
user's token is swapped at each isolation boundary for a narrower one, so the
agent never holds the user's full token and every tool receives a token that
names the user, the tenant, the agent and exactly one scope.

Parts of this document are high level (§1 and §2) and parts are low level (§3
onward). A reader who wants the pattern reads §1 and §2; a reader who builds
or reviews it reads the rest.

## 1. Problem statement

### 1.1 What the sample demonstrates

A tenant user calls an agent. The agent calls tools. Three questions have to
be answerable at every call, from the token the receiver holds:

1. Which tenant is this for?
2. Is the caller the user, or an agent acting for the user, and which agent?
3. What may the caller do here?

The sample answers them with OAuth 2.0 token exchange (RFC 8693) on Amazon
Cognito, applied at each isolation boundary:

| Boundary | Receives | Exchanges it for | Held afterwards by |
|---|---|---|---|
| Agent ingress | the tenant user's access token | a token with audience `tools` and the scopes of the tools this agent needs, naming the agent in `act` | the agent |
| Tool ingress, one per tool call | the agent's token | a token with audience `tools`, exactly one scope, naming the agent in `act` | the tool |

The agent never holds the user's token. A tool never holds more than one
scope. Cognito lets scopes narrow at every hop and does not let the audience
change after the first exchange, so every tool shares the audience `tools` and
differs by scope (ADR `share-one-audience-and-give-each-tool-a-scope`).

The sample also shows the audit trail that makes the chain useful: the user
(`sub`), the tenant (`tenant_id`), the agent (`act.client_id`) and the token
identifiers (`jti`) at every hop, joined across the hops so one tool call
traces back to the user's sign-in.

### 1.2 Deployment model

Pool. One user pool, one agent ingress, one tools gateway and one set of tools
serve every tenant. The tenant is a claim, not a deployment. The construct
takes the user pool as a prop and creates none of the pool's users or tenants.

### 1.3 What this sample is NOT

- **Not an identity provider.** The pool, its tenants and its users come from
  the consumer. The demo takes them from `tenant-identity` (§6.4).
- **Not an agent runtime.** The demo agent is a deterministic function that
  calls tools; it makes no model call. Running a model-driven agent on AgentCore
  Runtime is `agentic-runtime-isolation`'s subject.
- **Not an entitlement system.** Which agent may use which tool is a static
  declaration at deploy time (`agents` prop). Per-tenant and per-user
  entitlements, with a vendor-owned grant store and a minted transaction token,
  are `agentic-runtime-isolation`'s design, and that sample keeps its own token
  rather than using Cognito token exchange (its ADR-0051). This sample is the
  Cognito-native alternative for deployments whose grants fit in Cognito scopes.
- **Not data-layer isolation.** Tools in the demo read synthetic in-memory
  data and check the tenant claim in code. Tenant-scoped credentials for data
  stores are covered by the other data-layer samples.
- **Not a tool-per-audience design.** A deployment where each tool is its own
  MCP server and must refuse any token not issued for it needs one exchange per
  tool from the user's token. §2.4 describes the variant and the sample does
  not build it.
- **Not a replacement for tool-side checks.** Each tool still checks `aud`,
  the tenant, the scope and `act` itself (P-6).

## 2. Guiding principles and high-level shape

### 2.1 Principles

**P-1. No component holds more than it needs.** The user's token stays at the
agent ingress. The agent holds a token with the scopes of its tools. A tool
receives one scope.

*Rules in:* an exchange at every boundary the token crosses. *Rules out:* the
agent presenting the user's token to a tool, and the agent exchanging its own
token for itself, because that requires it to hold the user's full token first.

**P-2. Scopes narrow at every hop; the audience is chosen once.** The first
exchange, from the user's token, picks the audience. Later exchanges keep it
and can only keep or reduce scopes. The design never depends on changing the
audience after the first hop.

*Rules in:* one shared audience for all tools. *Rules out:* per-tool audience
through a chain of exchanges.

**P-3. Every issued token names the tenant, once.** The pre token generation
trigger writes `tenant_id` on sign-in and again on every exchange. Every
receiver refuses a token with no tenant claim or more than one.

**P-4. Every issued token names the agent that holds it.** Both exchanging
clients are delegation-only, so Cognito refuses an exchange with no actor token
and every issued token carries `act`. The tool-ingress interceptor additionally
checks that the agent presenting the token is the agent the token was issued to,
because Cognito does not (ADR `match-the-agent-before-exchanging`).

**P-5. Fail closed, at each ingress.** A missing token, a missing or
mismatched agent, a refused exchange, an unknown tool or a throttled exchange
returns an error to the caller and never reaches the next component.

**P-6. A receiver trusts its own checks, not the sender's.** The tool checks
signature and expiry (authorizer), `token_use`, `aud`, one tenant claim, the
scope for the operation and `act`. The interceptor does not replace these.

**P-7. Every hop leaves one audit line with both token identifiers.** The line
records the `jti` of the token received and the `jti` of the token issued,
never the token. Joining lines on `jti` follows a tool call back to the sign-in.

**P-8. The exchange is rate-limited by Cognito, so the sample caches.**
`GetDerivedToken` sustains roughly 10 to 14 requests per second per pool and
refuses further calls with `TooManyRequestsException`. An exchange per tool call
would cap the whole tool-call rate, so tool-ingress tokens are cached per
user, agent and scope for the token's lifetime (ADR
`cache-exchanged-tokens-per-user-agent-and-scope`).

### 2.2 Components

The components diagram (README, §3.1 of the standard) shows these boxes. Each
carries one pattern.

| Component | Runs on | Pattern |
|---|---|---|
| Identity provider | Cognito user pool, pre token generation trigger | Tenant claim on every exchange |
| Agent ingress | API Gateway, Lambda | Exchange at the agent boundary |
| Agent | Lambda | Holds a narrowed token only |
| Tool gateway | AgentCore Gateway | Gateway entry for tools |
| Tool-ingress interceptor | Lambda, gateway REQUEST interceptor | Exchange per tool, match the agent |
| Tools | API Gateway HTTP API (JWT authorizer), Lambda | Tool-side checks |
| Exchange secrets | Secrets Manager | Client secrets outside code |
| Audit log | CloudWatch Logs | `jti` join |

Trust zones: the **ingress zone** (identity provider, agent ingress, exchange
secrets) holds the user's token and the exchanging client secrets; the **agent
zone** (agent) holds only the narrowed token; the **tool zone** (gateway,
interceptor, tools) holds one-scope tokens. The interceptor sits on the
boundary: it receives a narrowed token and holds the tool-ingress client secret.

### 2.3 Request path

1. The tenant user signs in to the pool and calls the agent ingress with the
   access token.
2. The ingress authorizer validates it. The ingress Lambda checks the tenant
   claim, picks the agent from the path, and exchanges the token: audience
   `tools`, the agent's declared scopes, actor token the agent's own
   client-credentials token. It logs one audit line (`jti` J0 to J1).
3. The ingress invokes the agent with the hop-1 token (J1) and the agent's own
   token. The user's token is not passed on.
4. The agent calls the tool gateway with `Authorization: Bearer <J1>` and
   `x-agent-token: <agent token>`. The gateway's JWT authorizer validates J1.
5. The interceptor maps the tool name to its scope, compares the agent token's
   `client_id` with the inbound `act.client_id`, and exchanges J1 for a token with
   that one scope and the agent token as actor (J2). It logs one audit line
   (J1 to J2), removes `x-agent-token`, and returns J2 as `Authorization`.
6. The gateway calls the tool. The tool runs its checks (P-6), answers and
   logs one audit line (J2).

### 2.4 Variant not built: audience per tool

When each tool is its own MCP server, the MCP authorization specification
requires the server to refuse tokens not issued for it. The agent ingress then
exchanges once per tool, each time from the user's token, naming that tool's
audience; the agent holds one token per tool. This costs one exchange per tool at
the agent ingress, fixes the tool set at the first hop, and cannot be refined
later. The sample's constructs take the audience as a prop so a consumer can run
this variant, and the sample states the limit of the shared audience as a
Known limitation in the README.

## 3. System shape

### 3.1 Components in detail

| Id | Component | Detail |
|---|---|---|
| R-1 | **User pool** (consumed) | Essentials or Plus feature plan, managed login domain version 2, pre token generation trigger at event version 2. Cognito token exchange needs the feature plan and the managed login domain. |
| R-2 | **Resource server `tools`** | One scope per tool, each uniquely named: `tools/reports.read`, `tools/billing.read`. Created by the construct on the consumed pool. |
| R-3 | **Agent client** | One per agent. Client-credentials flow, with a secret, allowed scopes none of the tool scopes. Its token is the actor token and the `x-agent-token`. |
| R-4 | **Agent-ingress client** | One per deployment. Client secret, `ALLOW_TOKEN_EXCHANGE_DELEGATION` only, OAuth flows and allowed scopes set to all declared tool scopes. |
| R-5 | **Tool-ingress client** | One per deployment. Same flags as R-4. Its client id is the `client_id` of every tool token. |
| R-6 | **Pre token generation trigger** (consumed) | Writes `tenant_id` from the user's attributes at sign-in and on `TokenGeneration_TokenExchange`. Cognito ignores scopes a trigger adds on exchange. |
| R-7 | **Agent ingress** | API Gateway REST API with a Cognito authorizer, one route `POST /agents/{agent}/invoke`, one Lambda. The Lambda role reads the agent-ingress secret and the agent client secrets. |
| R-8 | **Demo agent** | One Lambda per declared agent. Role: invoke the tool gateway only. No Cognito, Secrets Manager or data permission. |
| R-9 | **Tool gateway** | AgentCore Gateway, custom JWT authorizer (issuer, allowed client = the agent-ingress client, allowed audience `tools`), one REQUEST interceptor with `passRequestHeaders` on, one target per tool. |
| R-10 | **Interceptor** | Lambda. Reads the tool-ingress secret from Secrets Manager. Holds an in-memory token cache (ADR `cache-exchanged-tokens-per-user-agent-and-scope`). |
| R-11 | **Tools** | One Lambda per tool behind an API Gateway HTTP API with a JWT authorizer (issuer, audience `tools`). Synthetic per-tenant data held in the function. |
| R-12 | **Audit log** | One log group per component, structured JSON, retention set. A saved Logs Insights query joins the lines on `jti`. |

### 3.2 Caller and identity model

| Caller | Credential | Checked by | Result |
|---|---|---|---|
| Tenant user to agent ingress | pool access token | Cognito authorizer, then the Lambda (tenant claim, scopes) | agent invoked, or 401, 403 |
| Agent ingress to Cognito | agent-ingress client secret (Basic) | Cognito | hop-1 token, or refusal |
| Agent to tool gateway | hop-1 token (`Authorization`), agent token (`x-agent-token`) | gateway JWT authorizer, then the interceptor | tool called, or JSON-RPC error |
| Interceptor to Cognito | tool-ingress client secret (Basic) | Cognito | hop-2 token, or refusal |
| Gateway to tool | hop-2 token in `Authorization` | HTTP API JWT authorizer, then the tool | answer, or 401, 403 |

A tool sees exactly one of three audit shapes for a call: the user directly
(no `act`; refused by the demo tools because every demo call comes from an
agent), an agent for the user (`act.client_id` set), or, with the gateway's
built-in exchange, the gateway's client (ADR `run-the-tool-ingress-exchange-in-a-gateway-interceptor`;
the sample does not build it).

### 3.3 Deployment inputs (construct props)

| Prop | Required | Meaning |
|---|---|---|
| `userPool` | yes | the consumed pool (id, issuer URL, managed login domain). Must be on the Essentials or Plus plan with the pre token generation trigger writing `tenant_id` on exchange; validated at synth where the pool is a construct, documented where it is an import |
| `tenantClaim` | no, default `tenant_id` | the claim every receiver reads |
| `audience` | no, default `tools` | the shared audience (resource server identifier) |
| `tools` | yes | list of `{ name, scope, target }`: the tool name as the gateway lists it, its scope name (unique within the deployment), and the target (a Lambda function) |
| `agents` | yes | list of `{ name, tools }`: the tools each agent may use, which become its hop-1 scopes |
| `accessTokenValidity` | no, default 5 minutes | validity of both exchanging clients' access tokens; the issued token lives until the earlier of the subject's expiry and this |
| `tokenCache` | no, default on | the interceptor's cache (P-8) |
| `perTenantMetrics` | no, default off | per-tenant CloudWatch metrics (ADR `make-per-tenant-metrics-opt-in`) |

Validation at synth names the prop: a tool scope shared by two tools, an agent
naming an unknown tool, an empty `tools` or `agents`, a `userPool` without a
managed login domain, an `accessTokenValidity` outside 5 minutes to 1 hour.

## 4. Data model

The sample owns no table. What it holds:

| Item | Where | Content |
|---|---|---|
| Agent map | agent-ingress Lambda environment | agent name to agent client id and declared scopes |
| Tool map | interceptor Lambda environment | tool name to scope |
| Token cache | interceptor memory | key `(inbound jti, agent client id, scope)`, value the issued token and its `exp`; bounded at 256 entries, oldest evicted first, entries dropped one minute before `exp` |
| Client secrets | Secrets Manager | three secret kinds (R-3, R-4, R-5), one JSON value each, DESTROY removal policy |
| Synthetic data | tool Lambda code | reports and billing lines for tenants `A` and `B` |

The cache lives in one Lambda execution environment, so a cold start or a second
concurrent environment makes its own exchange (shortcut: a shared cache is not
built; upgrade to a DynamoDB or ElastiCache cache when the exchange rate nears
the pool's limit across environments).

## 5. API surface

### 5.1 Agent ingress

`POST /agents/{agent}/invoke`, request `{ "calls": [ { "tool": "<name>", "arguments": { ... } } ] }`.

| Status | Meaning |
|---|---|
| 200 | `{ "results": [ { "tool": "...", "status": "ok" \| "refused", "output"?, "reason"? } ] }` |
| 400 | body not valid, or an unknown tool name |
| 401 | no valid access token (authorizer) |
| 403 | the token names no tenant or more than one, the user does not hold a scope the agent needs, or the agent is not declared |
| 429 | Cognito throttled the exchange |
| 502 | Cognito or the agent failed |

### 5.2 Tool gateway

MCP over HTTP. `tools/list` lists the declared tools. `tools/call` runs the
interceptor. A refusal is a JSON-RPC error with code `-32001` and a short reason
(`missing token`, `agent mismatch`, `exchange refused`, `unknown tool`,
`throttled`). Reasons never contain token content.

### 5.3 Tool

Each tool answers a read for the tenant in the token: `reports_read` returns a
report line, `billing_read` returns a billing line. A request for another
tenant's identifier is 403.

## 6. Contracts

### 6.1 What the deployer supplies

The user pool and its sign-in client, a trigger that writes `tenant_id` at
sign-in and on exchange, users that hold the tool scopes the agents need (§6.3
shows how a consumed `tenant-identity` pool grants them), and the `tools` and
`agents` declarations.

### 6.2 Token contracts

**User token** (consumed): access token, `token_use` `access`, `sub`, `tenant_id`,
and the tool scopes the user holds.

**Hop-1 token** (agent ingress): `aud` `tools`, `scope` the agent's declared
scopes, `sub` the user, `tenant_id`, `act` `{ sub, client_id }` of the agent,
`client_id` the agent-ingress client, a new `jti`.

**Hop-2 token** (tool ingress): as hop 1 with one scope and `client_id` the
tool-ingress client.

**Audit line**, one JSON object per hop: `hop` (`agent-ingress`, `tool-ingress`,
`tool`), `decision`, `reason` when refused, `user` (`sub`), `tenant`, `agent`,
`scope`, `jti_in`, `jti_out`, `requestId`. No token, no claim other than these.

### 6.3 Cognito behaviour the design relies on

Each row is checked by a step of the integration test
(`design/integration-test.outline.md`) or by a spike (`design/plan.md`), so a Cognito change shows as a failed step.

| Behaviour | Used by |
|---|---|
| An exchange from the user's token chooses the audience; an exchange of an exchanged token keeps the audience when `Audiences` repeats the same value, and cannot change it | P-2, hop 2 |
| An exchange of an exchanged token can narrow scopes inside its audience | hop 2 |
| Asking for a scope the subject does not hold fails the whole call; omitting `Scopes` copies the subject's scopes, and the call fails when `Audiences` is also set and those scopes belong to other resource servers | always pass `Scopes` |
| `act` is set again on every exchange from the actor passed; it does not nest; `tenant_id` carries through | audit, P-4 |
| A delegation-only client refuses an exchange with no actor token | P-4 |
| Cognito does not bind an exchanged token to the actor named in `act`; another delegation client holding the token can exchange it with another actor | the agent match |
| The pre token generation trigger runs on exchange with `triggerSource` `TokenGeneration_TokenExchange`, sees the user's attributes and not the subject token, and its added scopes are ignored | P-3 |
| The `tenant-identity` trigger (event version 2) runs on exchange without branching on the source. On topology `shared-pool` the exchanged token carries the user's one `tenant_id` and no `tenants` claim. Topology `shared-pool-multi-tenant` is out of scope | S-1, P-3 |
| A scope that the tenant is entitled to and the user is granted (the `custom:scopes` attribute that `/platform/*` writes) is held by the user's token in an exchange; an entitled scope the user is not granted is refused with "Requested scopes are not permitted for this subject token". A newly registered scope reaches sign-in tokens after the trigger's catalogue cache (60 s) refreshes | S-1, demo setup waits for it |
| A user pool can be given an exchange by adding a resource server, an impersonation-only or delegation-only exchanging client (OAuth code flow, secret), an agent client (client credentials) and a managed login domain version 2; removing them leaves the pool as found (a describe of the pool, its clients and its resource servers is identical before and after). An impersonation exchange works without a domain; the agent's actor token and the token endpoint need the domain, ready about 90 s after creation. A host name is not looked up before the domain exists, because a resolver caches the miss | S-2, deploy ordering |
| The `tenant-identity` fixture as deployed has no domain, no resource server and the exchange flags off, so the sample cannot consume it unchanged; the demo needs the additions of the row above on a pool of its own or on a fixture the owner has opted in | S-2, ADR `consume-a-pool-and-add-the-exchange-resources-to-it` |
| Every token carries its own `jti` | P-7 |
| `GetDerivedToken` throttles at about 10 to 14 requests per second | P-8 |
| The exchange needs a managed login domain version 2; after a domain update the endpoint can refuse for about a minute | deploy ordering |
| The token endpoint accepts the client secret in the `Authorization` header (HTTP Basic); the body form is not relied on | R-4, R-5 |

How a consumed `tenant-identity` pool grants the scopes (an open point, §7 and
`design/open-questions.md`): the demo registers each tool scope in the
`tenant-identity` scope catalogue and grants it to the demo users through its
`/platform/*` API. Whether a scope granted this way counts as "held" by the
subject token in an exchange is answered by spike S-1 (yes). The spike scripts are in `scripts/spikes/`; they run on a throwaway pool that uses the fixture's trigger code unchanged and leave the fixture untouched.

### 6.4 Composition (standard §1.1)

**Consumes:**

| Producer | Interface | Used by |
|---|---|---|
| `tenant-identity`, topology `shared-pool` | parameters `/application-plane/shared/identity/userPoolId`, `appClientId`, `apiUrl`, `topology`, and the managed policy named by `platformInvokePolicyArn`; the `/platform/*` API for scopes, tenants and users | demo stack and integration test only; the construct takes `userPool` |

**Publishes:**

| Interface | Content |
|---|---|
| Construct `LayeredTokenExchange` (`src/index.ts`) | props §3.3; read-only properties `agentIngressUrl`, `toolGatewayUrl`, `toolIngressClientId`, `agentIngressClientId`, `auditLogGroupNames` |
| Parameter `/application-plane/shared/token-exchange/layered` (one JSON document, written by the demo stack) | `version`, `agentIngressUrl`, `toolGatewayUrl`, `audience`, `toolScopes`, `agentIngressClientId`, `toolIngressClientId`, `auditLogGroupNames` |

The new namespace `/application-plane/shared/token-exchange/*` is recorded in
`ARCHITECTURE.md` §5.1 in the same change that adds the sample.

The sample does not consume `agentic-runtime-isolation` and shares no
resources with it.

### 6.5 What the sample promises

- A tool call through the sample never carries the user's token past the agent
  ingress.
- A tool receives one scope, the tenant, the user and the agent.
- A replayed hop-1 token presented with another agent's token is refused by the
  interceptor, and reaches no tool.
- Every hop writes one audit line; the lines for one call join on `jti` back to
  the user's sign-in token.
- `cdk destroy` leaves no stack, user pool resource server, client, secret, log
  group or parameter the sample created. It leaves the consumed pool and every
  fixture it did not create.

## 7. Observability and cost

**Observability.** `tenant` is a field in every audit line and every component's
structured log, read from the verified claim. Per-tenant EMF metrics (exchanges,
refusals, exchange latency) are off by default (ADR `make-per-tenant-metrics-opt-in`);
with them off, the same figures are top-level log fields that a Contributor
Insights rule keys on. Written with `process.stdout.write`, not `console.log`, so
the fields are top-level under the Lambda JSON log format.

**Cost attribution.** Cognito token exchange and client-credentials requests are
billed to the pool, not to a tenant. The sample counts exchanges per tenant (the
`tenant` field on every `exchanged` line) and documents the attribution formula:
tenant exchanges times the pool's per-request price, with cache hits not counted.
The request price is not asserted in this specification; the README states it
with its date. The unattributable remainder is the agent's client-credentials
requests, made by the ingress for the agent, which the ingress logs per tenant
too, and the fixed costs (gateway, secrets, log retention), apportioned equally.

## 8. Open points carried to the plan

Listed in `design/open-questions.md` with a recommendation each. The spikes in
`design/plan.md` settle the ones Cognito answers.
