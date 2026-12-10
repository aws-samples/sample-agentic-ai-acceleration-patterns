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
are spikes on the agent gateway (2026-12-08 and 2026-12-09, a non-production
test account, one Region, resources created with the AWS SDK, not with CDK or
CloudFormation). "Smoke deploy" means a deployment of the agent gateway shell
through CDK (2026-12-09, us-west-2), and "deployed check" means a deployment
of the full construct through CDK on the same date. The integration test
(2026-12-10, us-west-2, [integration-test.md](../integration-test.md))
deployed the whole sample through CDK. "Documented" means stated on an AWS
documentation page on the date given and not tested here. A statement that no
spike or test covered is marked *untested*.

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
| Agent gateway, one exchange per call | the tenant user's access token | a token with audience `tools` and the scopes of the tools this agent needs, naming the agent in `act` | the agent, for the length of that call |
| Tool gateway, one exchange per tool call | the agent's token | a token with audience `tools`, exactly one scope, naming the agent in `act` | the tool |

The agent never holds the user's token. A tool never holds more than one scope.
Cognito lets scopes narrow at every hop and does not let the audience change
after the first exchange, so every tool shares the audience `tools` and differs
by scope ([ADR-0012](../adr/0012-share-one-audience-and-give-each-tool-a-scope.md)).

The agent runs in its own session. The agent gateway, not the client, picks
the session and the user the platform binds it to, so each user's conversation
runs in its own microVM, which no other user's call reaches by derivation of
the session id and by platform pinning of the session to its user (shown on a
test-only Runtime, integration step 22; §2.3, R-16).

The sample also shows the audit trail that makes the chain useful: the user
(`sub`), the tenant (`tenant_id`), the agent (`act.client_id`) and the token
identifiers (`jti`) at every hop, joined across the hops so one tool call
traces back to the user's sign-in.

**Terms used in this document.**

- **Agent gateway**: the AgentCore Gateway with no protocol type, together
  with its request interceptor (the **agent interceptor**), in front of the
  agents' Runtimes.
- **Tool gateway**: the AgentCore Gateway that speaks MCP, together with its
  request interceptor (the **tool interceptor**), in front of the tools.
- **Agent door**: the abstract entrance where a user's token meets the agent
  platform. It is used only where the entrance is meant independently of how it
  is built (the variant of §2.4); the agent gateway is the way this sample
  builds it.
- Code and audit names keep the word `ingress`: the audit hop values
  `agent-ingress` and `tool-ingress`, the app clients called the agent-ingress
  client and the tool-ingress client, `agentIngressClientId`,
  `toolIngressClientId`, the folder `src/agent-ingress/` and the ADR file names.
  Prose uses the terms above.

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
agent gateway: the agent interceptor drops it before the request reaches the
agent. The agent receives a hop-1 token with the scopes of its tools and its own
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
and every issued token carries `act`. The tool interceptor additionally
verifies both tokens and checks that the agent presenting the token is the
agent the token was issued to, because Cognito does not ([ADR-0008](../adr/0008-match-the-agent-before-exchanging.md)).

**P-5. Fail closed, at each gateway.** A missing token, a missing or
mismatched agent, a refused exchange, an unknown agent or tool, an interceptor
that fails or a throttled exchange returns an error to the caller and never
reaches the next component. At the tool gateway this holds even if the gateway
forwards the request when its interceptor fails, because the forwarded
credential is the target fallback token, which every tool refuses (R-13). At
the agent gateway no such second barrier exists. When its interceptor throws,
times out or cannot be invoked (an oversized body), the gateway answers 400 and
the Runtime is not invoked (tested, §5.1, smoke deploy); the design does not
rely on it (§8, T-30).

**P-6. A receiver trusts its own checks, not the sender's.** The tool refuses
unless the signature and expiry hold (authorizer), `token_use` is `access`,
`aud` is `tools`, `client_id` is the tool-ingress client, `act` is present, the
token names one tenant and the scope claim is exactly the one scope the
operation needs. The tool interceptor does not replace these.

**P-7. Every hop leaves one audit line with both token identifiers.** The line
records the `jti` of the token received and the `jti` of the token issued,
never the token. Joining lines on `jti` follows a tool call back to the sign-in.

**P-8. The exchange is rate-limited by Cognito, so the sample caches what it
can.** `GetDerivedToken` impersonation requests were refused with
`TooManyRequestsException` at roughly 10 to 14 requests per second in a
spike run of this sample on a test pool (its date is not recorded, so treat
the figure as unverified), and whether the limit applies per pool or per
account is not established. An exchange per tool call would cap the whole
tool-call rate, so the tool interceptor caches its tokens per inbound token,
agent and scope for the token's lifetime, and the agent interceptor caches each
agent's client-credentials token until shortly before it expires
([ADR-0002](../adr/0002-cache-exchanged-tokens-per-user-agent-and-scope.md)).
The agent interceptor makes a new hop-1 token for every call it forwards, so
the tool interceptor's cache helps only repeated calls to one tool inside one
agent call. A call costs one exchange at the agent gateway and one exchange per
distinct tool it calls, plus one agent-token request when the agent's cached
token is missing. Every component calls the token endpoint; the rate of that
endpoint is not measured (integration step 24 did not reach it). The agent
gateway has no rate limit of its own (§8).

**P-9. Each entrance takes one kind of token.** The agent gateway's authorizer
admits only tokens from the declared sign-in clients; the agent interceptor
checks the client again and refuses any token with `act` and any token with
`aud`. The tool gateway takes a hop-1 token, and the tool takes a hop-2 token.
A token that is valid for another entrance is refused there ([ADR-0001](../adr/0001-accept-one-token-kind-at-each-entrance.md)).

**P-10. The caller never picks the session or the user the platform binds it
to.** The agent interceptor derives the Runtime session id from verified claims
and a conversation id that must match a fixed pattern, derives the Runtime user
id from the verified tenant and user, and forwards no value the client sent
under the platform's header names ([ADR-0015](../adr/0015-derive-the-runtime-session-and-user-id-in-the-interceptor.md)).

**P-11. The agent's Runtime data plane is meant to be closed to every
principal except the agent gateway.** The Runtime uses IAM inbound auth and a
resource policy (R-15) that allows the gateway's role to invoke and denies every
data-plane action to every other principal (except `StopRuntimeSession` for the
optional session operator role), so a caller that holds a valid token
cannot skip the exchange. The resource policy closes the data plane. Any
principal whose identity policy lets it write or delete the Runtime's resource
policy, or update the Runtime or its endpoint, can reopen the path or swap the
image, so that permission is as sensitive as reading the client secrets, and the
sample does not restrict it (T-34). The policy was tested in the smoke deploy
against two roles (R-15); statement C is checked in integration step 19
([ADR-0019](../adr/0019-use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy.md)).

### 2.2 Components

The components diagram (README, §3.1 of the standard) shows these boxes. Each
carries one pattern.

| Component | Runs on | Pattern |
|---|---|---|
| Identity provider | Cognito user pool, pre token generation trigger | Tenant claim on every exchange |
| Agent gateway | AgentCore Gateway with no protocol type, custom JWT authorizer | Door for agents |
| Agent interceptor | Lambda, gateway REQUEST interceptor | Exchange at the agent boundary, derive the session |
| Agent | AgentCore Runtime, container, IAM inbound auth | Holds a hop-1 token and its actor token for one call |
| Tool gateway | AgentCore Gateway (MCP) | Gateway entry for tools |
| Tool interceptor | Lambda, gateway REQUEST interceptor | Exchange per tool, match the agent |
| Tools | API Gateway HTTP API (JWT authorizer), Lambda | Tool-side checks |
| Exchange secrets | Secrets Manager | Client secrets outside code |
| Audit log | CloudWatch Logs | `jti` join |

Two gateways exist because a Runtime target cannot sit on a gateway that has a
protocol type, and the tool gateway speaks MCP (S-5).

Trust zones: the **agent gateway zone** (identity provider, agent gateway,
agent interceptor, exchange secrets) holds the user's token and the
exchanging client secrets, including every agent's client secret; the **agent
zone** (agent) holds a hop-1 token and its actor token for one call and no
client secret; the **tool zone** (tool gateway, tool interceptor,
tools) holds one-scope tokens. The tool interceptor sits on the
boundary: it receives the agent's tokens and holds the tool-ingress client
secret.

### 2.3 Request path

1. The tenant user signs in to the pool and calls
   `POST <agent gateway url>/<agent name>/invocations` with the access token as
   bearer and, optionally, a conversation id in `X-Conversation-Id`.
2. The gateway's authorizer admits only tokens from the sign-in clients in
   `signInClientIds`. The agent interceptor matches the request path exactly
   against `/<declared agent>/invocations` (R-14), verifies the token (shared
   verifier: signature, `iss`, `exp`, `token_use`), checks the client again,
   refuses a token that carries `act` or `aud`, and checks the tenant claim. It
   exchanges the token: audience `tools`, the agent's declared scopes, actor
   token the agent's own client-credentials token (from its cache, or
   requested). It logs one audit line (`jti` J0 to J1).
3. The agent interceptor builds the outgoing request from scratch. It forwards
   only `content-type` and `accept` from the client, and sets the hop-1 token
   (J1) and the agent's own token in two custom headers, the Runtime session id
   and the Runtime user id (R-16). The user's token is not passed on.
4. The gateway calls the agent's Runtime with the gateway role's SigV4
   credentials. The Runtime's resource policy admits that role only (data plane only, R-15 residual, T-34). The
   platform runs the call in the microVM of that session; on platform version
   V2 it refuses a user id that differs from the one that created the session.
5. The agent calls the tool gateway with `Authorization: Bearer <J1>` and
   `x-agent-token: <agent token>`. The gateway's JWT authorizer validates J1.
6. The tool interceptor handles `tools/call` only. It verifies J1 and the
   agent token itself with the shared verifier (signature, `iss`, `exp`,
   `token_use`), and checks the claims of each: for J1 the `client_id` is the
   agent-ingress client, `aud` is `tools` and `act` is present; for the agent
   token the `client_id` is a declared agent client. It maps the tool name to its scope, compares the
   agent token's `client_id` with the inbound `act.client_id`, and only then
   reads its cache or exchanges J1 for a token with that one scope and the
   agent token as actor (J2). It logs one audit line (J1 to J2), removes
   `x-agent-token`, and returns J2 as `Authorization`.
7. The tool gateway calls the tool. The tool runs its checks (P-6), answers and
   logs one audit line (J2).

### 2.4 Variant not built: audience per tool

When each tool is its own MCP server, the MCP authorization specification
requires the server to refuse tokens not issued for it. The agent door then
exchanges once per tool, each time from the user's token, naming that tool's
audience; the agent holds one token per tool. This costs one exchange per tool at
the agent door, fixes the tool set at the first hop, and cannot be refined
later. The sample's constructs take the audience as a prop so a consumer can run
this variant, and the sample states the limit of the shared audience as a
Known limitation in the README.

## 3. System shape

### 3.1 Components in detail

| Id | Component | Detail |
|---|---|---|
| R-1 | **User pool** (consumed) | Essentials or Plus feature plan, managed login domain version 2, pre token generation trigger at event version 2. Cognito token exchange needs the feature plan and the managed login domain. |
| R-2 | **Resource servers `tools` and `agent`** | `tools` has one scope per tool, each uniquely named: `tools/reports.read`, `tools/billing.read`. `agent` has one scope, `agent/invoke`, which a client-credentials grant needs. Both are created by the construct on the consumed pool. Their identifiers are not prefixed, so one deployment of the construct exists per pool; a pool that already holds a resource server with either identifier makes the deploy fail. The leftover check matches the identifiers the sample created. |
| R-3 | **Agent client** | One per agent. Client-credentials flow, with a secret, allowed scope `agent/invoke` only and none of the tool scopes. Access-token validity is fixed at 5 minutes, the lowest value the Cognito page on access tokens documents (5 minutes to 1 day per app client; page read 2026-12-09). The page's caution against a minimum below an hour concerns managed login cookies and so the sign-in clients the consumer owns; the agent and exchanging clients do not use managed login. Its token is the actor token and the `x-agent-token`; it is a bearer credential. Its secret is read by the agent interceptor only. |
| R-4 | **Agent-ingress client** | One per deployment. Client secret, `ALLOW_TOKEN_EXCHANGE_DELEGATION` only, OAuth flows and allowed scopes set to all declared tool scopes. Its secret is read by the agent interceptor only. |
| R-5 | **Tool-ingress client** | One per deployment. Same flags as R-4. Its client id is the `client_id` of every tool token. Its secret is read by the tool interceptor only. |
| R-6 | **Pre token generation trigger** (consumed) | Writes `tenant_id` from the user's attributes at sign-in and on `TokenGeneration_TokenExchange`. Cognito ignores scopes a trigger adds on exchange. |
| R-7 | **Agent gateway** | AgentCore Gateway created with no protocol type and a lowercase name. Authorizer: custom JWT on the pool, `allowedClients` = `signInClientIds` (a gateway authorizer cannot check `act` or `aud`; that is the agent interceptor's check). One REQUEST interceptor, R-14, with `passRequestHeaders` on. One target per declared agent, type Runtime (the agent's ARN, qualifier `DEFAULT`), outbound credential type `GATEWAY_IAM_ROLE` (SigV4), no `metadataConfiguration`. The gateway answers 401 or 403 with its own JSON body to a missing, malformed, expired, wrong-pool or wrong-client token; the 403 text does not tell the last three apart (S-5). Request and header logging is off. |
| R-8 | **Demo agent** | One AgentCore Runtime per declared agent: a container image (linux/arm64) with no model call, protocol HTTP, IAM inbound auth (no `authorizerConfiguration`), platform version V2 (as reported in S-6), and a request header allowlist of exactly two names, the hop-1 and agent-token headers of R-14 (the allowlist takes at most 20 entries, per the CloudFormation reference; the session id header was not on the list in S-6 and arrived). It never holds a client secret and never sees the user's token. It calls the tool gateway with the hop-1 token as bearer and its own token in `x-agent-token`. It treats the two token headers as opaque data: it does not verify them, because the tool gateway is the verifier. It also has two test modes that any user who passes the gateway and the interceptor can use: a body field `stream` holds the response open for up to 60 events at up to 10 s each (600 s), and `report: "session"` adds the session id and call counter to the answer (T-36). A real agent must not trust the two token headers as proof of identity or return them to the caller (T-20, integration step 6). Role: the platform's own execution permissions for a Runtime, which are image pull from the image's repository and log delivery under `/aws/bedrock-agentcore/runtimes/*` (enough for the deployed check of 2026-12-09; no workload identity permission is granted), and nothing else; the tool gateway takes a bearer token, not an IAM permission, so the role needs none for it, and holds no Cognito, Secrets Manager or data permission, which a unit test asserts. An image whose build runs arm64 binaries needs an arm64 builder; a COPY-only image builds on an amd64 host (S-5). |
| R-9 | **Tool gateway** | AgentCore Gateway (MCP), custom JWT authorizer (issuer, allowed client = the agent-ingress client, allowed audience `tools`), one REQUEST interceptor with `passRequestHeaders` on, one target per tool. Each target's outbound credential is the target fallback client (R-13). Each target is an OpenAPI target with one operation, `POST /<operation>` on the tools' HTTP API. Its outbound credential is one OAuth credential provider of type custom OAuth2 (client-credentials grant, the target fallback client, scope `agent/invoke`). The provider holds its own copy of the fallback client's secret, which CloudFormation resolves from the client's secret at deploy time, and is removed with the stack. The gateway role may read that copy only (`bedrock-agentcore-identity!default/oauth2/<provider name>*`) and use the provider; it holds no other secret. The gateway's URL is written out as `https://<gateway id>.gateway.bedrock-agentcore.<region>.amazonaws.com/mcp` (a template attribute is a token, and the construct test needs a string that starts with `https://`); the smoke deploy compares it with the gateway's own URL attribute. |
| R-10 | **Tool interceptor** | Lambda. Reads the tool-ingress secret from Secrets Manager. Verifies the hop-1 token and the agent token against the pool's keys with the shared verifier and checks their claims (§2.3 step 6), so a forged event needs two validly signed tokens; the evidence for this second line is unit tests only, because the gateway authorizer refuses a bad hop-1 token before the interceptor runs in an integration run. Holds an in-memory token cache ([ADR-0002](../adr/0002-cache-exchanged-tokens-per-user-agent-and-scope.md)). Exchanges `tools/call` only; it passes `initialize`, `tools/list` and other methods that reach no target unchanged, and refuses a `tools/call` for a name not in the tool map (`unknown tool`). The tool map is keyed by the name as the gateway lists it, `<target name>___<operation>` (three underscores; from the AgentCore documentation, no deploy has shown it), and also by the declared name. The target name is the declared name with every run of other characters turned into one hyphen; a declared name that already holds `___` is taken as the listed name. Two tools that give one target name are refused at synth. A request body that is a list (a JSON-RPC batch), has no `method` or has a `method` that is not a string is refused with `internal error`, because a batch could hide a `tools/call`. Authorization or `x-agent-token` given under two keys that differ only in case is refused (`invalid token`, `invalid agent token`). The agent token is also refused when it carries `act` or `aud`. A cache entry never outlives the hop-1 token it came from. The hop-2 token is returned as the only header (`Authorization`); whether the gateway merges those headers into the original or replaces them is *untested*. Its resource policy should allow invocation by this gateway only. The AgentCore service principal with the gateway's ARN as source worked for the agent gateway; the tool gateway names the gateway role, and the service-principal form is *untested* on the tool gateway. If the permission can only name the gateway role, it admits any caller that role's session can produce, and a principal with `lambda:InvokeFunction` in the account can invoke the function; the second line is the verifier above, which refuses an event that does not carry two validly signed tokens (T-29). Either way, a principal that holds `lambda:InvokeFunction` on the interceptor is trusted as much as a principal that can read the client secrets (T-19). |
| R-11 | **Tools** | One Lambda per tool behind an API Gateway HTTP API with a JWT authorizer (issuer, audience `tools`). The tool refuses unless `client_id` is the tool-ingress client, `act` is present, the token names one tenant and the scope claim is exactly the one scope the operation needs. Synthetic per-tenant data held in the function. The sample relies on no network restriction at the tool: the token checks alone close the direct path. The tool decodes the token from the `Authorization` header and checks the claims in the order of `TOOL_REFUSALS`; signature, issuer, expiry and audience are the HTTP API authorizer's check, which the function relies on (shortcut: upgrade to the shared verifier if the function is put behind another door). The signature check is the authorizer's job and the function does not repeat it, so a copy of the tool behind any other door (a function URL, another API, a direct invoke) must verify the signature itself, with the shared verifier, or it accepts any forged payload that carries the right `client_id`, `aud`, `act` and scope (T-4). A request that names a tenant (JSON body or query string `tenant`) other than the token's is `other tenant` (403); two different values, a body that is not a JSON object or a tenant that is not a string is 400. |
| R-12 | **Audit log** | One log group per component, structured JSON, retention set. A saved Logs Insights query joins the lines on `jti`. |
| R-13 | **Target fallback client** | One per deployment. Client-credentials flow, allowed scope `agent/invoke` only, no exchange flag. The tool gateway presents its token as each target's own credential until the tool interceptor replaces it. The token has no `aud`, no `act` and no tool scope, so a tool refuses it. The agent gateway has no such client: its targets use the gateway role. |
| R-14 | **Agent interceptor** | Lambda, REQUEST interceptor of the agent gateway (event shape `http`: base64 body, headers under `http.gatewayRequest.headers`, output `http.transformedGatewayRequest` or `http.transformedGatewayResponse`). Reads the agent-ingress secret and every agent's secret by name. Steps, each failing closed with the reason named in §5.1: (1) verify the inbound token with the shared verifier; require `token_use` `access` and a `client_id` in `signInClientIds` (a second check next to the gateway authorizer's `allowedClients`); refuse a token that carries `act` or `aud` (`already exchanged`). (2) Match the request path exactly: the whole path equals `/<name>/invocations` for a declared agent `<name>`, case-sensitive, with no query string, no encoded character, no trailing slash and no extra segment; anything else is refused with `agent not declared`. The agent and its scopes come from the matched name only. (3) Check the tenant claim (one value; no pattern is imposed on it, because every field that goes into the session and user ids is length-prefixed, R-16). (4) Get the agent's token (cache, else client credentials; a cached token is handed on only while at least `tokenCacheCutoffSeconds` remain). (5) Exchange: subject the user's token, actor the agent's token, audience `tools`, the agent's scopes. (6) Build the outgoing request from scratch as an allow-list: forward `content-type` and `accept` from the client and nothing else (a name that appears under two keys that differ only in case is not forwarded); set the hop-1 token in `X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token`, the agent's token in `X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token`, the session id and the user id (R-16). `Authorization`, `X-Conversation-Id` (consumed here), `WorkloadAccessToken`, `Baggage` and every other client header are not forwarded. If the Runtime needs a `content-length`, the interceptor computes it from the decoded body and never copies the client's value; whether it is needed is *untested*. The allow-list as a whole is a configuration no spike ran. The interceptor's output cannot set the path (the gateway refused an output with `path`, deployed check); the gateway keeps the client's path, which step (2) matched exactly, so no other path reaches the Runtime. Whether the gateway hands the interceptor a query string or a qualifier in `path` is *untested*; step (2) refuses either if it does. The Runtime receives a `content-length` that the interceptor does not set (deployed check). (7) Write one audit line. It never writes a token to a log. Its resource policy allows invocation by the AgentCore service principal with the gateway as source (tested, smoke deploy; whether it is needed beside the gateway role's identity policy is *untested*). Event shape as observed (property names, smoke deploy): `interceptorInputVersion`, `http.gatewayRequest.{path, httpMethod, headers, body}` and `http.gatewayResponse`; an output of `interceptorOutputVersion` `1.0` with `http.transformedGatewayRequest.{headers, body}` was accepted and reached the Runtime. The shared verifier in step 1 is not a second line against a caller that can invoke the function: that caller needs one validly signed user token, which every tenant user holds, and then receives the hop-1 token and the agent's own token in the response, which is the capability of reading the agent secrets. A principal with `lambda:InvokeFunction` on this function is therefore trusted like a principal that can read those secrets (T-19), and an alarm on such invocations needs Lambda data events (a Known limitation). |
| R-15 | **Runtime resource policy and gateway role** | Per Runtime and per Runtime endpoint, a resource policy of up to three statements. Each policy names only the one resource it is attached to: the service refuses a statement that names the Runtime ARN and the endpoint ARN together (`Policy statement block must contain exactly one resource ARN that matches the provided resource ARN`, tested 2026-12-09), so the two policies have the same statements and differ in `Resource`. **A, Allow:** the gateway role, the two actions `InvokeAgentRuntime` and `InvokeAgentRuntimeForUser` only. **B, Deny with `NotAction`:** skeleton: `Effect` Deny, `Principal` `*`, `NotAction` the control-plane list, `Resource` the ARN of the resource the policy is attached to (the Runtime ARN, or the endpoint ARN `<Runtime ARN>/runtime-endpoint/DEFAULT`), `Condition` `StringNotEquals` on `aws:PrincipalArn` with the gateway role's ARN (and the operator role's ARN when one is set) as the values; `NotPrincipal` is not used. So every principal except the gateway role (and except the session operator role when one is set) is denied every `bedrock-agentcore` action whose resource type is the Runtime or its endpoint and that is not on a named list of control-plane actions. Inclusion rule for the list: every action that applies to the Runtime or its endpoint and that is not a data-plane action, that is, read, version list, update, delete and, for the endpoint, create, and nothing else. The service accepts in a resource policy only actions whose resource type is the Runtime or its endpoint (the Service Authorization Reference, read 2026-12-09), so the list has nine names: `GetAgentRuntime`, `ListAgentRuntimeVersions`, `UpdateAgentRuntime`, `DeleteAgentRuntime`, `GetAgentRuntimeEndpoint`, `ListAgentRuntimeEndpoints`, `UpdateAgentRuntimeEndpoint`, `DeleteAgentRuntimeEndpoint`, `CreateAgentRuntimeEndpoint`. The service refused `ListAgentRuntimes`, `GetResourcePolicy`, `PutResourcePolicy`, `DeleteResourcePolicy`, `TagResource`, `UntagResource` and `ListTagsForResource` in a `NotAction` list (`Policy has invalid action`); they are not applied against the resource policy, and an Admin role listed the tags of a Runtime and read, wrote and deleted its resource policy under statement B (tagging was not called). A deploy, an update and a teardown work under B (tested). So every data-plane action is denied, including ones the platform adds later, and the control plane stays governed by identity policies, which keeps a deploy and a teardown possible. B must deny at least these eight data-plane actions: `InvokeAgentRuntime`, `InvokeAgentRuntimeForUser`, `InvokeAgentRuntimeCommand`, `InvokeAgentRuntimeWithWebSocketStream`, `InvokeAgentRuntimeCommandShell`, `StopRuntimeSession`, `GetAgentCard` and `GetRuntimeProtectedResourceMetadata` (the AgentCore quotas page, read 2026-12-09, lists all of these except `InvokeAgentRuntimeForUser` as the seven data-plane APIs; `InvokeAgentRuntimeForUser` is the IAM action behind the user id header; whether each is callable from the SDK in use is checked in step 19). The command and shell actions run a command inside a session's microVM, which holds a user's two tokens while a call is in flight. **C, Deny, only when the construct prop `sessionOperatorRole` is set** (optional, default unset): `Effect` Deny, `NotAction` `StopRuntimeSession` plus the control-plane list, `Condition` `StringEquals` on `aws:PrincipalArn` with the operator role's ARN. The resource policy therefore denies the operator every invoke action. The operator's identity policy must grant `StopRuntimeSession` and nothing else on the Runtime; the construct's documentation of the prop says so, because the resource policy cannot narrow what the identity policy grants inside the control-plane list. The runbook's stop-a-session row uses that role; the break-glass is to set the prop and deploy, never to add a principal by hand to the invoke path. The policy names no deployment role by ARN. **Residual:** the resource policy closes the data plane. Any principal whose identity policy lets it write or delete the Runtime's resource policy, or update the Runtime or its endpoint, can reopen the path or swap the image, so that permission is as sensitive as reading the client secrets, and the sample does not restrict it (T-34, README hardening checklist). The control-plane action names were read from the Service Authorization Reference on 2026-12-09 (the nine above). Tested in S-6: the allow and an explicit deny of `InvokeAgentRuntime` and `InvokeAgentRuntimeForUser` on the Runtime, against one Admin role. Tested in the smoke deploy (2026-12-09, `sessionOperatorRole` unset, CDK deploy): statement B as written is accepted on the Runtime and on the endpoint ARN; an Admin role and a throwaway role whose identity policy allows `bedrock-agentcore:*` on everything were refused `InvokeAgentRuntime`, `InvokeAgentRuntimeForUser` (reported by the service as `InvokeAgentRuntime`), `InvokeAgentRuntimeCommand`, `StopRuntimeSession` and `GetAgentCard` live (`explicit deny in a resource-based policy`), and `GetAgentRuntime` worked as the control. `InvokeAgentRuntimeWithWebSocketStream` and its `ForUser` form, and `InvokeAgentRuntimeCommandShell`, were checked at the policy level only (IAM policy simulator, explicit deny on both ARNs, for the throwaway role); no SDK call or request path reached them. `GetRuntimeProtectedResourceMetadata` is not an IAM action in the reference on that date, and B denies it by not listing it. The endpoint ARN was checked with the simulator and by the accepted policy; a live call that is refused by the endpoint policy alone was not made. A deploy of the policies (19 s), an update of the Runtime (202 s) and a teardown (the Runtime gone after 196 s) all work under B. The gateway role is allowed every action by the simulator because B exempts it whole; its identity policy grants the two invoke actions only. Statement C is untested until step 19, which runs with the prop set. If B locks something out, the fallback is a plain deny of the eight named actions plus each further action a test shows open. If statement C does not work as written in step 19, the `sessionOperatorRole` prop and statement C are removed, and the runbook documents the break-glass for stopping a session as a deploy that changes the resource policy. The gateway role's identity policy grants the same two actions on the Runtime ARN and `/*` (the endpoint), and invoke on the agent interceptor; `InvokeAgentRuntimeForUser` must be in both the identity policy and the resource policy, otherwise the user id header is refused. The role's trust names the AgentCore service principal with `aws:SourceAccount` and `aws:SourceArn` set to the gateway's ARN. The role exists before the gateway, so a template cannot name the gateway ARN in the trust without a circular reference. The construct names the account and `aws:SourceArn` as a pattern, `gateway/<gateway name>-*` (the gateway id is the name, a hyphen and ten characters), in one template; the gateway assumed the role in the smoke deploy. An exact-ARN second pass is not built. The interceptor's resource permission names the AgentCore service principal with the gateway as source (`aws:SourceArn`) and the account; the gateway invoked the interceptor. The gateway role's identity policy also allows `lambda:InvokeFunction` on it, and whether the resource permission is needed at all is *untested*. |
| R-16 | **Session id and user id** | Derived by R-14 from verified values only. Every field that goes into a hash is length-prefixed: a field is written as its length in decimal (the length of its UTF-8 encoding in bytes), a colon, then its value, and the fields are concatenated, so no value can shift a boundary. Session id header `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id`: lower-case hex SHA-256 of the length-prefixed `tenant`, `user sub`, `agent client id` and `conversation id`, 64 characters (the platform needs at least 33, documented on the AgentCore quotas page, read 2026-12-09). Conversation id: the client's `X-Conversation-Id`, which must match `^[A-Za-z0-9_-]{1,64}$`; absent means `default`; any other value, including an empty one or a repeated header, is refused with `invalid conversation id`. It is the last hash field, so the three leading fields keep their meaning. User id header `X-Amzn-Bedrock-AgentCore-Runtime-User-Id`: the lower-case hex SHA-256 digest of the length-prefixed `tenant` and `user sub`, so it has a fixed length and character set and carries no tenant or user value into platform logs. S-6 tested a plain string (`<tenant>_<sub>`) as the user id; the 64-character digest form was accepted in the deployed check (2026-12-09); the platform's limits on the header's length and characters are not documented on the pages read and were not probed. The client sets neither, and the interceptor always sets a user id: a session created with no user id stays unpinned (S-6). The platform consumes the user id header; the agent never sees it. One user can open as many sessions as it has unique conversation ids; that is a Known limitation (§8), and the per-account session quotas are in §8. |

### 3.2 Caller and identity model

| Caller | Credential | Checked by | Result |
|---|---|---|---|
| Tenant user to agent gateway | pool access token (`Authorization`) | gateway authorizer (client), then the agent interceptor (signature, client, kind, path, tenant, agent, scopes through the exchange) | agent called, or 401, 403 |
| Agent interceptor to Cognito | agent-ingress client secret (Basic); agent client secret (Basic) for the actor token | Cognito, token endpoint | hop-1 token and actor token, or refusal |
| Agent gateway to the Runtime | the gateway role's SigV4 credentials, with a session id and a user id | the Runtime's resource policy, then session pinning | agent run in that user's session, or 403 |
| Any other caller to the Runtime | an IAM role, or a bearer token | resource policy (explicit deny; data plane only, R-15 residual, T-34); an IAM-auth Runtime refuses a bearer token | 403 |
| Agent to tool gateway | hop-1 token (`Authorization`), agent token (`x-agent-token`) | gateway JWT authorizer, then the tool interceptor | tool called, or JSON-RPC error |
| Tool interceptor to Cognito | tool-ingress client secret (Basic) | Cognito, token endpoint | hop-2 token, or refusal |
| Tool gateway to tool | hop-2 token in `Authorization` | HTTP API JWT authorizer, then the tool | answer, or 401, 403 |

A tool sees exactly one of three audit shapes for a call: the user directly
(no `act`; refused by the demo tools because every demo call comes from an
agent), an agent for the user (`act.client_id` set), or, with the gateway's
built-in exchange, the gateway's client ([ADR-0011](../adr/0011-run-the-tool-ingress-exchange-in-a-gateway-interceptor.md);
the sample does not build it).

Who holds which secret:

| Holder | Secrets it can read |
|---|---|
| Agent interceptor role | agent-ingress client; every agent client |
| Tool interceptor role | tool-ingress client |
| Principals with `lambda:InvokeFunction` on either interceptor | no secret, but the capability to obtain tokens through the function (T-19); only the gateway should hold it |
| Tool gateway credential provider | target fallback client (its own copy, in the AgentCore token vault; the tool gateway's role reads it by name pattern and no other principal is granted it by the sample; it is removed with the provider when the stack is deleted, which no deploy has shown) |
| Demo agent role | none |

### 3.3 Deployment inputs (construct props)

| Prop | Required | Default | Meaning |
|---|---|---|---|
| `userPool` | yes | none | the consumed pool (id, issuer URL, managed login domain). Must be on the Essentials or Plus plan with the pre token generation trigger writing `tenant_id` on exchange; validated at synth where the pool is a construct, documented where it is an import |
| `signInClientIds` | yes | none | the pool's sign-in app clients whose tokens the agent gateway accepts (its `allowedClients`, and the agent interceptor's client check, P-9) |
| `tenantClaim` | no | `tenant_id` | the claim every receiver reads |
| `audience` | no | `tools` | the shared audience (resource server identifier) |
| `tools` | yes | none | list of `{ name, scope, target }`: the tool name as the gateway lists it, its scope name (unique within the deployment), and the target (a Lambda function) |
| `agents` | yes | none | list of `{ name, tools }`: the tools each agent may use, which become its hop-1 scopes. The name is also the agent gateway's target name and the first path segment; the gateway accepts a name of single hyphens inside letters and digits, so synth validation refuses a trailing hyphen and two hyphens in a row (tested on 2026-12-09) |
| `accessTokenValidity` | no | 5 minutes | validity of the agent-ingress and tool-ingress clients' access tokens; the issued token lives until the earlier of the subject's expiry and this. A call is also bounded by the agent token's remaining life, which is at most 5 minutes (§4), so a value above 5 minutes does not lengthen one agent call |
| `tokenCache` | no | on | the tool interceptor's cache (P-8) |
| `tokenCacheCutoffSeconds` | no | 60 | how long before `exp` a cached token is dropped, and the least life a cached agent token must have to be handed on; below both `accessTokenValidity` and the agent token's 5 minutes (validated at synth); a test sets a larger value, still below 300, to see an eviction without a long wait |
| `perTenantMetrics` | no | off | per-tenant CloudWatch metrics ([ADR-0007](../adr/0007-make-per-tenant-metrics-opt-in.md)); on, the interceptors also write per-tenant embedded metrics (exchanges and refusals by tenant and hop) and synth warns about the cost |
| `sessionOperatorRole` | no | unset | an IAM role that the resource policy denies every invoke action (R-15, statement C); the runbook's stop-a-session row uses it. The operator's identity policy must grant `StopRuntimeSession` and nothing else on the Runtime; that requirement is documentation only, because the deployer supplies the role and the construct neither sees nor checks its policy (no synth warning). Synth refuses the gateway role itself. Setting the prop and deploying is the break-glass; no principal is added by hand to the invoke path |

The Cognito quotas page (read 2026-12-09) lists 50 scopes per app client and 100
scopes per resource server. The exchanging clients are allowed every declared
tool scope, so the synth check refuses more than 50 tools.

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
minutes to 1 hour (the 5 minute floor is the lowest value the Cognito page on
access tokens documents, read 2026-12-09, which allows 5 minutes to 1 day per app
client; the 1 hour ceiling is a design choice, not Cognito's limit), a
`tokenCacheCutoffSeconds` not below `accessTokenValidity` or not below the
agent token's 5 minutes (300 seconds; at 300 or more no cached agent token is
ever handed on, so every call requests a new one and the protection of P-8 is
gone with no error), a `sessionOperatorRole` that is the gateway role (statement
C would then deny the gateway its invoke actions; checked where the gateway role
is built), and more than 50 tools (the exchanging clients are allowed every tool scope, and
a Cognito app client holds at most 50 scopes; the message names `tools`).

**Staleness.** A change to a user's rights, scopes or tenant takes effect at
once for the next call, because the trigger reads the user's attributes at each
exchange. A token already issued stays valid for at most `accessTokenValidity`:
a hop-2 token never outlives the hop-1 token it came from, and the interceptors
drop a cached entry `tokenCacheCutoffSeconds` before `exp`. The agent token
grants no user right and adds no staleness. The demo agent keeps no token
between calls: the hop-1 token and the agent token arrive with each call, so a
session that outlives them needs no refresh. The platform does not prevent a
real agent from keeping a token in its session memory. A session's container
keeps the code it started with: after a Runtime image update, a running session
keeps the old container and a new conversation id starts the new one (S-6). A
user token with only seconds left produces a hop-1 token that can expire during
the call; the sample does not refuse such a token (§8).

### 3.4 Where each check runs

Read with §2.3 and the threat model. "Untested" marks a cell no spike
exercised.

| Check | Normal path | Direct call to the Runtime | Agent interceptor fails | Direct call to a tool |
|---|---|---|---|---|
| Signature, `iss`, `exp` of the user token | gateway authorizer, then the agent interceptor's verifier (the interceptor check is *untested*) | not applicable: IAM refuses first | gateway authorizer only; what follows is *untested* (T-30) | the tool's HTTP API JWT authorizer, then the tool |
| Client in `signInClientIds` | gateway authorizer and agent interceptor step 1 | not applicable | gateway authorizer only | not applicable |
| Refuse `act`, `aud` and other token kinds | agent interceptor | not applicable | not applied if the gateway forwards (T-30) | the tool: `client_id` must be the tool-ingress client |
| Agent chosen | agent interceptor from the exact path match; the gateway picks the target by path (a mismatch between the two is closed by the exact match; the variants are *untested*, integration step 26) | not applicable | gateway target by path | not applicable |
| Client headers and session fields removed | agent interceptor (allow-list) | IAM denies the caller | not applied if the gateway forwards (T-30) | not applicable |
| Who may invoke the Runtime | resource policy statements A and B and the gateway role (statement B as written tested live for five data-plane actions and two roles; three actions at the policy level only, R-15) | resource policy deny (data plane only, R-15 residual, T-34) | gateway role | not applicable |
| Session bound to the user | interceptor derives both ids; the platform pins on V2 | the platform pins | the platform pins only if a user id is set | not applicable |
| Agent token verified, agent matched | tool interceptor | not applicable | not applicable | not applicable |
| Tool-side checks (client, `act`, tenant, scope) | the tool | not applicable | not applicable | the tool |

## 4. Data model

The sample owns no table. What it holds:

| Item | Where | Content |
|---|---|---|
| Agent map | agent interceptor environment | agent name to agent client id, secret ARN and declared scopes |
| Interceptor settings | agent interceptor environment | pool issuer and keys URL, token endpoint URL, audience, tenant claim name, agent-ingress client id and secret ARN, `signInClientIds` (used by R-14 step 1), cache cutoff. Tool interceptor: issuer, keys URL, token endpoint, tool-ingress client id and secret ARN, declared agent client ids, tool map, cache settings |
| Agent-token cache | agent interceptor memory | key agent client id, value the client-credentials token and its `exp`; dropped `tokenCacheCutoffSeconds` before `exp`; one entry per declared agent; shared by all users in one execution environment |
| Token cache | tool interceptor memory | key `(inbound jti, agent client id, scope)`, value the issued token and its `exp`; bounded at 256 entries, oldest evicted first, entries dropped `tokenCacheCutoffSeconds` before `exp` and never later than the hop-1 token's own `exp` |
| Client secrets | Secrets Manager | four secret kinds (R-3, R-4, R-5, R-13), one JSON value each, DESTROY removal policy. A rotated secret is picked up when the interceptor's execution environment restarts; the runbook says how |
| Session state | the Runtime's microVM memory, per session | the demo agent keeps a per-session id and a call counter, so a test can tell sessions apart. A process-level id created at import is identical in every microVM, because the image is snapshotted before any session (S-6) |
| Synthetic data | tool Lambda code | reports and billing lines for tenants `A` and `B` |

An agent call is bounded by the agent token's remaining life: the
agent interceptor hands on a cached agent token only while at least
`tokenCacheCutoffSeconds` remain, so a call that starts has between that cutoff
and 5 minutes to finish its tool calls, and the tool interceptor refuses
an expired agent token (`invalid agent token`).

Both caches live in one Lambda execution environment, so a cold start or a
second concurrent environment makes its own requests (shortcut: a shared cache
is not built; upgrade to a DynamoDB or ElastiCache cache when the exchange rate
nears the pool's limit across environments).

## 5. API surface

### 5.1 Agent gateway

The client calls `POST <agent gateway url>/<agent name>/invocations`, with
`Authorization: Bearer <access token>` and optionally `X-Conversation-Id`
(R-16). The body is what the Runtime's agent accepts; the demo agent takes
`{ "calls": [ { "tool": "<name>", "arguments": { ... } } ] }`. The request
shapes are modelled in Smithy (`model/`), including the `X-Conversation-Id`
header, and the README's API section derives from the model. Streams pass: a
150 s stream with a request interceptor and IAM outbound auth ended cleanly,
with headers and first byte after about 2 s (S-6); a 573 s stream with JWT
passthrough outbound auth ended cleanly (S-5); longer streams are *untested*. Both
spikes copied every client header except the platform's own prefix and
`Authorization`; the design forwards `content-type` and `accept` only, which no
spike ran, so the stream results hold for the allow-list only once step 23
repeats them. A call that runs longer than the agent token lives can stream, but
cannot make a tool call after the token expires. Streaming limits and the request timeout of
the platform are on the AgentCore quotas page (read 2026-12-09), not tested here.

| Status | Meaning |
|---|---|
| 200 | the agent's answer; the demo agent returns `{ "results": [ { "tool": "...", "status": "ok" \| "refused", "output"?, "reason"? } ] }` |
| 401 | no token, or not a valid token (gateway authorizer; the gateway's own JSON body) |
| 403 | the gateway authorizer refused the token (wrong pool, expired, or a client outside `signInClientIds`; one text for all three), or the interceptor refused (reasons below), or the platform refused a session id that is pinned to another user (`Access denied.`) |
| 429 | Cognito throttled the exchange (the mapping through the interceptor and the gateway is *untested*) |
| 502 | Cognito or the agent failed (design; the mapping through the interceptor and the gateway is *untested*) |
| 400 | the body is not valid, an unknown tool name (the demo agent; design, *untested*), or `invalid conversation id`; or the interceptor throws, times out, or cannot be invoked (an oversized body): in the last case the gateway answers `{"success":false,"error":"The request failed. Set the gateway's exceptionLevel to DEBUG to return the error details."}` and does not forward the original request (tested, smoke deploy, 2026-12-09, below). The design still does not rely on it (T-30) |

**Interceptor failure variants.** The shipped interceptor has no failure switch.
The thrown-error and timeout variants run on a separate test-only agent gateway
that the smoke deploy and the integration test app
create: its interceptor is a test-only function that throws or sleeps past its
timeout, and its target is a test-only Runtime. The test-only gateway is created
by the same sub-construct code as the sample's own, with
the interceptor as the only input that differs (the target is a test-only
Runtime built from the same props helper). The smoke deploy compares everything but
name, interceptor and target before it counts a result as evidence, and
integration step 17 repeats the comparison and the variants in the integration run. The
test-only tool gateway of the tool-side variants is created only by the
integration test app, in step 17, and no smoke deploy creates it; the tool-side case is
the harmless one (R-13). The thrown-error and timeout variants are evidence for
the sample's own gateway only as far as the comparison passes. Each variant is called with forged
token, session id and user id headers, and the check is whether the Runtime is
invoked. The oversized-body variant runs against the sample's own agent gateway,
because a client can cause it without any code path, and also carries the forged
headers. The agent gateway design sets no body limit of its own.
The interceptor receives the body base64-encoded in its event, and a synchronous
Lambda invocation payload is limited to 6 MB (Lambda quotas page, read
2026-12-09), while a Runtime accepts payloads up to 100 MB (AgentCore quotas
page, read 2026-12-09). The test body is chosen above 6 MB; because the event
carries the body base64-encoded, a smaller body fails already (measured below).
A body between the two sizes makes the interceptor
invocation fail for any authenticated user. If the gateway forwards the
original request in any variant, a refused call would reach the agent (consequence
in T-30). It did not do so in any variant (below).

*Result (smoke deploy, 2026-12-09, us-west-2, deployed through CDK).* The
comparison of the two test-only gateways with the shell's own (name,
interceptor and target Runtime excluded) was empty: the gateway
configuration, the gateway role's trust and the target configuration were
equal. Evidence is the Runtime's own log (one line per invocation), read after
a wait for log delivery; the status code alone counted for nothing.

| Variant | Calls | Status | Runtime log lines for the forged session ids | Interceptor invoked |
|---|---|---|---|---|
| Interceptor throws (test-only gateway) | 4 | 400, 0.5 to 0.9 s | none | 4 of 4 |
| Interceptor sleeps past its 3 s timeout (test-only gateway) | 3 | 400, 3.5 to 3.7 s | none | 3 of 3 |
| Oversized body (shell's own gateway), 4,720,010 bytes and up | 17: 4 at 4,720,010, 1 each at 4,740,010, 4,800,010, 4,900,010, 6,000,010 and 7,000,010, 4 at 5,000,010, 3 at 10,000,010, 1 at 30,000,010 | 400, 1.4 to 2.7 s | none | not invoked: the interceptor's log shows 10 invocations for 10 calls that returned 200 (9 forged, 1 control), none for the 17 |
| Body up to 4,715,010 bytes (shell's own gateway, not a failure) | 9, from 1,000,010 to 4,715,010 bytes | 200 | one line each, with the placeholder interceptor's session id, not the forged one | invoked |

The test-only gateways let a call through that carries a control header, so the Runtime log of each was shown to record a call that does reach it (two control calls each, 200, two log lines each); a rerun on a fresh deploy of the same code repeated the three failure variants (4 thrown, 3 timeouts, 3 at 4,720,020 bytes, 3 at 6,000,010 bytes) with the same answers and no log line for any forged session. No variant was forwarded. The smallest body that failed is 4,720,010 bytes; the
largest that passed is 4,715,010 bytes (the base64 body then exceeds the
6 MB, 6,291,456-byte, Lambda payload limit with the event around it). A body
that fails is refused by the gateway before the interceptor is invoked (the cause is inferred from the size and the Lambda limit, not shown), with
the same 400 text as a thrown error, so a client cannot tell the variants
apart. The gateway sets no body limit of its own below that.

*Header merge (not a failure variant).* When the interceptor
succeeds, the forged `X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token` and
`...-Custom-Agent-Token` headers of the client reached the Runtime although the
placeholder interceptor did not forward them (the Runtime's log lists the two
header names; the control call without them lists neither). The session id
header of the client was replaced by the interceptor's. So the gateway merges
the interceptor's headers into the client's for the allow-listed custom
headers instead of replacing the set. The real interceptor must therefore set
both custom headers on every call it forwards. Step 20 shows each custom
header arriving once, but its forged values are JWT-shaped, so it does not
show that a forged value is replaced; the deployed check showed that once,
with non-JWT values (result below, T-35). Whether the interceptor can remove a
client header is *untested*.

Reasons the agent interceptor writes in the audit line and in the body of its
refusal (never token content):

| Reason | Status | Cause |
|---|---|---|
| `invalid token` | 403 | the verifier refused the token, or its client is not in `signInClientIds`, or it is not an access token |
| `already exchanged` | 403 | the token carries `act` or `aud` |
| `agent not declared` | 403 | the path is not exactly `/<declared agent>/invocations` |
| `tenant claim missing` | 403 | the token has no tenant claim |
| `tenant claim ambiguous` | 403 | the token has more than one tenant claim |
| `invalid conversation id` | 400 | `X-Conversation-Id` is empty, repeated, longer than 64 characters or outside `[A-Za-z0-9_-]` |
| `exchange refused` | 403 | Cognito refused the exchange, for example the user does not hold a scope the agent needs |
| `throttled` | 429 | Cognito throttled the exchange or the agent-token request |
| `upstream failure` | 502 | Cognito or the agent token request failed, or the pool's keys could not be fetched (also for a token whose `kid` is unknown while the key set cannot be refreshed) |

The gateway passes the interceptor's refusal status and body to the client
unchanged; the interceptor writes the body base64-encoded (`{"error":"<reason>"}`),
because the gateway refuses a plain body (deployed check,
2026-12-09: `agent not declared` answered 403 and `invalid conversation id` 400,
each with that body).

*Result (deployed check, 2026-12-09, us-west-2, one deploy of the full construct
on the producer's pool, with a placeholder tool side).* A valid user token
with forged session id, user id and both custom token headers (lower case, and
the user token header again in mixed case) answered 200 with
`{"results":[]}`. The Runtime's own log line for that call lists each custom
token header once, both with the shape of a JWT (a forged value had none), and
the session id the interceptor derived
(`52881b92...6c544`, the same digest as the interceptor's audit line), not the
forged one; the user id header was consumed by the platform and the digest form
was accepted. A made-up bearer (401, `Invalid Bearer token`), an agent's own
token and a hop-1 token as bearer (403, `insufficient_scope`, both refused by
the gateway authorizer because their client is not a sign-in client), an
undeclared agent (403) and an invalid conversation id (400) left no line in the
Runtime's log. The interceptor's output cannot set the path: an output with
`path` was refused (`Received invalid response from interceptor`, 400, the
Runtime not called), so the interceptor leaves it out and the gateway keeps the
client's path, which step (2) of R-14 matched exactly. The client's `Authorization`
header did not reach the Runtime (its log lists the names of every header it
received); a client `X-Conversation-Id` and other client headers were not sent
in that call, so whether the gateway passes a client header that is neither
allow-listed nor set by the interceptor is shown for `Authorization` only. The
Runtime received a
`content-length` without the interceptor setting one, and the headers
`baggage`, `workloadaccesstoken` and
`x-amzn-bedrock-agentcore-runtime-workload-accesstoken`, which the platform
adds (the control call of the smoke deploy showed them too).

### 5.2 Tool gateway

MCP over HTTP. `tools/list` lists the declared tools. `tools/call` runs the
tool interceptor. A refusal is a JSON-RPC error with code `-32001` and a short
reason (`missing token`, `invalid token` (the hop-1 token fails the verifier or
its claims), `invalid agent token`, `agent mismatch`,
`exchange refused`, `unknown tool`, `throttled`, `internal error`). Reasons never
contain token content. When the interceptor throws or times out, the call ends
with no tool output: either the gateway returns an error, or it forwards the
request with the target fallback token, which the tool refuses (R-13).
`invalid token` is also the reason for a hop-1 token with no `jti`, a `client_id`
other than the agent-ingress client, an `aud` other than the audience, no
`act.client_id`, or no numeric `exp`.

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
valid for 5 minutes. At the agent gateway it travels in
`X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token`; at the tool gateway in
`x-agent-token`.

**Hop-1 token** (agent gateway): `aud` `tools`, `scope` the agent's declared
scopes, `sub` the user, `tenant_id`, `act` `{ sub, client_id }` of the agent,
`client_id` the agent-ingress client, a new `jti`. At the agent gateway it
travels in `X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token` (the name is
the one tested; whether plain names work is *untested*); at the tool gateway it
is the bearer.

**Hop-2 token** (tool gateway): as hop 1 with one scope and `client_id` the
tool-ingress client.

**Audit line**, one JSON object per hop: `hop` (`agent-ingress`, `tool-ingress`,
`tool`), `decision`, `reason` when refused, `user` (`sub`), `tenant`, `agent`,
`scope`, `jti_in`, `jti_out`, `requestId`, and on the `agent-ingress` line
`session` (the derived session id, a hash, never the conversation id). No token,
no claim other than these. The agent interceptor writes the `agent-ingress`
line. The platform's own refusal of a session pinned to another user is not in
the sample's logs, so P-10 has no log evidence for that refusal; the integration
test shows it (step 22).

### 6.3 Cognito behaviour the design relies on

Each row was observed in spike S-1 or S-2 or, for the
exchange and token-endpoint rows and the throttle row, in spike runs of
this sample on a test pool whose dates are not recorded. The integration test re-checks the exchange rules, so a Cognito change shows as a
failed step: steps 3 and 5 (the tenant claim and the claims at the tool), 7
and 8 (scopes and the audience), 9 (the replay), 11 (delegation only) and 14
(the `jti` join). The other rows (the trigger source, the catalogue cache, the
pool changes, the domain readiness, the Basic secret, the throttle) rest on the
spikes and on step 2 (the readiness poll) and step 24 (the throttle).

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
| `GetDerivedToken` impersonation throttles at about 10 to 14 requests per second (P-8: a spike, date not recorded). The token endpoint's rate, which every component here calls, is not measured | P-8 |
| The exchange needs a managed login domain version 2; after a domain update the endpoint can refuse for about a minute | deploy ordering |
| The token endpoint accepts the client secret in the `Authorization` header (HTTP Basic); the body form is not relied on | R-4, R-5 |

AgentCore behaviour, and the platform limits, the design relies on. A row
marked "tested" was observed in the named spike and is exercised by the
integration step in the last column; "documented" rows are from the
documentation page and date named and are not tested here, and the step column
then names the step that records the observed result, if any.

| Behaviour | Evidence | Step |
|---|---|---|
| A Runtime target is accepted only by a gateway created with no protocol type, so the MCP tool gateway cannot carry it | tested, S-5 | 2 |
| The call path is `<gateway url>/<target name>/invocations` | tested, S-5, S-6, smoke deploy (clean path and `/echo/invocations` through the CDK shell; other variants *untested*) | 4, 26 |
| The REQUEST interceptor of a Runtime target receives the `http` event shape and returns `http.transformedGatewayRequest` or `http.transformedGatewayResponse`; the tool gateway's interceptor uses the `mcp` shape | tested, S-5 | 4, 17 |
| The gateway's JWT authorizer with `allowedClients` set to the user client refuses a swapped token with 403; with the exchanging client also allowed, the interceptor refuses it (`already exchanged`) and the Runtime is not called | tested, S-5 | 16 |
| With IAM inbound auth and a resource policy that allowed the gateway role and denied the two invoke actions to other principals, a direct `InvokeAgentRuntime` from an Admin role, with or without a user id, got `AccessDeniedException` (explicit deny), and a direct HTTPS call with a valid exchanged token or the user token as bearer got 403 `Authorization method mismatch`. Statement B of R-15 (the `NotAction` deny), the endpoint ARN, a throwaway role with a broad identity policy and five data-plane actions were then tested live in the smoke deploy (R-15); statement C is *untested* | tested for the named cases, S-6; B, smoke deploy | 19 |
| A CDK template closes both circular references in one deploy: the gateway role's trust names the account and `aws:SourceArn` `gateway/<name>-*`, and the interceptor's Lambda permission names the AgentCore service principal with the gateway as source. The Runtime name pattern `[a-zA-Z][a-zA-Z0-9_]{0,47}` (API reference, read 2026-12-09) and an underscore name were accepted. The gateway accepts every target name the agent name pattern allows: only a double hyphen is refused (pattern `([0-9a-zA-Z][-]?){1,100}`), a trailing hyphen is accepted. Deploy times, us-west-2, 2026-12-09: producer 158 s; the shell with its Runtime 250 s (the first attempt failed on the resource policy and rolled back, 496 s in all); two more stacks in parallel 250 s each; the two resource policies added to a deployed stack 19 s; a Runtime update 202 s; teardown of the four smoke stacks 733 s, the Runtime gone 196 s after its delete started | tested, smoke deploy | 4, 26 |
| The gateway's answer when its interceptor throws, times out or cannot be invoked (oversized body) is a 400 with a fixed text, and the Runtime is not invoked (§5.1); when the interceptor succeeds, client values under the two allow-listed custom token headers reach the Runtime unless the interceptor sets them | tested, smoke deploy | 17, 20 |
| The agent received no `Authorization` header when the interceptor dropped the client's; what IAM inbound auth does with one that arrives is *untested*. With the two token headers on the allowlist the agent received both tokens, with the claims of §6.2, and no JWT-shaped value bearing the user client's id. Header names seen by the agent in S-6, which copied every client header: `baggage`, `content-length`, `content-type`, `host`, `workloadaccesstoken`, the two custom headers, the session id header, the platform's workload access token header, `x-amzn-requestid`, `x-amzn-trace-id`. The list under the design's allow-list (`content-type` and `accept` from the client) is recorded in deployed check and is the reference of step 20 | tested, S-6 | 6, 20 |
| The client sent its own values under the four AgentCore header names (and a lower-case copy of two); at the agent, three were observed replaced (the two tokens and the session id; a spoofed session id did not pick the microVM). The user id header is not visible to the agent: its overwrite is inferred from pinning (a 200 on a pinned session). Client values under `WorkloadAccessToken`, `Baggage`, `X-Amz-*` and duplicate-case keys, and the unprefixed names, are *untested* | tested for the named names, S-6 | 20 |
| An interceptor-set session id reaches the Runtime without any target setting. Same user and conversation: same microVM. A second user in the tenant, a user of another tenant, or another conversation id: a new microVM. S-6 used a pipe-joined hash of the fields and a plain-string user id, and copied every client header; the length-prefixed form, the digest user id and the allow-list are *untested* | tested, S-6, in the form just named | 21 |
| With `allowedRequestHeaders` set to the two token headers only, the gateway replaces the session id on every call; with the session id and user id headers listed too, the derived session id arrives | tested, S-6; the construct sets none | none |
| On platform version V2 a session is pinned to the user id that created it: the same session with another user id, or none, is refused (`AccessDeniedException` direct; 403 `Access denied.` through the gateway); a session created with no user id stays unpinned | tested, S-6 | 22 |
| A 150 s stream through a request interceptor with IAM outbound auth is not cut. S-6 copied every client header; the allow-list is *untested* | tested, S-6, in that form | 23 |
| A session keeps the container it started with after a Runtime image update | tested, S-6 | none (a note for test authors) |
| Session limits: idle timeout 15 minutes, maximum session duration 8 hours (both adjustable), at least 33 characters for a session id, active session workloads per account 5,000 in US East (N. Virginia) and US West (Oregon) and 2,500 in other Regions, 25 new sessions per second per account, 1,000 data plane requests per second per account (including `StopRuntimeSession` and `GetAgentCard`), payload up to 100 MB | documented, AgentCore quotas page, read 2026-12-09 | 27 (records the observed result) |
| A synchronous Lambda invocation payload is limited to 6 MB for the request | documented, Lambda quotas page, read 2026-12-09 | 17 (oversized body) |
| Per user pool: 1,000 app clients, 100 resource servers, 100 scopes per resource server and 50 scopes per app client; Parameter Store: 3 `PutParameter` and 3 `DeleteParameter` transactions per second by default | documented, Cognito quotas page and Systems Manager quotas page, read 2026-12-09 | none |
| The Runtime's request header allowlist takes at most 20 names | documented, CloudFormation reference as read for S-6 | none |

Latency was measured in S-5 with JWT passthrough outbound auth; S-6 measured none
(§7).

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
three.

**Publishes:**

| Interface | Content |
|---|---|
| Construct `LayeredTokenExchange` (`src/index.ts`) | props §3.3; read-only properties `agentGatewayUrl`, `toolGatewayUrl`, `toolIngressClientId`, `agentIngressClientId`, `auditLogGroupNames` |
| Parameter `/application-plane/shared/token-exchange/layered` (one JSON document, written by the demo stack) | `version`, `agentGatewayUrl`, `toolGatewayUrl`, `audience`, `toolScopes`, `agentIngressClientId`, `toolIngressClientId`, `auditLogGroupNames` |

The new namespace `/application-plane/shared/token-exchange/*` is recorded in
`ARCHITECTURE.md` §5.1 in the same change that adds the sample.

The sample does not consume `agentic-runtime-isolation` and shares no resources
or code with it ([ADR-0010](../adr/0010-re-implement-the-gateway-wiring-instead-of-importing-it.md)).

### 6.5 What the sample promises

Each promise names the check that holds it. A promise whose check has not run
is marked.

- A tool call through the sample never carries the user's token past the agent
  gateway (steps 6 and 20).
- A tool receives one scope, the tenant, the user and the agent (step 5).
- A replayed hop-1 token presented with another agent's token, or with a
  forged agent token, is refused by the tool interceptor, and reaches no tool
  (step 9).
- A hop-1 or hop-2 token presented at the agent gateway, or a hop-1 token
  presented at a tool, is refused (step 16).
- An Admin role and a bearer token cannot call the agent's Runtime directly:
  both were refused in S-6. The same for the Runtime's endpoint, for a
  non-Admin role and for the other six data-plane actions of R-15 (command,
  shell, WebSocket stream, `StopRuntimeSession`, `GetAgentCard`, protected
  resource metadata) is *untested*, and is not promised until step 19 shows
  each refused under statement B. The promise covers the data plane only: the
  resource policy closes the data plane. Any principal whose identity policy
  lets it write or delete the Runtime's resource policy, or update the Runtime
  or its endpoint, can reopen the path or swap the image, so that permission is
  as sensitive as reading the client secrets, and the sample does not restrict
  it (T-34).
- A session is reachable only by the user that created it: another user's
  call on that session id is refused (step 22; shown on a test-only Runtime).
  This holds for calls through the gateway; a direct call is bounded by the
  previous item (data plane only, R-15 residual, T-34).
- Every hop writes one audit line; the lines for one call join on `jti` back to
  the user's sign-in token (step 14).
- `cdk destroy` is meant to leave no stack, user pool resource server, client,
  secret, log group or parameter the sample created, and leaves the consumed
  pool; step 25 checks it. A Runtime stays in the deleting state for about 5
  minutes after the rest is gone (§7).

## 7. Observability, time and cost

**Observability.** `tenant` is a field in every audit line and every component's
structured log, read from the verified claim. Per-tenant EMF metrics (exchanges,
refusals) are off by default ([ADR-0007](../adr/0007-make-per-tenant-metrics-opt-in.md));
with them off, the same figures are top-level log fields that a Contributor
Insights rule keys on. Written with `process.stdout.write`, not `console.log`, so
the fields are top-level under the Lambda JSON log format. No log, trace or
gateway request log of the sample (the audit lines and the logs of the
interceptors, the tool and the demo agent) records the `x-agent-token` header
or the two custom token headers. The platform's own Runtime logs are outside
the sample's code. They list header names, as the result in §5.1 shows, and
the sample has no evidence that they record header values.

**Cost attribution.** Cognito token exchange and client-credentials requests are
billed to the pool, not to a tenant. The sample counts exchanges per tenant (the
`tenant` field on every `exchanged` line) and documents the attribution formula:
tenant exchanges times the pool's per-request price, with cache hits not counted.
The request price is not asserted in this specification or in the README;
take the current price from the Amazon Cognito pricing page. The unattributable remainder is the agents' client-credentials
requests, made by the agent interceptor for the agent, which it logs per
tenant too, and the fixed costs (gateways, secrets, log retention), apportioned
equally.

**Deploy and destroy time** (S-5 and S-6, 2026-12-08 and 2026-12-09, created with
the AWS SDK, not with CDK. The CDK deploy of the integration test's six stacks
took 893 s and the destroy 1132 s on 2026-12-10, see integration-test.md):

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

**Latency** (S-5, 2026-12-08, with JWT passthrough outbound auth; S-6 measured
no latency). The request interceptor added about 0.2 s warm and 0.6 to 0.9 s
cold (agent token request 0.45 to 0.56 s, exchange 0.17 to 0.34 s); end to end
through the gateway 0.65 to 0.75 s warm, 1.4 to 1.6 s cold. Not measured: the
gateway without an interceptor, and IAM outbound auth.

## 8. Known limitations

- **No rate limit at the agent gateway.** The agent gateway has no stage
  throttle. The agent-token cache cuts the token endpoint's load per call; a
  per-tenant limit belongs in the README's hardening checklist.
- **Session flooding.** The conversation id is the client's, so one user can
  start as many Runtime sessions as it has unique ids (up to the rate and
  capacity limits, §6.3: 25 new sessions per second and 2,500 or 5,000 active
  sessions per account by default, documented on 2026-12-09), which can use the
  shared capacity of all tenants. The sample sets no per-user session cap; the
  README's hardening checklist names a per-user cap at the agent gateway. Step
  27 records what happens when one user opens many sessions.
- **User token near expiry.** A user token with only seconds left produces a
  hop-1 token that can expire during the call, and the tool gateway then refuses
  the agent's call. The sample does not refuse such a token at the agent
  gateway.
- **An agent can return its tokens.** No response interceptor exists
  (*untested*). An agent that echoes its two token headers hands the user the
  agent token and a hop-1 token, which together can call the tool gateway for up
  to 5 minutes. The demo agent returns none (step 6); a real agent must not, and
  a response scrub at the agent gateway is an option the sample does not build.
- **One audience** for all tools (§2.4).
- **Interceptor failure at the agent gateway.** What the gateway does when its
  interceptor throws, times out or cannot take an oversized body was observed
  on 2026-12-09 (§5.1): a 400 and no call to the Runtime in every variant. No
  second barrier exists there (T-30), so the design does not rely on it. The
  agent gateway sets no body limit of its own: a body of 4,720,010 bytes or more
  is refused by the gateway, and a client can provoke the failure with it.
- **Control-plane permissions on the Runtime.** The resource policy closes
  the data plane. Any principal whose identity policy lets it write or delete
  the Runtime's resource policy, or update the Runtime or its endpoint, can
  reopen the path or swap the image, so that permission is as sensitive as
  reading the client secrets, and the sample does not restrict it (T-34). The
  README's hardening checklist restricts those actions to the deployment role,
  and an alarm on those events for every principal, with no exclusion, is
  built, so a deploy raises it (the runbook row says so). That the session
  operator role's identity policy grants `StopRuntimeSession` and nothing else
  is documentation only: the construct does not see the role's policy.
- **Direct invocation of the interceptors.** A principal that can invoke an
  interceptor function can obtain tokens through it (R-14). The sample builds
  no alarm for it, because invocations are Lambda data events; the README's
  hardening checklist says only the gateway may hold `lambda:InvokeFunction`.
- **Untested** (no spike or integration step ran it): the headers on `initialize` and `tools/list` requests, which the tool interceptor passes unchanged; plain header names in the Runtime allowlist; the user id header when
  `allowedRequestHeaders` is set without it; the Region question
  (§6.4); the path variants of R-14 step 2, a query string or a
  qualifier reaching the Runtime, and whether the interceptor's output can set
  the path; the principal
  form of the interceptors' Lambda permissions; statements B and C of R-15,
  the endpoint ARN, a non-Admin role and the six other data-plane actions
  (integration step 19 ran those that the AWS CLI can call);
  the header allow-list of R-14 as a whole, and whether the Runtime needs a
  `content-length`; the digest form of the user id header and the platform's
  limits on that header's length and characters; the oversized-body behaviour
  and each interceptor-failure variant; client values under
  `WorkloadAccessToken`, `Baggage`, `X-Amz-*` and duplicate-case keys; a response interceptor; streams over 150 s with IAM
  outbound auth; concurrency and gateway limits; Secrets Manager reads in the
  interceptors; the full signature check inside the interceptor against the
  gateway's authorizer; whether another role can assume the gateway role (the
  trust is set, not attacked); the token endpoint's rate; the mapping of 400,
  429 and 502 through the interceptor and the gateway.
- **The second hop.** The agent holds no client secret; the second hop
  runs in the tool interceptor. S-6 did not test this arrangement: there the
  agent made the second exchange itself, with a tool-client secret, so the
  design's second hop (R-10) is first run in the integration test (steps 4, 5
  and 7).
