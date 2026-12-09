<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Specification: Agentic Layered Token Exchange

A multi-tenant agentic application on one Amazon Cognito user pool. A tenant
user's token is swapped at each isolation boundary for a narrower one, so the
agent never holds the user's token and every tool receives a token that
names the user, the tenant, the agent and exactly one scope.

Parts of this document are high level (§1 and §2) and parts are low level (§3
onward). A reader who wants the pattern reads §1 and §2; a reader who builds
or reviews it reads the rest.

Evidence labels. S-1 and S-2 are spikes on a throwaway pool (§6.3). S-5 and S-6
are spikes on the agent door (2026-12-08 and 2026-12-09, a non-production test
account, one Region, resources created with the AWS SDK, not with CDK or
CloudFormation). A statement that no spike tested is marked *untested*.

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
| Agent ingress (the agent gateway and its interceptor), one per call | the tenant user's access token | a token with audience `tools` and the scopes of the tools this agent needs, naming the agent in `act` | the agent, for the length of that call |
| Tool ingress (the tool gateway and its interceptor), one per tool call | the agent's token | a token with audience `tools`, exactly one scope, naming the agent in `act` | the tool |

The agent never holds the user's token. A tool never holds more than one scope.
Cognito lets scopes narrow at every hop and does not let the audience change
after the first exchange, so every tool shares the audience `tools` and differs
by scope (ADR
[share-one-audience-and-give-each-tool-a-scope](../adr/share-one-audience-and-give-each-tool-a-scope.md)).

The agent runs in its own session. The agent ingress, not the client, picks
the session and the user the platform binds it to, so each user's conversation
runs in its own microVM and no other user can enter it (§2.3, R-16).

The sample also shows the audit trail that makes the chain useful: the user
(`sub`), the tenant (`tenant_id`), the agent (`act.client_id`) and the token
identifiers (`jti`) at every hop, joined across the hops so one tool call
traces back to the user's sign-in.

### 1.2 Deployment model

Pool. One user pool, one agent gateway, one tool gateway and one set of tools
serve every tenant. The tenant is a claim, not a deployment. The construct
takes the user pool as a prop and creates none of the pool's users or tenants.

### 1.3 What this sample is NOT

- **Not an identity provider.** The pool, its tenants and its users come from
  the consumer. The demo takes them from a `tenant-identity` deployment of its
  own (§6.4). Only that sample's topology `shared-pool` is used: it writes one
  `tenant_id` on an exchange, while `shared-pool-multi-tenant` writes a
  `tenants` claim instead (tenant-identity ADR-0039).
- **Not a model-driven agent.** The demo agent is a deterministic container on
  AgentCore Runtime that calls tools; it makes no model call. A model-driven
  agent on AgentCore Runtime is `agentic-runtime-isolation`'s subject.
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
- **Not a replacement for tool-side checks.** Each tool still checks the
  client, `act`, the tenant and exactly one scope itself (P-6).

## 2. Guiding principles and high-level shape

### 2.1 Principles

**P-1. No component holds more than it needs.** The user's token stays at the
agent ingress: the interceptor drops it before the request reaches the agent.
The agent receives a hop-1 token with the scopes of its tools and its own
actor token for the length of one call, and holds no client secret. The actor
token is a bearer credential valid for five minutes. A tool receives one
scope.

*Rules in:* an exchange at every boundary the token crosses. *Rules out:* the
agent presenting the user's token to a tool, and the agent exchanging its own
token for itself, because that requires it to hold the user's token first.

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
verifies the agent's token and checks that the agent presenting the token is the
agent the token was issued to, because Cognito does not (ADR
[match-the-agent-before-exchanging](../adr/match-the-agent-before-exchanging.md)).

**P-5. Fail closed, at each ingress.** A missing token, a missing or
mismatched agent, a refused exchange, an unknown agent or tool, an interceptor
that fails or a throttled exchange returns an error to the caller and never
reaches the next component.

**P-6. A receiver trusts its own checks, not the sender's.** The tool refuses
unless the signature and expiry hold (authorizer), `token_use` is `access`,
`aud` is `tools`, `client_id` is the tool-ingress client, `act` is present, the
token names one tenant and the scope claim is exactly the one scope the
operation needs. The interceptor does not replace these.

**P-7. Every hop leaves one audit line with both token identifiers.** The line
records the `jti` of the token received and the `jti` of the token issued,
never the token. Joining lines on `jti` follows a tool call back to the sign-in.

**P-8. The exchange is rate-limited by Cognito, so the sample caches what it
can.** `GetDerivedToken` impersonation requests were refused with
`TooManyRequestsException` at roughly 10 to 14 requests per second, and whether
the limit applies per pool or per account is not established. An exchange per
tool call would cap the whole tool-call rate, so the tool-ingress interceptor
caches its tokens per inbound token, agent and scope for the token's lifetime,
and the agent-ingress interceptor caches each agent's client-credentials token
until shortly before it expires (ADR
[cache-exchanged-tokens-per-user-agent-and-scope](../adr/cache-exchanged-tokens-per-user-agent-and-scope.md)).
The agent-ingress interceptor makes a new hop-1 token for every call it
forwards, so the tool-ingress cache helps only repeated calls to one tool
inside one agent call. A call costs one exchange at the agent ingress and one
exchange per distinct tool it calls, plus one agent-token request when the
agent's cached token is missing. Every component calls the token endpoint; the
rate of that endpoint is not measured (checkpoint S-4, plan U-3). The agent
door has no rate limit of its own (§8, Known limitations).

**P-9. Each entrance takes one kind of token.** The agent gateway's
authorizer admits only tokens from the declared sign-in clients, and the
agent-ingress interceptor refuses any token with `act` and any token with
`aud`. The tool gateway takes a hop-1 token, and the tool takes a hop-2 token.
A token that is valid for another entrance is refused there (ADR
[accept-one-token-kind-at-each-entrance](../adr/accept-one-token-kind-at-each-entrance.md)).

**P-10. The caller never picks the session or the user the platform binds it
to.** The interceptor derives the Runtime session id from verified claims and a
client-supplied conversation id, and the Runtime user id from the verified
tenant and user, and replaces every value the client sent (ADR
[derive-the-runtime-session-and-user-id-in-the-interceptor](../adr/derive-the-runtime-session-and-user-id-in-the-interceptor.md)).

**P-11. The agent's Runtime is reachable only through the agent gateway.** The
Runtime uses IAM inbound auth and a resource policy that allows the gateway's
role and denies every other principal, so a caller that holds a valid token
cannot skip the exchange (ADR
[use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy](../adr/use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy.md)).

### 2.2 Components

The components diagram (README, §3.1 of the standard) shows these boxes. Each
carries one pattern.

| Component | Runs on | Pattern |
|---|---|---|
| Identity provider | Cognito user pool, pre token generation trigger | Tenant claim on every exchange |
| Agent gateway | AgentCore Gateway with no protocol type, custom JWT authorizer | Door for agents |
| Agent-ingress interceptor | Lambda, gateway REQUEST interceptor | Exchange at the agent boundary, derive the session |
| Agent | AgentCore Runtime, container, IAM inbound auth | Holds a hop-1 token and its actor token for one call |
| Tool gateway | AgentCore Gateway (MCP) | Gateway entry for tools |
| Tool-ingress interceptor | Lambda, gateway REQUEST interceptor | Exchange per tool, match the agent |
| Tools | API Gateway HTTP API (JWT authorizer), Lambda | Tool-side checks |
| Exchange secrets | Secrets Manager | Client secrets outside code |
| Audit log | CloudWatch Logs | `jti` join |

Two gateways exist because a Runtime target cannot sit on a gateway that has a
protocol type, and the tool gateway speaks MCP (S-5).

Trust zones: the **ingress zone** (identity provider, agent gateway,
agent-ingress interceptor, exchange secrets) holds the user's token and the
exchanging client secrets, including every agent's client secret; the **agent
zone** (agent) holds a hop-1 token and its actor token for one call and no
client secret; the **tool zone** (tool gateway, tool-ingress interceptor,
tools) holds one-scope tokens. The tool-ingress interceptor sits on the
boundary: it receives the agent's tokens and holds the tool-ingress client
secret.

### 2.3 Request path

1. The tenant user signs in to the pool and calls
   `POST <agent gateway url>/<agent name>/invocations` with the access token as
   bearer and, optionally, a conversation id in `X-Conversation-Id`.
2. The gateway's authorizer admits only tokens from the sign-in clients in
   `signInClientIds`. The agent-ingress interceptor verifies the token (shared
   verifier: signature, `iss`, `exp`, `token_use`), refuses a token that carries
   `act` or `aud`, checks the tenant claim, and takes the agent from the path
   (an undeclared agent is refused). It exchanges the token: audience `tools`,
   the agent's declared scopes, actor token the agent's own client-credentials
   token (from its cache, or requested). It logs one audit line (`jti` J0 to
   J1).
3. The interceptor rewrites the request headers. It drops `Authorization` and
   every `X-Amzn-Bedrock-AgentCore-Runtime-*` header the client sent, then sets
   the hop-1 token (J1) and the agent's own token in two custom headers, the
   Runtime session id (R-16) and the Runtime user id (R-16). The user's token
   is not passed on.
4. The gateway calls the agent's Runtime with the gateway role's SigV4
   credentials. The Runtime's resource policy admits that role only (R-15). The
   platform runs the call in the microVM of that session; on platform version
   V2 it refuses a user id that differs from the one that created the session.
5. The agent calls the tool gateway with `Authorization: Bearer <J1>` and
   `x-agent-token: <agent token>`. The gateway's JWT authorizer validates J1.
6. The tool-ingress interceptor handles `tools/call` only. It verifies the
   agent token itself (signature, `iss`, `exp`, `token_use`, a declared agent
   client), maps the tool name to its scope, compares the agent token's
   `client_id` with the inbound `act.client_id`, and only then reads its cache
   or exchanges J1 for a token with that one scope and the agent token as actor
   (J2). It logs one audit line (J1 to J2), removes `x-agent-token`, and
   returns J2 as `Authorization`.
7. The gateway calls the tool. The tool runs its checks (P-6), answers and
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
| R-2 | **Resource servers `tools` and `agent`** | `tools` has one scope per tool, each uniquely named: `tools/reports.read`, `tools/billing.read`. `agent` has one scope, `agent/invoke`, which a client-credentials grant needs. Both are created by the construct on the consumed pool. Their identifiers are not prefixed, so one deployment of the construct exists per pool; a pool that already holds a resource server with either identifier makes the deploy fail. The leftover check matches the identifiers the sample created. |
| R-3 | **Agent client** | One per agent. Client-credentials flow, with a secret, allowed scope `agent/invoke` only and none of the tool scopes. Access-token validity is fixed at 5 minutes, the shortest Cognito allows. Its token is the actor token and the `x-agent-token`; it is a bearer credential. Its secret is read by the agent-ingress interceptor only. |
| R-4 | **Agent-ingress client** | One per deployment. Client secret, `ALLOW_TOKEN_EXCHANGE_DELEGATION` only, OAuth flows and allowed scopes set to all declared tool scopes. Its secret is read by the agent-ingress interceptor only. |
| R-5 | **Tool-ingress client** | One per deployment. Same flags as R-4. Its client id is the `client_id` of every tool token. Its secret is read by the tool-ingress interceptor only. |
| R-6 | **Pre token generation trigger** (consumed) | Writes `tenant_id` from the user's attributes at sign-in and on `TokenGeneration_TokenExchange`. Cognito ignores scopes a trigger adds on exchange. |
| R-7 | **Agent gateway** | AgentCore Gateway created with no protocol type and a lowercase name. Authorizer: custom JWT on the pool, `allowedClients` = `signInClientIds` (a gateway authorizer cannot check `act` or `aud`; that is the interceptor's check). One REQUEST interceptor, R-14, with `passRequestHeaders` on. One target per declared agent, type Runtime (the agent's ARN, qualifier `DEFAULT`), outbound credential type `GATEWAY_IAM_ROLE` (SigV4), no `metadataConfiguration`. The gateway answers 401 or 403 with its own JSON body to a missing, malformed, expired, wrong-pool or wrong-client token; the 403 text does not tell the last three apart (S-5). Access logging of request headers is off. |
| R-8 | **Demo agent** | One AgentCore Runtime per declared agent: a container image (linux/arm64) with no model call, protocol HTTP, IAM inbound auth (no `authorizerConfiguration`), platform version V2 (as reported in S-6), and a request header allowlist of exactly two names, the hop-1 and agent-token headers of R-14. It never holds a client secret and never sees the user's token. It calls the tool gateway with the hop-1 token as bearer and its own token in `x-agent-token`. Role: invoke the tool gateway only; no Cognito, Secrets Manager or data permission. An image that needs a `RUN` step that executes arm64 binaries needs an arm64 builder; a COPY-only image builds on an amd64 host (S-5). |
| R-9 | **Tool gateway** | AgentCore Gateway (MCP), custom JWT authorizer (issuer, allowed client = the agent-ingress client, allowed audience `tools`), one REQUEST interceptor with `passRequestHeaders` on, one target per tool. Each target's outbound credential is the target fallback client (R-13). |
| R-10 | **Tool-ingress interceptor** | Lambda. Reads the tool-ingress secret from Secrets Manager. Verifies the agent token against the pool's keys. Holds an in-memory token cache (ADR [cache-exchanged-tokens-per-user-agent-and-scope](../adr/cache-exchanged-tokens-per-user-agent-and-scope.md)). Exchanges `tools/call` only; it passes `initialize`, `tools/list` and other methods that reach no target unchanged, and refuses a `tools/call` for a name not in the tool map (`unknown tool`). The tool map is keyed by the name as the gateway lists it, including any prefix the gateway adds for the target. The function's resource policy allows invocation by the tool gateway's service principal and the gateway's ARN only, because the interceptor trusts the inbound token's authorizer check. |
| R-11 | **Tools** | One Lambda per tool behind an API Gateway HTTP API with a JWT authorizer (issuer, audience `tools`). The tool refuses unless `client_id` is the tool-ingress client, `act` is present, the token names one tenant and the scope claim is exactly the one scope the operation needs. Synthetic per-tenant data held in the function. The sample relies on no network restriction at the tool: the token checks alone close the direct path. |
| R-12 | **Audit log** | One log group per component, structured JSON, retention set. A saved Logs Insights query joins the lines on `jti`. |
| R-13 | **Target fallback client** | One per deployment. Client-credentials flow, allowed scope `agent/invoke` only, no exchange flag. The tool gateway presents its token as each target's own credential until the interceptor replaces it. The token has no `aud`, no `act` and no tool scope, so a tool refuses it. The agent gateway has no such client: its targets use the gateway role. |
| R-14 | **Agent-ingress interceptor** | Lambda, REQUEST interceptor of the agent gateway (event shape `http`: base64 body, headers under `http.gatewayRequest.headers`, output `http.transformedGatewayRequest` or `http.transformedGatewayResponse`). Reads the agent-ingress secret and every agent's secret by name. It (1) verifies the inbound token with the shared verifier and refuses a token that carries `act` or `aud` (`already exchanged`); (2) checks the tenant claim and takes the agent from the path; (3) gets the agent's token (cache, else client credentials; a cached token is handed on only while at least `tokenCacheCutoffSeconds` remain); (4) exchanges: subject the user's token, actor the agent's token, audience `tools`, the agent's scopes; (5) copies every inbound header except `Authorization` and any header starting `X-Amzn-Bedrock-AgentCore-Runtime-`, then sets the hop-1 token in `X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token`, the agent's token in `X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token`, the session id and the user id (R-16); (6) writes one audit line. It never writes a token to a log. The function's resource policy allows invocation by the agent gateway only. |
| R-15 | **Runtime resource policy and gateway role** | Per Runtime, a resource policy that allows `InvokeAgentRuntime` and `InvokeAgentRuntimeForUser` for the gateway role and denies the same two actions for every principal whose `aws:PrincipalArn` is not the gateway role. The gateway role's identity policy grants the same two actions on the Runtime ARN and `/*` (the endpoint), and invoke on the interceptor; `InvokeAgentRuntimeForUser` must be in both the identity policy and the resource policy, otherwise the user id header is refused. The role's trust names the AgentCore service principal with `aws:SourceAccount` and `aws:SourceArn` set to the gateway's ARN. The role exists before the gateway, so a template cannot name the gateway ARN in the trust without a circular reference (plan U-2 solves it; S-6 set the account condition first and the ARN after). |
| R-16 | **Session id and user id** | Derived by R-14 from verified values only. Session id: lower-case hex SHA-256 of `<tenant>\|<user sub>\|<agent client id>\|<conversation id>`, 64 characters (the platform needs at least 33). Conversation id: the client's `X-Conversation-Id`, default `default`; it is the last field, so the three leading fields keep their meaning. User id: `<tenant>_<user sub>`. The client sets neither: an inbound value is dropped and replaced. The platform consumes the user id header; the agent never sees it. |

### 3.2 Caller and identity model

| Caller | Credential | Checked by | Result |
|---|---|---|---|
| Tenant user to agent gateway | pool access token (`Authorization`) | gateway authorizer (client), then the agent-ingress interceptor (signature, kind, tenant, agent, scopes through the exchange) | agent called, or 401, 403 |
| Agent-ingress interceptor to Cognito | agent-ingress client secret (Basic); agent client secret (Basic) for the actor token | Cognito, token endpoint | hop-1 token and actor token, or refusal |
| Agent gateway to the Runtime | the gateway role's SigV4 credentials, with a session id and a user id | the Runtime's resource policy, then session pinning | agent run in that user's session, or 403 |
| Any other caller to the Runtime | an IAM role, or a bearer token | resource policy (explicit deny); an IAM-auth Runtime refuses a bearer token | 403 |
| Agent to tool gateway | hop-1 token (`Authorization`), agent token (`x-agent-token`) | gateway JWT authorizer, then the tool-ingress interceptor | tool called, or JSON-RPC error |
| Tool-ingress interceptor to Cognito | tool-ingress client secret (Basic) | Cognito, token endpoint | hop-2 token, or refusal |
| Gateway to tool | hop-2 token in `Authorization` | HTTP API JWT authorizer, then the tool | answer, or 401, 403 |

A tool sees exactly one of three audit shapes for a call: the user directly
(no `act`; refused by the demo tools because every demo call comes from an
agent), an agent for the user (`act.client_id` set), or, with the gateway's
built-in exchange, the gateway's client (ADR [run-the-tool-ingress-exchange-in-a-gateway-interceptor](../adr/run-the-tool-ingress-exchange-in-a-gateway-interceptor.md);
the sample does not build it).

Who holds which secret:

| Holder | Secrets it can read |
|---|---|
| Agent-ingress interceptor role | agent-ingress client; every agent client |
| Tool-ingress interceptor role | tool-ingress client |
| Tool gateway credential provider | target fallback client (its own copy; who can read it and how it is removed on delete are plan U-3 items) |
| Demo agent role | none |

### 3.3 Deployment inputs (construct props)

| Prop | Required | Meaning |
|---|---|---|
| `userPool` | yes | the consumed pool (id, issuer URL, managed login domain). Must be on the Essentials or Plus plan with the pre token generation trigger writing `tenant_id` on exchange; validated at synth where the pool is a construct, documented where it is an import |
| `signInClientIds` | yes | the pool's sign-in app clients whose tokens the agent gateway accepts (its `allowedClients`, P-9) |
| `tenantClaim` | no, default `tenant_id` | the claim every receiver reads |
| `audience` | no, default `tools` | the shared audience (resource server identifier) |
| `tools` | yes | list of `{ name, scope, target }`: the tool name as the gateway lists it, its scope name (unique within the deployment), and the target (a Lambda function) |
| `agents` | yes | list of `{ name, tools }`: the tools each agent may use, which become its hop-1 scopes. The name is also the agent gateway's target name; whether the gateway's target-name rules accept every valid agent name is *untested* |
| `accessTokenValidity` | no, default 5 minutes | validity of the agent-ingress and tool-ingress clients' access tokens; the issued token lives until the earlier of the subject's expiry and this. A call is also bounded by the agent token's remaining life, which is at most 5 minutes (§4), so a value above 5 minutes does not lengthen one agent call |
| `tokenCache` | no, default on | the tool-ingress interceptor's cache (P-8) |
| `tokenCacheCutoffSeconds` | no, default 60 | how long before `exp` a cached token is dropped, and the least life a cached agent token must have to be handed on; a test sets a larger value to see an eviction without a long wait |
| `perTenantMetrics` | no, default off | per-tenant CloudWatch metrics (ADR [make-per-tenant-metrics-opt-in](../adr/make-per-tenant-metrics-opt-in.md)) |

The agent clients' validity is not a prop: it is 5 minutes. The construct sets
no `allowedRequestHeaders` (`metadataConfiguration`) on a target. A deployer
who sets one must list the session id and user id headers in it too: in our
own test, with only the two token headers listed, the gateway replaced the
session id with its own value on every call and each call landed in a new
microVM; with the session id and user id headers listed too, the derived
session id arrived and calls shared a microVM. The user id header when absent
from that list is *untested*.

Validation at synth names the prop: a tool scope shared by two tools, an agent
naming an unknown tool, an empty `tools`, `agents` or `signInClientIds`, a
`userPool` without a managed login domain, an `accessTokenValidity` outside 5
minutes to 1 hour, a `tokenCacheCutoffSeconds` not below `accessTokenValidity`.

**Staleness.** A change to a user's rights, scopes or tenant takes effect at
once for the next call, because the trigger reads the user's attributes at each
exchange. A token already issued stays valid for at most `accessTokenValidity`:
a hop-2 token never outlives the hop-1 token it came from, and the interceptors
drop a cached entry `tokenCacheCutoffSeconds` before `exp`. The agent token
grants no user right and adds no staleness. A session keeps no token: the
hop-1 token and the agent token arrive with each call, so a session that
outlives them needs no refresh. A session's container keeps the code it started
with: after a Runtime image update, a running session keeps the old container
and a new conversation id starts the new one (S-6).

## 4. Data model

The sample owns no table. What it holds:

| Item | Where | Content |
|---|---|---|
| Agent map | agent-ingress interceptor environment | agent name to agent client id, secret ARN and declared scopes |
| Interceptor settings | agent-ingress interceptor environment | pool issuer and keys URL, token endpoint URL, audience, tenant claim name, agent-ingress client id and secret ARN, `signInClientIds`, cache cutoff. Tool-ingress interceptor: issuer, keys URL, token endpoint, tool-ingress client id and secret ARN, declared agent client ids, tool map, cache settings |
| Agent-token cache | agent-ingress interceptor memory | key agent client id, value the client-credentials token and its `exp`; dropped `tokenCacheCutoffSeconds` before `exp`; one entry per declared agent |
| Token cache | tool-ingress interceptor memory | key `(inbound jti, agent client id, scope)`, value the issued token and its `exp`; bounded at 256 entries, oldest evicted first, entries dropped `tokenCacheCutoffSeconds` before `exp` |
| Client secrets | Secrets Manager | four secret kinds (R-3, R-4, R-5, R-13), one JSON value each, DESTROY removal policy |
| Session state | the Runtime's microVM memory, per session | the demo agent keeps a per-session id and a call counter, so a test can tell sessions apart. A process-level id created at import is identical in every microVM, because the image is snapshotted before any session (S-6) |
| Synthetic data | tool Lambda code | reports and billing lines for tenants `A` and `B` |

An agent call is bounded by the agent token's remaining life: the
agent-ingress interceptor hands on a cached agent token only while at least
`tokenCacheCutoffSeconds` remain, so a call that starts has between that cutoff
and 5 minutes to finish its tool calls, and the tool-ingress interceptor refuses
an expired agent token (`invalid agent token`).

Both caches live in one Lambda execution environment, so a cold start or a
second concurrent environment makes its own requests (shortcut: a shared cache
is not built; upgrade to a DynamoDB or ElastiCache cache when the exchange rate
nears the pool's limit across environments).

## 5. API surface

### 5.1 Agent ingress

The client calls `POST <agent gateway url>/<agent name>/invocations`, with
`Authorization: Bearer <access token>` and optionally `X-Conversation-Id`. The
body is what the Runtime's agent accepts; the demo agent takes
`{ "calls": [ { "tool": "<name>", "arguments": { ... } } ] }`. The request
shapes are modelled in Smithy (`model/`) and the README's API section derives
from the model. Streams pass through: a 150 s stream with a request interceptor
and IAM outbound auth ended cleanly, with headers and first byte after about 2 s
(S-6); a 573 s stream with JWT passthrough outbound auth ended cleanly (S-5);
longer streams are *untested*.

| Status | Meaning |
|---|---|
| 200 | the agent's answer; the demo agent returns `{ "results": [ { "tool": "...", "status": "ok" \| "refused", "output"?, "reason"? } ] }` |
| 400 | body not valid, or an unknown tool name (the demo agent) |
| 401 | no token, or not a valid token (gateway authorizer; the gateway's own JSON body) |
| 403 | the gateway authorizer refused the token (wrong pool, expired, or a client outside `signInClientIds`; one text for all three), or the interceptor refused: `already exchanged` (the token carries `act` or `aud`), the token names no tenant or more than one, the agent is not declared, the exchange was refused (for example the user does not hold a scope the agent needs), or the platform refused a session id that is pinned to another user (`Access denied.`) |
| 429 | Cognito throttled the exchange (the interceptor's mapping through the gateway is *untested*) |
| 502 | Cognito or the agent failed |

### 5.2 Tool gateway

MCP over HTTP. `tools/list` lists the declared tools. `tools/call` runs the
interceptor. A refusal is a JSON-RPC error with code `-32001` and a short reason
(`missing token`, `invalid agent token`, `agent mismatch`, `exchange refused`,
`unknown tool`, `throttled`, `internal error`). Reasons never contain token
content. When the interceptor throws or times out, the call ends with no tool
output: either the gateway returns an error, or it forwards the request with
the target fallback token, which the tool refuses (R-13).

### 5.3 Tool

Each tool answers a read for the tenant in the token: `reports_read` returns a
report line, `billing_read` returns a billing line. A request for another
tenant's identifier is 403.

## 6. Contracts

### 6.1 What the deployer supplies

The user pool and its sign-in clients, a trigger that writes `tenant_id` at
sign-in and on exchange, users that hold the tool scopes the agents need (§6.3
shows how a `tenant-identity` pool grants them), and the `tools` and `agents`
declarations.

### 6.2 Token contracts

**User token** (consumed): access token, `token_use` `access`, `sub`, `tenant_id`,
a `client_id` in `signInClientIds`, no `act`, no `aud`, and the tool scopes the
user holds.

**Agent token**: client-credentials access token, `token_use` `access`,
`client_id` the agent's client, `scope` `agent/invoke`, no `aud`, no `act`,
valid for 5 minutes. At the agent door it travels in
`X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token`; at the tool gateway in
`x-agent-token`.

**Hop-1 token** (agent ingress): `aud` `tools`, `scope` the agent's declared
scopes, `sub` the user, `tenant_id`, `act` `{ sub, client_id }` of the agent,
`client_id` the agent-ingress client, a new `jti`. At the agent door it travels
in `X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token` (the name is the one
tested; whether plain names work is *untested*); at the tool gateway it is the
bearer.

**Hop-2 token** (tool ingress): as hop 1 with one scope and `client_id` the
tool-ingress client.

**Audit line**, one JSON object per hop: `hop` (`agent-ingress`, `tool-ingress`,
`tool`), `decision`, `reason` when refused, `user` (`sub`), `tenant`, `agent`,
`scope`, `jti_in`, `jti_out`, `requestId`. No token, no claim other than these.
The `agent-ingress` line is written by the agent-ingress interceptor.

### 6.3 Cognito behaviour the design relies on

Each row is checked by a step of the integration test
(`design/integration-test.outline.md`) or by a spike (`design/plan.md`), so a Cognito change shows as a failed step.

| Behaviour | Used by |
|---|---|
| An exchange from the user's token chooses the audience; an exchange of an exchanged token keeps the audience when `Audiences` repeats the same value, and cannot change it | P-2, hop 2 |
| An exchange of an exchanged token can narrow scopes inside its audience | hop 2 |
| Asking for a scope the subject does not hold fails the whole call; omitting `Scopes` copies the subject's scopes, and the call fails when `Audiences` is also set and those scopes belong to other resource servers. This is the one statement of the omitted-`Scopes` behaviour | always pass `Scopes` |
| `act` is set again on every exchange from the actor passed; it does not nest; `tenant_id` carries through | audit, P-4 |
| A delegation-only client refuses an exchange with no actor token | P-4 |
| Cognito does not bind an exchanged token to the actor named in `act`; another delegation client holding the token can exchange it with another actor; an exchanged token can be exchanged again, so a hop-1 or hop-2 token is accepted wherever a pool token is | the agent match, P-9 |
| The pre token generation trigger runs on exchange with `triggerSource` `TokenGeneration_TokenExchange`, sees the user's attributes and not the subject token, and its added scopes are ignored | P-3 |
| The `tenant-identity` trigger (event version 2) runs on exchange without branching on the source. On topology `shared-pool` the exchanged token carries the user's one `tenant_id` and no `tenants` claim. Topology `shared-pool-multi-tenant` is out of scope | S-1, P-3 |
| A scope that the tenant is entitled to and the user is granted (the `custom:scopes` attribute that `/platform/*` writes) is held by the user's token in an exchange; an entitled scope the user is not granted is refused with "Requested scopes are not permitted for this subject token". A newly registered scope reaches sign-in tokens after the trigger's catalogue cache (60 s) refreshes | S-1, demo setup waits for it |
| A user pool can be given an exchange by adding a resource server, an impersonation-only or delegation-only exchanging client (OAuth code flow, secret), an agent client (client credentials) and a managed login domain version 2; removing them leaves the pool as found (a describe of the pool, its clients and its resource servers is identical before and after). An impersonation exchange works without a domain; the agent's actor token and the token endpoint need the domain, ready about 90 s after creation. A host name is not looked up before the domain exists, because a resolver caches the miss | S-2, deploy ordering |
| A `tenant-identity` `shared-pool` deployment has no managed login domain, no resource server and keeps the exchange flags off on its own client (tenant-identity ADR-0039), so the token endpoint does not exist on it until the demo adds the domain | S-2, §6.4 |
| Every token carries its own `jti` | P-7 |
| `GetDerivedToken` impersonation throttles at about 10 to 14 requests per second. The token endpoint's rate, which every component here calls, is not measured (checkpoint S-4) | P-8 |
| The exchange needs a managed login domain version 2; after a domain update the endpoint can refuse for about a minute | deploy ordering |
| The token endpoint accepts the client secret in the `Authorization` header (HTTP Basic); the body form is not relied on | R-4, R-5 |

AgentCore behaviour the design relies on, as observed in the agent-door
spikes (S-5 on 2026-12-08, S-6 on 2026-12-09). Each row is also an
integration step.

| Behaviour | Used by |
|---|---|
| A Runtime target is accepted only by a gateway created with no protocol type, so the MCP tool gateway cannot carry it (S-5) | R-7, two gateways |
| The call path is `<gateway url>/<target name>/invocations` (S-5) | §5.1 |
| The REQUEST interceptor of a Runtime target receives the `http` event shape and returns `http.transformedGatewayRequest` or `http.transformedGatewayResponse`; the tool gateway's interceptor uses the `mcp` shape (S-5) | R-10, R-14 |
| The gateway's JWT authorizer with `allowedClients` set to the user client refuses a swapped token with 403; with the exchanging client also allowed, the interceptor refuses it (`already exchanged`) and the Runtime is not called (S-5) | P-9 |
| With IAM inbound auth and the resource policy of R-15, a direct `InvokeAgentRuntime` from an Admin role, with or without a user id, gets `AccessDeniedException` (explicit deny), and a direct HTTPS call with a valid exchanged token or the user token as bearer gets 403 `Authorization method mismatch` (S-6). The deny covers the two invoke actions; `StopRuntimeSession` and `GetAgentCard` are not in the policy and the endpoint's own resource policy is untested (S-6) | P-11, R-15 |
| The Runtime does not pass `Authorization` under IAM inbound auth; with the two token headers on the allowlist, the agent received both tokens, with the claims of §6.2, and no JWT shaped value bearing the user client's id (S-6). Header names seen by the agent: `baggage`, `content-length`, `content-type`, `host`, `workloadaccesstoken`, the two custom headers, the session id header, the platform's workload access token header, `x-amzn-requestid`, `x-amzn-trace-id` | P-1, R-8 |
| Headers the client sends under the four AgentCore header names (and a lower-case copy of two) are replaced by the interceptor's values; a spoofed session id did not pick the microVM (S-6) | P-10, R-16 |
| An interceptor-set session id reaches the Runtime without any target setting. Same user and conversation: same microVM. A second user in the tenant, a user of another tenant, or another conversation id: a new microVM (S-6) | R-16 |
| With `allowedRequestHeaders` set to the two token headers only, the gateway replaces the session id on every call; with the session id and user id headers listed too, the derived session id arrives (S-6) | §3.3 |
| On platform version V2 a session is pinned to the user id that created it: the same session with another user id, or none, is refused (`AccessDeniedException` direct; 403 `Access denied.` through the gateway); a session created with no user id stays unpinned (S-6) | P-10, R-16 |
| A 150 s stream through a request interceptor with IAM outbound auth is not cut (S-6) | §5.1 |
| A session keeps the container it started with after a Runtime image update (S-6) | §3.3 |
| Session lifetime: an idle limit of 15 minutes and a maximum of 8 hours, as the AgentCore documentation states; *untested* here | open-questions |

The demo registers each tool scope in the `tenant-identity` scope catalogue
and grants it to the demo users through its `/platform/*` API; a scope
granted this way is held by the subject token in an exchange (spike S-1). The
spike scripts are in `scripts/spikes/`; they run on a throwaway pool that uses
the `tenant-identity` trigger code unchanged.

### 6.4 Composition (standard §1.1)

**Consumes:**

| Producer | Interface | Used by |
|---|---|---|
| `tenant-identity`, topology `shared-pool`, deployed for this sample's own use through its documented deploy path | parameters `/application-plane/shared/identity/userPoolId`, `appClientId`, `apiUrl`, `topology`, and the managed policy named by `platformInvokePolicyArn`; the `/platform/*` API for scopes, tenants and users | demo stack and integration test only; the construct takes `userPool` |

What a `tenant-identity` deployment needs before the sample can consume it:

- topology `shared-pool` only (one `tenant_id`; tenant-identity ADR-0039);
- a managed login domain version 2, which the demo stack adds to the pool,
  because the producer creates none and the token endpoint needs it;
- a resource server, the exchanging clients and the agent clients, which the
  construct adds;
- the producer's own app client unchanged, with its exchange flows off, used
  as the sign-in client (`signInClientIds`).

The deployment is the sample's own: the demo and the integration test deploy
it in a Region where no shared `tenant-identity` fixture runs, and nothing is
added to a long-lived fixture. The pool's trigger code is the producer's,
unchanged. The Region must support AgentCore Gateway with interceptors,
AgentCore Runtime and Cognito token exchange; no Region is verified for all
three (open-questions Q-1).

**Publishes:**

| Interface | Content |
|---|---|
| Construct `LayeredTokenExchange` (`src/index.ts`) | props §3.3; read-only properties `agentGatewayUrl`, `toolGatewayUrl`, `toolIngressClientId`, `agentIngressClientId`, `auditLogGroupNames` |
| Parameter `/application-plane/shared/token-exchange/layered` (one JSON document, written by the demo stack) | `version`, `agentGatewayUrl`, `toolGatewayUrl`, `audience`, `toolScopes`, `agentIngressClientId`, `toolIngressClientId`, `auditLogGroupNames` |

The new namespace `/application-plane/shared/token-exchange/*` is recorded in
`ARCHITECTURE.md` §5.1 in the same change that adds the sample.

The sample does not consume `agentic-runtime-isolation` and shares no resources
or code with it (ADR
[re-implement-the-gateway-wiring-instead-of-importing-it](../adr/re-implement-the-gateway-wiring-instead-of-importing-it.md)).

### 6.5 What the sample promises

- A tool call through the sample never carries the user's token past the agent
  ingress.
- A tool receives one scope, the tenant, the user and the agent.
- A replayed hop-1 token presented with another agent's token, or with a
  forged agent token, is refused by the interceptor, and reaches no tool.
- A hop-1 or hop-2 token presented at the agent ingress, or a hop-1 token
  presented at a tool, is refused.
- The agent's Runtime cannot be called except through the agent gateway: an
  IAM principal other than the gateway role, and a bearer token, are refused.
  Calls to `StopRuntimeSession` and `GetAgentCard` are not covered by that
  promise (§8).
- A session is reachable only by the user that created it: another user's
  call on that session id is refused.
- Every hop writes one audit line; the lines for one call join on `jti` back to
  the user's sign-in token.
- `cdk destroy` leaves no stack, user pool resource server, client, secret, log
  group or parameter the sample created. It leaves the consumed pool. A Runtime
  stays in the deleting state for about 5 minutes after the rest is gone (§7).

## 7. Observability, time and cost

**Observability.** `tenant` is a field in every audit line and every component's
structured log, read from the verified claim. Per-tenant EMF metrics (exchanges,
refusals, exchange latency) are off by default (ADR [make-per-tenant-metrics-opt-in](../adr/make-per-tenant-metrics-opt-in.md));
with them off, the same figures are top-level log fields that a Contributor
Insights rule keys on. Written with `process.stdout.write`, not `console.log`, so
the fields are top-level under the Lambda JSON log format. No log, trace or
gateway request log records the `x-agent-token` header or the two custom token
headers.

**Cost attribution.** Cognito token exchange and client-credentials requests are
billed to the pool, not to a tenant. The sample counts exchanges per tenant (the
`tenant` field on every `exchanged` line) and documents the attribution formula:
tenant exchanges times the pool's per-request price, with cache hits not counted.
The request price is not asserted in this specification; the README states it
with its date. The unattributable remainder is the agents' client-credentials
requests, made by the agent-ingress interceptor for the agent, which it logs per
tenant too, and the fixed costs (gateways, secrets, log retention), apportioned
equally.

**Deploy and destroy time** (S-5 and S-6, created with the AWS SDK, not with
CDK; a CDK deploy adds stack create time and is *untested*):

| Step | Measured |
|---|---|
| Whole deploy | about 235 s |
| Runtime create to ready | about 185 s, 79% of the deploy |
| Runtime update with a new image | about 185 s each (twice) |
| Gateway create | about 18 s |
| Target create | about 5.5 s |
| Resource policy put | 0.2 s |
| Destroy script | about 75 s, of which a fixed 60 s pause for late log delivery |
| Runtime gone after destroy | about 5 more minutes (still deleting at the first check) |

**Latency.** The request interceptor added about 0.2 s warm and 0.6 to 0.9 s
cold (agent token request 0.45 to 0.56 s, exchange 0.17 to 0.34 s) in S-5;
end to end through the gateway 0.65 to 0.75 s warm, 1.4 to 1.6 s cold. Not
measured: the gateway without an interceptor.

## 8. Known limitations and open points

- **No door-level rate limit.** The agent door has no stage throttle. The
  agent-token cache cuts the token endpoint's load per call; a per-tenant
  limit belongs in the README's hardening checklist (open-questions Q-4).
- **One audience** for all tools (§2.4).
- **Not covered by the deny policy:** `StopRuntimeSession` and `GetAgentCard`
  on the Runtime, and the Runtime endpoint's own resource policy (S-6 tested
  the Runtime's policy only).
- **Untested** (no spike ran it): a CDK or CloudFormation deploy of any of
  this; plain header names in the Runtime allowlist; the user id header when
  `allowedRequestHeaders` is set without it; the Region question
  (open-questions Q-1); a response interceptor; streams over 150 s with IAM
  outbound auth; concurrency and gateway limits; Secrets Manager reads in the
  interceptors; the full signature check inside the interceptor against the
  gateway's authorizer; whether another role can assume the gateway role (the
  trust is set, not attacked); the token endpoint's rate.
- **Spike shortcut, not the design:** in S-6 the agent did the second hop
  itself with a tool-client secret. In the design the agent holds no client
  secret and the second hop stays in the tool-ingress interceptor.

Open points are in `design/open-questions.md` with a recommendation each. The
owner answers them before the unit that needs them (`design/plan.md`).
