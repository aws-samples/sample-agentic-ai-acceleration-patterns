<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Threat model: Agentic Layered Token Exchange (outline)

An outline written before the code. Each mitigation points at a record in
`adr/` and, once the code exists, at a code location or cdk-nag suppression.
Security scan findings are dispositioned here after the build. The terms agent
gateway, tool gateway, agent interceptor and tool interceptor are defined in
specification §1.1.

## Assets

The user's access token; the exchanging client secrets (agent-ingress client,
tool-ingress client, agents, target fallback); agent tokens, hop-1 and hop-2
tokens; the tenant claim; the Runtime session (the microVM that holds one
user's conversation); the audit lines.

## Trust boundaries

Ingress zone (identity provider, agent gateway, agent interceptor, secrets),
agent zone (agent Runtime), tool zone (tool gateway, tool interceptor, tools).
See specification §2.2. Where each check runs on each path is the table in
specification §3.4.

## Threats and mitigations

| Id | Threat | Mitigation | Status |
|---|---|---|---|
| T-1 | The agent, or code in it, leaks or misuses the user's token | M-1: the user's token is dropped by the agent interceptor and never reaches the Runtime; the agent receives a hop-1 token and its own actor token in two headers for one call and holds no client secret | planned |
| T-2 | A tool accepts a token meant for another tool | M-2: unique scope per tool, each tool checks that the scope claim is exactly its one scope, and `aud` | planned |
| T-3 | A hop-1 token issued to agent 1 is replayed with agent 2's token, or with a forged agent token while the cache is warm | M-3: the tool interceptor verifies the agent token (signature, `iss`, `exp`, `token_use`, declared agent client) before the match and before any cache read, then compares its `client_id` with the inbound `act.client_id` | planned |
| T-4 | A call reaches a tool without passing the tool interceptor, for example the agent sends its hop-1 token straight to the tool's HTTP API | M-4: the tool refuses unless `client_id` is the tool-ingress client, `act` is present and the scope claim is exactly its one scope; the target's own credential is the fallback client's token, which carries no tool scope, no `aud` and no `act`. The sample relies on no network restriction at the tool | planned |
| T-5 | An exchange is made with no actor, so the token has no `act` and looks like the user | M-5: both exchanging clients are delegation-only; the test asserts the refusal | planned |
| T-6 | A token names no tenant, or two | M-6: the pre token generation trigger writes one `tenant_id`; every receiver refuses none or several | planned |
| T-7 | A tenant's token reads another tenant's data | M-7: tools compare the token's tenant with the data's tenant and refuse (403) | planned |
| T-8 | A client secret leaks from code, logs or environment | M-8: secrets in Secrets Manager, read by the one role that needs each (who holds which: specification §3.2); never logged; scripts follow `scripts/CONVENTIONS.md` (created with the first script, plan U-5) | planned |
| T-9 | The agent gateway runs an undeclared agent or mints a token for one | M-9: the agent comes from the exact path match and the declared map only; undeclared is refused (`agent not declared`) | planned |
| T-10 | The exchange rate limit is exhausted by one tenant and denies the others | M-10: token caches at both interceptors; `throttled` fails the one call. The agent gateway has no stage throttle, so a burst reaches Cognito; this is a Known limitation, a per-tenant limit is a hardening item (open-questions Q-4) | accepted, documented |
| T-11 | A stale grant: the user's rights change while a token lives | M-11: hop-2 never outlives hop-1; staleness is at most `accessTokenValidity` (default 5 minutes), cached entries drop before `exp`; the trigger reads attributes at each exchange; the demo agent keeps no token between calls | planned |
| T-12 | The agent's header (`x-agent-token`) or a custom token header reaches the tool | M-12: the tool interceptor removes `x-agent-token`; the gateway does not forward it by default; the test asserts absence at the tool | planned |
| T-13 | Audit lines are forged or incomplete | M-13: lines are written by the interceptors from verified claims, not from request fields; one line per hop; refusals logged | planned |
| T-14 | A token or claim lands in a log | M-14: audit lines carry identifiers only; a unit test fails on any `eyJ` string in a captured line | planned |
| T-15 | Another client in the pool holds the impersonation flag and strips `act` | M-15: README hardening item: keep the list of impersonation clients empty or short (README hardening checklist, plan U-6; ADR [use-delegation-only-exchanging-clients](adr/use-delegation-only-exchanging-clients.md)) | accepted, documented |
| T-16 | The construct changes the consumed pool beyond what it added | M-16: client and secret names carry the deployment prefix; the two resource server identifiers are not prefixed, so one deployment per pool and a clear failure when they exist; delete removes only what the construct created; the construct never creates the managed login domain, the demo stack does on a pool of its own; the test checks the pool afterwards | planned |
| T-17 | The user's token is held at the agent interceptor for the length of the call | M-17: accepted. The interceptor holds it in memory for one request and does not log it (specification P-1, §7) | accepted |
| T-18 | An exchanged token (hop-1 or hop-2) is replayed at the agent gateway as if it were a user token, naming another declared agent in the path | M-18: the gateway authorizer admits only clients in `signInClientIds`; the agent interceptor checks the client again and refuses any token with `act`, any token with `aud` and any `token_use` other than `access`; the test replays both hops | planned |
| T-19 | The agent interceptor is compromised and can speak as every declared agent | M-19: it holds every agent's client secret and the agent-ingress secret (the agent holds none); its role reads those secrets by name only and nothing else in Secrets Manager; an alarm on secret reads by any other principal (mechanism named in plan U-4); one secret per client; its Lambda permission names the agent gateway (principal form untested, T-29) | planned |
| T-20 | An agent token is stolen and used as a bearer for the length of its life | M-20: agent clients issue tokens valid for 5 minutes; the token grants only `agent/invoke` and no user right, so alone it reaches no tool; with a hop-1 token it acts as that agent until the hop-1 token expires; it travels only in a header on one call. A stolen agent token is user-independent: the cache hands the same token to every user's call in one execution environment, so a compromised session obtains a token that is valid for later calls of other users for up to its remaining life; no user right is attached. Accepted | planned |
| T-21 | The tool interceptor fails, times out or is skipped and the tool gateway forwards the request | M-21: the target's outbound credential is the fallback client's token, which every tool refuses; the interceptor handles `tools/call` only and refuses an unknown tool name; the test forces a throw and a timeout and asserts no tool output | planned |
| T-22 | A token, the `x-agent-token` header or a custom token header lands in a gateway request log, a trace or an access log | M-22: no request or header logging on either gateway; tracing off on the interceptors; the no-secret step covers all of them | planned |
| T-23 | The agent's Runtime is called directly (gateway bypass): with a valid exchanged token, with the user's token, or with an IAM role, so the exchange, the agent match and the session derivation are skipped | M-23: IAM inbound auth and a resource policy that allows the gateway role and denies every `bedrock-agentcore` action for every other principal (R-15). Observed closed in S-6 for an Admin role (denied with and without a user id) and a valid token as bearer (refused with an auth-method mismatch). The endpoint ARN, a non-Admin role and the all-actions deny are untested until step 19 | planned, partly untested |
| T-24 | Another principal assumes the gateway role, or another gateway uses it, and then passes the resource policy | M-24: the role's trust names the AgentCore service principal with `aws:SourceAccount` and `aws:SourceArn` set to the gateway ARN. The hardening is set in S-6 but no other role was tried against it, so it is not claimed proven | planned, untested |
| T-25 | A user guesses or reuses another user's Runtime session id and enters that microVM | M-25: the agent interceptor derives the session id as a SHA-256 hash of tenant, user, agent client and conversation id, so it is not guessable from outside; the platform pins a session to the user id that created it (platform version V2), so reuse under another user id is refused. Observed in S-6 (403 `Access denied.` through the gateway). The user id is always set, because a session created without one stays unpinned (unit test in U-2). The audit line carries the session hash; the platform's refusal is not in the sample's logs | planned |
| T-26 | A client injects headers that change what the agent or the platform sees: a forged token header, a session id, a user id, a workload identity or baggage header, or the same names in other letter case | M-26: the agent interceptor builds the outgoing request from scratch and forwards only `content-type` and `accept` (an allow-list), then sets its own values; `Authorization`, `X-Conversation-Id` and every other client header are not forwarded; the Runtime's header allowlist holds exactly the two token names. Observed in S-6 for the four AgentCore names and a lower-case copy of two; `WorkloadAccessToken`, `Baggage`, `X-Amz-*` and duplicate-case keys are untested until step 20 | planned, partly untested |
| T-27 | Runtime actions the sample does not name in an allow rule: `StopRuntimeSession`, `GetAgentCard`, actions added later, and the Runtime endpoint's own resource policy | M-27: the resource policy denies every `bedrock-agentcore` action on the Runtime and its endpoint for every principal except the gateway role, so an action not named is denied too. Untested: whether the all-actions deny locks out CloudFormation or the platform. Plan U-2 tests it in the first smoke deploy. If it locks something out, the fallback is the two invoke actions plus each action a test shows open, and the owner is told (Q-12) | mitigated, untested |
| T-28 | Another sample's integration run in the same Region adopts this run's `tenant-identity` pool through its published parameters and its teardown deletes the pool under this run | M-28: the Region is reserved for this sample's own pool in the test account; the precheck refuses a Region that holds a deployment the run does not own; ownership is a stack tag, not a name | planned |
| T-29 | A caller other than the gateway invokes an interceptor Lambda with a forged event, so the interceptor trusts claims the gateway never verified | M-29: each interceptor's resource policy should allow invocation by its own gateway only. The principal form is untested: S-6's gateway role had Lambda invoke in its identity policy, which suggests the caller is the role, and a resource policy that names the role cannot also carry a gateway source ARN. Whatever form works, the second line is the shared verifier: both interceptors verify the signature of the tokens they act on, so a forged event with no validly signed token is refused. A principal with `lambda:InvokeFunction` in the account can still invoke the function and is trusted like a principal that can read the secrets | planned, untested |
| T-30 | The agent gateway's interceptor throws or times out and the gateway forwards the original request, so the Runtime receives the client's own token, session and user headers, with no exchange | M-30: none is built, because what the gateway does is untested. If it returns an error, the call ends. If it forwards, the demo agent treats the two token headers as opaque data and does not act on them, and the tool gateway's authorizer is the verifier (a forged hop-1 token is refused there); a client-chosen session id is accepted unpinned. The first smoke deploy runs this case with forged headers while the interceptor is forced to fail (plan U-2, outline step 17); if the gateway forwards, U-2 stops and the owner decides | open, untested |
| T-31 | The request path names agent A to the interceptor and agent B to the gateway (case, trailing slash, `..`, percent-encoding, double slash, extra segment, query string), so a request exchanged for A is delivered to B's Runtime | M-31: the interceptor accepts exactly `/<declared agent>/invocations` (case-sensitive, no query string, no encoded character), refuses anything else with `agent not declared`, and rewrites the outgoing path from the matched name. Unit tests per variant; outline step 26. Whether the output can set the path and whether a query string reaches the Runtime are untested | planned, untested |
| T-32 | One user opens unlimited conversation ids and exhausts the shared Runtime session capacity or the new-session rate for all tenants | M-32: the conversation id must match `^[A-Za-z0-9_-]{1,64}$` (it bounds the input, not the count). No per-user session cap is built; Known limitation, a per-user cap is in the README's hardening checklist. Account limits are documented in specification §6.3 and §8; outline step 27 records what happens | accepted, documented |
| T-33 | An agent returns the tokens it holds, so the user receives an agent token and a hop-1 token that together can call the tool gateway for up to 5 minutes | M-33: the demo agent returns none (outline step 6 scans its response). No response interceptor exists (untested); a real agent must not return them, the README says so, and a response scrub is an option the sample does not build | accepted, documented |

## Mitigation to ADR

| Mitigation | Record |
|---|---|
| M-1 | [exchange-the-token-at-every-isolation-boundary](adr/exchange-the-token-at-every-isolation-boundary.md), [pass-the-exchanged-token-and-the-agent-token-in-custom-headers](adr/pass-the-exchanged-token-and-the-agent-token-in-custom-headers.md) |
| M-2, M-4 | [share-one-audience-and-give-each-tool-a-scope](adr/share-one-audience-and-give-each-tool-a-scope.md), [run-the-tool-ingress-exchange-in-a-gateway-interceptor](adr/run-the-tool-ingress-exchange-in-a-gateway-interceptor.md), [accept-one-token-kind-at-each-entrance](adr/accept-one-token-kind-at-each-entrance.md) |
| M-3 | [match-the-agent-before-exchanging](adr/match-the-agent-before-exchanging.md) |
| M-12 | [run-the-tool-ingress-exchange-in-a-gateway-interceptor](adr/run-the-tool-ingress-exchange-in-a-gateway-interceptor.md), [pass-the-exchanged-token-and-the-agent-token-in-custom-headers](adr/pass-the-exchanged-token-and-the-agent-token-in-custom-headers.md) |
| M-5, M-15 | [use-delegation-only-exchanging-clients](adr/use-delegation-only-exchanging-clients.md) |
| M-9, M-19, M-20, M-29, M-30 | [put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor](adr/put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor.md), [pass-the-exchanged-token-and-the-agent-token-in-custom-headers](adr/pass-the-exchanged-token-and-the-agent-token-in-custom-headers.md) |
| M-10, M-11 | [cache-exchanged-tokens-per-user-agent-and-scope](adr/cache-exchanged-tokens-per-user-agent-and-scope.md) |
| M-13, M-14 | [join-audit-lines-on-the-token-identifier](adr/join-audit-lines-on-the-token-identifier.md) |
| M-16, M-28 | [consume-a-pool-and-add-the-exchange-resources-to-it](adr/consume-a-pool-and-add-the-exchange-resources-to-it.md), [drive-the-integration-test-with-integ-runner](adr/drive-the-integration-test-with-integ-runner.md) |
| M-18 | [accept-one-token-kind-at-each-entrance](adr/accept-one-token-kind-at-each-entrance.md) |
| M-21 | [run-the-tool-ingress-exchange-in-a-gateway-interceptor](adr/run-the-tool-ingress-exchange-in-a-gateway-interceptor.md) |
| M-23, M-24, M-27 | [use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy](adr/use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy.md) |
| M-25, M-26, M-31, M-32 | [derive-the-runtime-session-and-user-id-in-the-interceptor](adr/derive-the-runtime-session-and-user-id-in-the-interceptor.md) |
| M-17, M-33 | specification P-1, §7, §8 (accepted risks, no record) |
| M-6, M-7, M-8, M-22 | specification P-3, P-6, §7; code locations after the build |

## To complete after the build

Map each mitigation to its code location or suppression; disposition the
ProtoShield and Automated Security Helper findings; add the cdk-nag
suppressions with reasons; close the untested marks of T-23, T-24, T-26, T-27,
T-29, T-30 and T-31 with the U-2 smoke and integration steps 17, 19, 20, 26 and
27; try another role against the gateway role's trust (T-24); decide T-10's and
T-32's per-tenant limits with the owner.
